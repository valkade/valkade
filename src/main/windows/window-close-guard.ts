/**
 * What closing the main window, closing the assistant window and quitting the app do.
 *
 * The two windows are independent, and the app quits once neither is visible (not on macOS).
 *  - Main window, assistant open: goes away at once. If its agents run it only hides until they are
 *    done (see `main-window-finishing.ts`), so nothing is stopped and nothing is asked.
 *  - Main window, no assistant: closing stops the running agents, so the user is asked first.
 *  - Assistant window, main window visible: just closes; its turn runs on in main.
 *  - Assistant window, main window closed or hidden: this quits the app, so the user is asked first.
 *  - Quitting (File > Exit, an update's restart): asked once, in a window that can show the question.
 *
 * "Asked" means the close is cancelled and the renderer is told to show its confirm dialog;
 * {@link answerCloseConfirm} then closes for real. A renderer that cannot answer (crashed, hung or
 * still loading) never holds a window.
 */
import { app, type BrowserWindow, type WebContents } from 'electron';
import { activeChatStreamCount } from '../ipc/handlers/chat-stream-state';
import { runningSubagentCount } from '../ipc/handlers/subagent-events';
import {
  destroyIfStillOpen,
  finishMainWindowLastSave,
  hideMainWindowUntilFinished,
  isMainWindowFinishing,
  isWindowLeaving,
  mainWindowAgentCount,
  markWindowLeaving,
  revealMainWindow,
} from './main-window-finishing';

/** Main to renderer: an agent is running, ask the user before the window closes. */
export const APP_CLOSE_CONFIRM_REQUEST_CHANNEL = 'app-close-confirm-request';
/** Renderer to main: the user's answer (`true` closes and stops the agents). */
export const APP_CLOSE_CONFIRM_ANSWER_CHANNEL = 'app-close-confirm-answer';

/** What the renderer is told when a close is held. */
export interface AppCloseConfirmRequest {
  /** Agents the close would stop. */
  runningAgents: number;
}

export type GuardedWindowRole = 'main' | 'assistant';

/** A guarded window, and whether its renderer is answering. */
interface GuardedWindow {
  role: GuardedWindowRole;
  win: BrowserWindow;
  responsive: boolean;
}

/** The main and assistant windows that exist now (the main window may be hidden). */
const guarded = new Map<GuardedWindowRole, GuardedWindow>();
/** The close being held for the user's answer, and whether it came from quitting the app. */
let held: { win: BrowserWindow; quit: boolean } | null = null;
/** Windows the user agreed to close with agents running: their next close goes through. */
const confirmed = new WeakSet<BrowserWindow>();
/** The next quit goes through unasked: the user agreed, or no window is left to ask in. */
let quitAgreed = false;
/** A quit is past `before-quit`: Electron is closing every window. */
let quitting = false;
let quitForLastWindowRequested = false;
let quitHookRegistered = false;

/** Every running agent: open chat turns, and sub-agents still running after theirs ended. */
export function runningAgentCount(): number {
  return activeChatStreamCount() + runningSubagentCount();
}

function isMac(): boolean {
  return process.platform === 'darwin';
}

function isVisible(role: GuardedWindowRole): boolean {
  const target = guarded.get(role);
  return !!target && !isMainWindowFinishing(target.win);
}

function canAnswer({ win, responsive }: GuardedWindow): boolean {
  if (win.isDestroyed()) {
    return false;
  }
  const contents = win.webContents;
  return responsive && !contents.isDestroyed() && !contents.isCrashed() && !contents.isLoading();
}

/** Agents that closing this window (not quitting) stops. */
function agentsStoppedByClosing(role: GuardedWindowRole): number {
  if (role === 'assistant') {
    return isMac() || isVisible('main') ? 0 : runningAgentCount();
  }
  // The app stays on macOS, and the assistant's turn with it; elsewhere this quits.
  return isMac() ? mainWindowAgentCount() : runningAgentCount();
}

/** Remember the close (or quit) being held and ask the renderer to show its confirm dialog. */
function hold(win: BrowserWindow, quit: boolean, runningAgents: number): void {
  // A held quit stays a quit when the window is asked to close again before the answer.
  held = { win, quit: quit || (held?.win === win && held.quit) };
  if (isMainWindowFinishing(win)) {
    revealMainWindow();
  }
  if (win.isMinimized()) {
    win.restore();
  }
  win.show();
  win.focus();
  const request: AppCloseConfirmRequest = { runningAgents };
  win.webContents.send(APP_CLOSE_CONFIRM_REQUEST_CHANNEL, request);
}

function onWindowClose(target: GuardedWindow, event: { preventDefault(): void }): void {
  const { role, win } = target;
  if (quitting || isWindowLeaving(win)) {
    return;
  }
  if (isMainWindowFinishing(win)) {
    event.preventDefault();
    return;
  }
  const quitHeldHere = held?.win === win && held.quit;
  if (role === 'main' && isVisible('assistant') && !quitHeldHere) {
    if (mainWindowAgentCount() > 0 && !win.webContents.isCrashed()) {
      event.preventDefault();
      hideMainWindowUntilFinished(win);
    } else {
      markWindowLeaving(win);
    }
    return;
  }
  const runningAgents = quitHeldHere ? runningAgentCount() : agentsStoppedByClosing(role);
  if (runningAgents > 0 && !confirmed.has(win) && canAnswer(target)) {
    event.preventDefault();
    hold(win, false, runningAgents);
    return;
  }
  markWindowLeaving(win);
}

function onWindowClosed(target: GuardedWindow): void {
  if (held?.win === target.win) {
    held = null;
  }
  if (guarded.get(target.role) === target) {
    guarded.delete(target.role);
  }
  if (quitting || isMac() || isVisible('main') || isVisible('assistant')) {
    return;
  }
  // Hidden windows and browser tab hosts would keep `window-all-closed` from ever firing.
  if (guarded.has('main') && mainWindowAgentCount() === 0) {
    finishMainWindowLastSave();
  } else {
    quitForLastWindow();
  }
}

/** The window that asks before a quit: the one already asking, else the one in use, else any. */
function quitAsker(): GuardedWindow | null {
  const able = [...guarded.values()].filter(canAnswer);
  const visible = able.filter((target) => isVisible(target.role));
  return (
    visible.find(({ win }) => held?.quit && held.win === win) ??
    visible.find(({ win }) => win.isFocused()) ??
    visible[0] ??
    able[0] ??
    null
  );
}

/**
 * Quitting is held on `before-quit`: once a quit reaches the windows Electron closes every one of
 * them, so cancelling one window's close there would still take the others with it.
 */
function onBeforeQuit(event: { defaultPrevented: boolean; preventDefault(): void }): void {
  // A quit another handler is already holding (the updater checking its installer) is asked
  // again when that handler quits for real.
  if (event.defaultPrevented) {
    return;
  }
  const runningAgents = quitAgreed ? 0 : runningAgentCount();
  const asker = runningAgents > 0 ? quitAsker() : null;
  if (asker) {
    event.preventDefault();
    hold(asker.win, true, runningAgents);
    return;
  }
  quitting = true;
  const main = guarded.get('main');
  if (main && isMainWindowFinishing(main.win)) {
    // Hidden, so nobody could force it closed if its renderer hangs.
    destroyIfStillOpen(main.win);
  }
}

/** Apply the rules above to the main or assistant window; call once, right after creating it. */
export function guardWindowClose(role: GuardedWindowRole, win: BrowserWindow): void {
  const target: GuardedWindow = { role, win, responsive: true };
  guarded.set(role, target);
  // A new window means no earlier quit went through.
  quitAgreed = false;
  quitting = false;
  quitForLastWindowRequested = false;
  if (!quitHookRegistered) {
    quitHookRegistered = true;
    app.on('before-quit', onBeforeQuit);
  }
  win.on('unresponsive', () => {
    target.responsive = false;
  });
  win.on('responsive', () => {
    target.responsive = true;
  });
  win.on('close', (event) => onWindowClose(target, event));
  win.on('closed', () => onWindowClosed(target));
}

/** Quit because no window is left; whatever had to be asked was asked before the last one closed. */
export function quitForLastWindow(): void {
  if (quitForLastWindowRequested) {
    return;
  }
  quitForLastWindowRequested = true;
  quitAgreed = true;
  app.quit();
}

/** `sender` answered its confirm dialog: close (or quit) as first asked, or stay open. */
export function answerCloseConfirm(sender: WebContents, proceed: boolean): void {
  if (!held || held.win.isDestroyed() || held.win.webContents !== sender) {
    return;
  }
  const { win, quit } = held;
  held = null;
  if (!proceed) {
    return;
  }
  if (quit) {
    quitAgreed = true;
    app.quit();
  } else {
    confirmed.add(win);
    win.close();
  }
}
