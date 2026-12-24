/**
 * The hidden life of the main window. Its renderer stores the replies of the turns it started, so a
 * main window closed while its agents still run (allowed when the assistant window is open) is only
 * hidden, and closes for real once they are done and their replies are saved.
 */
import type { BrowserWindow } from 'electron';
import { ASSISTANT_CONVERSATION_ID } from '../../shared/types/assistant';
import { isBrowserHostWindow } from '../browser/browser-host-window';
import { activeChatStreamCount, onChatStreamStateChange } from '../ipc/handlers/chat-stream-state';
import { runningSubagentCount } from '../ipc/handlers/subagent-events';
import { mainState } from '../state';
import { setMainWindowPresence } from './main-window-presence';

/**
 * How long nothing may run before the hidden window closes: its renderer saves a reply after the turn
 * ends, and may then send a queued message or a follow-up turn, which starts the wait again.
 */
export const SAVE_GRACE_MS = 3_000;
/** Sub-agents end without a stream event, so the count is also read on a timer. */
const POLL_MS = 500;
/** A renderer that has not let its window close by then is hung. */
const CLOSE_TIMEOUT_MS = 2_000;

interface Finishing {
  win: BrowserWindow;
  /** Page popups (sign-in windows) hidden along with it, shown again with it. */
  popups: BrowserWindow[];
  /** The app quits after this: work that starts now no longer extends the wait. */
  lastSave: boolean;
  stop(): void;
}

let finishing: Finishing | null = null;
/** Windows whose close went through; they are gone in a moment and cannot be shown again. */
const leaving = new WeakSet<BrowserWindow>();

/** Agents of the main window's conversations: everything but the assistant and its sub-agents. */
export function mainWindowAgentCount(): number {
  return activeChatStreamCount(ASSISTANT_CONVERSATION_ID) + runningSubagentCount(ASSISTANT_CONVERSATION_ID);
}

export function isMainWindowFinishing(win: BrowserWindow | null = mainState.mainWindow): boolean {
  return !!win && finishing?.win === win;
}

export function isWindowLeaving(win: BrowserWindow): boolean {
  return leaving.has(win);
}

export function markWindowLeaving(win: BrowserWindow): void {
  leaving.add(win);
}

/** Hide the main window until its agents are done, then close it without asking. */
export function hideMainWindowUntilFinished(win: BrowserWindow): void {
  if (isMainWindowFinishing(win)) {
    return;
  }
  const popups: BrowserWindow[] = [];
  for (const child of win.getChildWindows()) {
    if (!isBrowserHostWindow(child)) {
      child.close(); // Settings, Dependencies, Health, Updates: they close with the main window.
    } else if (child.isVisible()) {
      popups.push(child);
      child.hide();
    }
  }

  const onRendererGone = (): void => {
    // Nothing left that could save a reply. Its agents run on in main, and a reopened window
    // rejoins their live turns as it does after a reload.
    release();
    leaving.add(win);
    win.destroy();
  };
  let quietSince: number | null = null;
  const check = (): void => {
    if (!state.lastSave && mainWindowAgentCount() > 0) {
      quietSince = null;
      return;
    }
    quietSince ??= Date.now();
    if (Date.now() - quietSince >= SAVE_GRACE_MS) {
      release();
      leaving.add(win);
      win.close();
      destroyIfStillOpen(win);
    }
  };
  const timer = setInterval(check, POLL_MS);
  const unsubscribe = onChatStreamStateChange(check);
  win.webContents.on('render-process-gone', onRendererGone);
  win.on('closed', release); // Closed by a quit.

  const state: Finishing = {
    win,
    popups,
    lastSave: false,
    stop() {
      clearInterval(timer);
      unsubscribe();
      win.removeListener('closed', release);
      if (!win.isDestroyed()) {
        win.webContents.removeListener('render-process-gone', onRendererGone);
      }
    },
  };
  finishing = state;
  // A hidden page gets no animation frames and slow timers; the renderer needs both to store replies.
  win.webContents.setBackgroundThrottling(false);
  hideWindow(win);
  setMainWindowPresence('finishing');
  check();
}

/**
 * The last visible window is gone: give the hidden main window the save grace only, whatever starts
 * in the meantime. Its `closed` event then quits the app.
 */
export function finishMainWindowLastSave(): void {
  if (finishing) {
    finishing.lastSave = true;
  }
}

/**
 * Bring the main window forward, back from hiding if its agents are still finishing. False when there
 * is no main window to show (none open, or it is closing for good).
 */
export function revealMainWindow(): boolean {
  const win = mainState.mainWindow;
  if (!win || win.isDestroyed() || leaving.has(win)) {
    return false;
  }
  const hidden = finishing?.win === win ? finishing : null;
  if (hidden) {
    release();
    win.webContents.setBackgroundThrottling(true);
    win.show();
    for (const popup of hidden.popups) {
      if (!popup.isDestroyed()) {
        popup.showInactive();
      }
    }
    setMainWindowPresence('open');
  }
  if (win.isMinimized()) {
    win.restore();
  }
  win.focus();
  return true;
}

/** Destroy a window that was asked to close but whose renderer never let it. */
export function destroyIfStillOpen(win: BrowserWindow): void {
  setTimeout(() => {
    if (!win.isDestroyed()) {
      win.destroy();
    }
  }, CLOSE_TIMEOUT_MS);
}

function release(): void {
  finishing?.stop();
  finishing = null;
}

function hideWindow(win: BrowserWindow): void {
  if (process.platform === 'darwin' && win.isFullScreen()) {
    // Hiding a full-screen window on macOS leaves its empty black space behind.
    win.once('leave-full-screen', () => {
      if (isMainWindowFinishing(win)) {
        win.hide();
      }
    });
    win.setFullScreen(false);
    return;
  }
  win.hide();
}
