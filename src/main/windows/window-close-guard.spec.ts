import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The part of Electron's `before-quit` event the guard reads. */
interface QuitEvent {
  defaultPrevented: boolean;
  preventDefault(): void;
}

const mocks = vi.hoisted(() => ({
  appHandlers: new Map<string, (event: QuitEvent) => void>(),
  quit: vi.fn(),
  /** Running turns and sub-agents by conversation id. */
  streams: new Set<string>(),
  subagents: [] as string[],
  streamListeners: new Set<() => void>(),
  hosts: new WeakSet<object>(),
}));

vi.mock('electron', () => ({
  app: {
    on: (event: string, handler: (event: QuitEvent) => void) => mocks.appHandlers.set(event, handler),
    quit: mocks.quit,
  },
}));
vi.mock('../ipc/handlers/chat-stream-state', () => ({
  activeChatStreamCount: (except?: string) => [...mocks.streams].filter((id) => id !== except).length,
  onChatStreamStateChange: (listener: () => void) => {
    mocks.streamListeners.add(listener);
    return () => mocks.streamListeners.delete(listener);
  },
}));
vi.mock('../ipc/handlers/subagent-events', () => ({
  runningSubagentCount: (except?: string) => mocks.subagents.filter((parent) => parent !== except).length,
}));
vi.mock('../browser/browser-host-window', () => ({ isBrowserHostWindow: (win: object) => mocks.hosts.has(win) }));

import type { BrowserWindow, WebContents } from 'electron';
import { ASSISTANT_CONVERSATION_ID } from '../../shared/types/assistant';
import { mainState } from '../state';
import { revealMainWindow, SAVE_GRACE_MS } from './main-window-finishing';
import { getMainWindowPresence, setMainWindowPresence } from './main-window-presence';
import {
  answerCloseConfirm,
  APP_CLOSE_CONFIRM_REQUEST_CHANNEL,
  guardWindowClose,
  quitForLastWindow,
  type GuardedWindowRole,
} from './window-close-guard';

const originalPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

const open = new Set<{ destroy(): void }>();

/** A window whose `close()` runs the `close` listeners the way Electron does, then closes unless one cancels. */
function fakeWindow() {
  const emitter = new EventEmitter();
  const state = { closed: false, crashed: false, loading: false, hung: false, visible: true, focused: false };
  const gone = (): void => {
    if (!state.closed) {
      state.closed = true;
      open.delete(win);
      emitter.emit('closed');
    }
  };
  const webContents = Object.assign(new EventEmitter(), {
    send: vi.fn(),
    setBackgroundThrottling: vi.fn(),
    isDestroyed: () => state.closed,
    isCrashed: () => state.crashed,
    isLoading: () => state.loading,
  });
  const win = Object.assign(emitter, {
    webContents,
    children: [] as object[],
    getChildWindows: () => win.children,
    isDestroyed: () => state.closed,
    isMinimized: () => false,
    isFullScreen: () => false,
    isVisible: () => state.visible,
    isFocused: () => state.focused,
    restore: vi.fn(),
    show: vi.fn(() => void (state.visible = true)),
    showInactive: vi.fn(() => void (state.visible = true)),
    hide: vi.fn(() => void (state.visible = false)),
    focus: vi.fn(),
    destroy: vi.fn(gone),
    close: vi.fn(() => {
      let prevented = false;
      emitter.emit('close', { preventDefault: () => (prevented = true) });
      if (!prevented && !state.hung) {
        gone();
      }
    }),
  });
  open.add(win);
  return { win, webContents, state };
}

type Fake = ReturnType<typeof fakeWindow>;

/** Open the window the way `createMainWindow` / `createAssistantWindow` do. */
function openWindow(role: GuardedWindowRole): Fake {
  const fake = fakeWindow();
  const win = fake.win as unknown as BrowserWindow;
  if (role === 'main') {
    mainState.mainWindow = win;
    setMainWindowPresence('open');
    fake.win.on('closed', () => {
      mainState.mainWindow = null;
      setMainWindowPresence('closed');
    });
  }
  guardWindowClose(role, win);
  return fake;
}

function answer(fake: Fake, proceed: boolean): void {
  answerCloseConfirm(fake.webContents as unknown as WebContents, proceed);
}

function startTurn(id: string): void {
  mocks.streams.add(id);
  mocks.streamListeners.forEach((listener) => listener());
}

function endTurn(id: string): void {
  mocks.streams.delete(id);
  mocks.streamListeners.forEach((listener) => listener());
}

/**
 * `app.quit()` as Electron runs it: `before-quit`, then every window is asked to close unless a
 * handler cancelled the quit. `heldElsewhere` is another handler having cancelled it first.
 * Returns whether the quit was cancelled before it reached the windows.
 */
function quitThrough(windows: Fake[], heldElsewhere = false): boolean {
  const event: QuitEvent = {
    defaultPrevented: heldElsewhere,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  mocks.appHandlers.get('before-quit')?.(event);
  if (!event.defaultPrevented) {
    windows.filter(({ state }) => !state.closed).forEach(({ win }) => win.close());
  }
  return event.defaultPrevented;
}

function asked(fake: Fake): unknown[] {
  return fake.webContents.send.mock.calls
    .filter(([channel]) => channel === APP_CLOSE_CONFIRM_REQUEST_CHANNEL)
    .map(([, request]) => request);
}

/** Let the hidden main window's timers run. */
function pass(ms: number): void {
  vi.advanceTimersByTime(ms);
}

beforeEach(() => {
  vi.useFakeTimers();
  setPlatform('win32');
  mocks.quit.mockReset();
  mocks.streams.clear();
  mocks.subagents = [];
  mainState.mainWindow = null;
});

afterEach(() => {
  // Guard state is module state: no window may leak into the next test.
  [...open].forEach((win) => win.destroy());
  vi.useRealTimers();
  setPlatform(originalPlatform);
});

describe('closing the main window with no assistant window', () => {
  it('closes at once and quits when no agent is running', () => {
    const main = openWindow('main');
    main.win.close();
    expect(main.state.closed).toBe(true);
    expect(asked(main)).toEqual([]);
    // Settings opened by a closed assistant, or a browser tab host, would keep the app alive.
    expect(mocks.quit).toHaveBeenCalledTimes(1);
  });

  it('holds the close and asks the renderer while a turn or a sub-agent is running', () => {
    mocks.streams.add('c1');
    mocks.subagents = ['c1', ASSISTANT_CONVERSATION_ID];
    const main = openWindow('main');
    main.win.close();
    expect(main.state.closed).toBe(false);
    expect(asked(main)).toEqual([{ runningAgents: 3 }]);
    expect(main.win.focus).toHaveBeenCalled();
  });

  it('stays open when the user declines, and asks again on the next close', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    main.win.close();
    answer(main, false);
    expect(main.state.closed).toBe(false);
    main.win.close();
    expect(main.state.closed).toBe(false);
    expect(asked(main)).toHaveLength(2);
  });

  it('closes and quits, without asking twice, once the user confirms', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    main.win.close();
    answer(main, true);
    expect(main.state.closed).toBe(true);
    expect(mocks.quit).toHaveBeenCalledTimes(1);
    expect(quitThrough([main])).toBe(false);
  });

  it('never holds a window whose renderer cannot answer', () => {
    mocks.streams.add('c1');
    const crashed = openWindow('main');
    crashed.state.crashed = true;
    crashed.win.close();
    expect(crashed.state.closed).toBe(true);

    const loading = openWindow('main');
    loading.state.loading = true;
    loading.win.close();
    expect(loading.state.closed).toBe(true);

    const hung = openWindow('main');
    hung.win.emit('unresponsive');
    hung.win.close();
    expect(hung.state.closed).toBe(true);
  });

  it('keeps the app on macOS, where only the main window conversations stop', () => {
    setPlatform('darwin');
    mocks.streams.add(ASSISTANT_CONVERSATION_ID);
    const main = openWindow('main');
    main.win.close();
    expect(main.state.closed).toBe(true);
    expect(asked(main)).toEqual([]);
    expect(mocks.quit).not.toHaveBeenCalled();
  });
});

describe('closing the main window with the assistant window open', () => {
  it('closes it for good, leaving the assistant, when none of its agents run', () => {
    mocks.streams.add(ASSISTANT_CONVERSATION_ID);
    mocks.subagents = [ASSISTANT_CONVERSATION_ID];
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    expect(main.state.closed).toBe(true);
    expect(assistant.state.closed).toBe(false);
    expect(asked(main)).toEqual([]);
    expect(mocks.quit).not.toHaveBeenCalled();
    expect(getMainWindowPresence()).toBe('closed');
  });

  it('hides it without asking while its agents run, and keeps its renderer at full speed', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    main.win.close();
    expect(main.state.closed).toBe(false);
    expect(main.state.visible).toBe(false);
    expect(asked(main)).toEqual([]);
    expect(main.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(false);
    expect(getMainWindowPresence()).toBe('finishing');
    pass(60_000);
    expect(main.state.closed).toBe(false);
  });

  it('closes satellites with it and hides page popups, but leaves tab hosts alone', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    const settings = fakeWindow();
    const popup = fakeWindow();
    const host = fakeWindow();
    host.state.visible = false;
    mocks.hosts.add(popup.win);
    mocks.hosts.add(host.win);
    main.win.children = [settings.win, popup.win, host.win];
    main.win.close();
    expect(settings.state.closed).toBe(true);
    expect(popup.state).toMatchObject({ closed: false, visible: false });
    expect(host.win.hide).not.toHaveBeenCalled();

    revealMainWindow();
    expect(popup.state.visible).toBe(true);
    expect(host.state.visible).toBe(false);
  });

  it('closes for good once its agents are done and the save grace passed', () => {
    mocks.streams.add('c1');
    mocks.subagents = ['c1'];
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();

    endTurn('c1');
    pass(SAVE_GRACE_MS * 2);
    expect(main.state.closed).toBe(false); // Its sub-agent still runs.

    mocks.subagents = [];
    pass(SAVE_GRACE_MS - 500);
    expect(main.state.closed).toBe(false);
    pass(1_000);
    expect(main.state.closed).toBe(true);
    expect(getMainWindowPresence()).toBe('closed');
    expect(asked(main)).toEqual([]);
    expect(assistant.state.closed).toBe(false);
    expect(mocks.quit).not.toHaveBeenCalled();
    expect(mocks.streamListeners.size).toBe(0);
  });

  it('starts the grace again when work resumes, however short', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    main.win.close();
    endTurn('c1');
    pass(SAVE_GRACE_MS - 600);
    startTurn('c1'); // A queued message, over before the next poll.
    pass(100);
    endTurn('c1');
    pass(SAVE_GRACE_MS - 600);
    expect(main.state.closed).toBe(false);
    pass(1_200);
    expect(main.state.closed).toBe(true);
  });

  it('ignores the assistant working when it decides the main window is done', () => {
    mocks.streams.add('c1');
    mocks.streams.add(ASSISTANT_CONVERSATION_ID);
    const main = openWindow('main');
    openWindow('assistant');
    main.win.close();
    endTurn('c1');
    pass(SAVE_GRACE_MS + 500);
    expect(main.state.closed).toBe(true);
  });

  it('comes back, and is asked about normally again, when it is opened while finishing', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    expect(revealMainWindow()).toBe(true);
    expect(main.state.visible).toBe(true);
    expect(main.webContents.setBackgroundThrottling).toHaveBeenLastCalledWith(true);
    expect(getMainWindowPresence()).toBe('open');

    endTurn('c1');
    pass(SAVE_GRACE_MS * 3);
    expect(main.state.closed).toBe(false);

    assistant.win.close();
    startTurn('c1');
    main.win.close();
    expect(asked(main)).toEqual([{ runningAgents: 1 }]);
  });

  it('drops a hidden window whose renderer crashes, or that was crashed already', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    main.win.close();
    main.webContents.emit('render-process-gone');
    expect(main.state.closed).toBe(true);
    expect(getMainWindowPresence()).toBe('closed');

    const crashed = openWindow('main');
    crashed.state.crashed = true;
    crashed.win.close();
    expect(crashed.state.closed).toBe(true);
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it('destroys a hidden window that hangs instead of closing', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    main.win.close();
    main.state.hung = true;
    endTurn('c1');
    pass(SAVE_GRACE_MS + 500);
    expect(main.state.closed).toBe(false);
    expect(revealMainWindow()).toBe(false);
    pass(2_000);
    expect(main.state.closed).toBe(true);
  });

  it('leaves full screen before hiding on macOS', () => {
    setPlatform('darwin');
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    const setFullScreen = vi.fn();
    Object.assign(main.win, { isFullScreen: () => true, setFullScreen });
    main.win.close();
    expect(setFullScreen).toHaveBeenCalledWith(false);
    expect(main.state.visible).toBe(true);
    main.win.emit('leave-full-screen');
    expect(main.state.visible).toBe(false);
  });
});

describe('closing the assistant window', () => {
  it('just closes while the main window is visible, even with its own turn running', () => {
    mocks.streams.add(ASSISTANT_CONVERSATION_ID);
    openWindow('main');
    const assistant = openWindow('assistant');
    assistant.win.close();
    expect(assistant.state.closed).toBe(true);
    expect(asked(assistant)).toEqual([]);
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it('quits when the main window is closed', () => {
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    assistant.win.close();
    expect(assistant.state.closed).toBe(true);
    expect(mocks.quit).toHaveBeenCalledTimes(1);
    quitForLastWindow(); // `window-all-closed` fires as well.
    expect(mocks.quit).toHaveBeenCalledTimes(1);
  });

  it('asks first when its own turn would be stopped', () => {
    mocks.streams.add(ASSISTANT_CONVERSATION_ID);
    const assistant = openWindow('assistant');
    assistant.win.close();
    expect(assistant.state.closed).toBe(false);
    expect(asked(assistant)).toEqual([{ runningAgents: 1 }]);

    answer(assistant, true);
    expect(assistant.state.closed).toBe(true);
    expect(mocks.quit).toHaveBeenCalledTimes(1);
    expect(quitThrough([assistant])).toBe(false);
  });

  it('asks about the agents of a hidden main window, then quits with it, asking once', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    assistant.win.close();
    expect(asked(assistant)).toEqual([{ runningAgents: 1 }]);
    expect(assistant.state.closed).toBe(false);

    answer(assistant, true);
    expect(assistant.state.closed).toBe(true);
    expect(mocks.quit).toHaveBeenCalledTimes(1);
    expect(quitThrough([main, assistant])).toBe(false);
    expect(main.state.closed).toBe(true);
    expect(asked(main)).toEqual([]);
  });

  it('lets an idle hidden main window save first, then quits, whatever starts meanwhile', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    endTurn('c1');
    assistant.win.close();
    expect(assistant.state.closed).toBe(true);
    expect(mocks.quit).not.toHaveBeenCalled();

    startTurn('c2');
    pass(SAVE_GRACE_MS + 500);
    expect(main.state.closed).toBe(true);
    expect(mocks.quit).toHaveBeenCalledTimes(1);
    expect(quitThrough([main])).toBe(false);
  });

  it('only closes when the main window came back before the answer', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    assistant.win.close();
    revealMainWindow();
    answer(assistant, true);
    expect(assistant.state.closed).toBe(true);
    expect(main.state.closed).toBe(false);
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it('never quits on macOS: the hidden main window finishes on its own', () => {
    setPlatform('darwin');
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    assistant.win.close();
    expect(assistant.state.closed).toBe(true);
    expect(asked(assistant)).toEqual([]);
    pass(SAVE_GRACE_MS * 2);
    expect(main.state.closed).toBe(false);
    endTurn('c1');
    pass(SAVE_GRACE_MS + 500);
    expect(main.state.closed).toBe(true);
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it('takes the answer only from the window that was asked', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    main.win.close();
    answer(fakeWindow(), true);
    expect(main.state.closed).toBe(false);
    answer(main, true);
    expect(main.state.closed).toBe(true);
  });

  it('ignores an answer when no close is held', () => {
    const main = openWindow('main');
    answer(main, true);
    expect(main.state.closed).toBe(false);
    expect(mocks.quit).not.toHaveBeenCalled();
  });
});

describe('quitting the app', () => {
  it('holds a quit before any window is asked to close', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    // Electron closes every window once a quit gets past `before-quit`, so it must stop there.
    expect(quitThrough([main])).toBe(true);
    expect(main.win.close).not.toHaveBeenCalled();
    expect(asked(main)).toEqual([{ runningAgents: 1 }]);
  });

  it('lets a quit through when no agent is running', () => {
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    expect(quitThrough([main, assistant])).toBe(false);
    expect(main.state.closed && assistant.state.closed).toBe(true);
    expect(asked(main)).toEqual([]);
  });

  it('resumes a held quit as a quit, closing both windows without hiding or asking again', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    quitThrough([main, assistant]);
    answer(main, true);
    expect(mocks.quit).toHaveBeenCalledTimes(1);

    expect(quitThrough([main, assistant])).toBe(false);
    expect(main.state.closed && assistant.state.closed).toBe(true);
    expect(main.win.hide).not.toHaveBeenCalled();
    expect(asked(main)).toHaveLength(1);
    expect(asked(assistant)).toEqual([]);
  });

  it('does not treat a later window close as a quit after a quit was declined', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    quitThrough([main]);
    answer(main, false);
    main.win.close();
    expect(getMainWindowPresence()).toBe('finishing');
    expect(mocks.quit).not.toHaveBeenCalled();
  });

  it('keeps a held quit a quit when the window is closed again before the answer', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    openWindow('assistant');
    quitThrough([main]);
    main.win.close();
    expect(main.state.visible).toBe(true);
    expect(asked(main)).toHaveLength(2);
    answer(main, true);
    expect(main.state.closed).toBe(false);
    expect(mocks.quit).toHaveBeenCalledTimes(1);
  });

  it('asks in the focused window, and stays with the one already asking', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    assistant.state.focused = true;
    quitThrough([main, assistant]);
    assistant.state.focused = false;
    main.state.focused = true;
    quitThrough([main, assistant]);
    expect(asked(assistant)).toHaveLength(2);
    expect(asked(main)).toEqual([]);
  });

  it('asks in the assistant window when the main window is gone, hidden or cannot answer', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.state.crashed = true;
    expect(quitThrough([main, assistant])).toBe(true);
    expect(asked(assistant)).toHaveLength(1);
    answer(assistant, false);

    main.state.crashed = false;
    main.win.close();
    expect(quitThrough([main, assistant])).toBe(true);
    expect(asked(assistant)).toHaveLength(2);
    answer(assistant, false);
    main.win.destroy();
    expect(quitThrough([assistant])).toBe(true);
    expect(asked(assistant)).toHaveLength(3);
    expect(asked(main)).toEqual([]);
  });

  it('shows a hidden main window to ask when it is the only one left (macOS)', () => {
    setPlatform('darwin');
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    assistant.win.close();
    expect(quitThrough([main])).toBe(true);
    expect(main.state.visible).toBe(true);
    expect(getMainWindowPresence()).toBe('open');
    expect(asked(main)).toHaveLength(1);
  });

  it('leaves a quit another handler is holding, and asks when that handler quits for real', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    quitThrough([main], true);
    expect(asked(main)).toEqual([]);
    expect(quitThrough([main])).toBe(true);
    expect(asked(main)).toHaveLength(1);
  });

  it('does not ask again when another handler holds a quit the user already agreed to', () => {
    mocks.streams.add(ASSISTANT_CONVERSATION_ID);
    const assistant = openWindow('assistant');
    quitThrough([assistant]);
    answer(assistant, true);
    quitThrough([assistant], true);
    expect(quitThrough([assistant])).toBe(false);
    expect(asked(assistant)).toHaveLength(1);
  });

  it('does not let a hung hidden main window block a quit', () => {
    mocks.streams.add('c1');
    const main = openWindow('main');
    const assistant = openWindow('assistant');
    main.win.close();
    main.state.hung = true;
    quitThrough([main, assistant]);
    answer(assistant, true);
    quitThrough([main, assistant]);
    expect(main.state.closed).toBe(false);
    pass(2_000);
    expect(main.state.closed).toBe(true);
  });
});
