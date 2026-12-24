/** Opening the main and assistant windows: single instances, presence, and what a reopened one needs. */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (event: { sender: unknown }, ...args: unknown[]) => void;

const mocks = vi.hoisted(() => ({
  created: [] as { options: Record<string, unknown>; win: FakeWindow }[],
  failNext: false,
  ipc: new Map<string, Listener>(),
  quit: vi.fn(),
  createSettingsWindow: vi.fn(),
  killShells: vi.fn(),
  disposeTabs: vi.fn(),
}));

interface FakeWindow extends EventEmitter {
  webContents: EventEmitter & { send: ReturnType<typeof vi.fn> };
  minimized: boolean;
  focus: ReturnType<typeof vi.fn>;
  restore: ReturnType<typeof vi.fn>;
  loadFile: ReturnType<typeof vi.fn>;
  isDestroyed(): boolean;
  close(): void;
}

vi.mock('electron', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class BrowserWindow extends Emitter {
    minimized = false;
    private gone = false;
    webContents = Object.assign(new Emitter(), {
      send: vi.fn(),
      isDestroyed: () => this.gone,
      isCrashed: () => false,
      isLoading: () => false,
    });
    focus = vi.fn();
    restore = vi.fn();
    removeMenu = vi.fn();
    loadFile = vi.fn();
    isDestroyed = () => this.gone;
    isMinimized = () => this.minimized;
    isMaximized = () => true;
    constructor(options: Record<string, unknown>) {
      super();
      if (mocks.failNext) {
        mocks.failNext = false;
        throw new Error('no display');
      }
      mocks.created.push({ options, win: this as unknown as FakeWindow });
    }
    close(): void {
      if (!this.gone) {
        this.emit('close', { preventDefault: () => undefined });
        this.gone = true;
        this.emit('closed');
      }
    }
  }
  return {
    BrowserWindow,
    app: { on: vi.fn(), quit: mocks.quit },
    ipcMain: { on: (channel: string, listener: Listener) => mocks.ipc.set(channel, listener) },
  };
});
vi.mock('../constants', () => ({ DEV_SERVER_URL: '' }));
vi.mock('../menu/application-menu', () => ({ buildMenu: vi.fn() }));
vi.mock('../utils/app-icon', () => ({ resolveAppIconPath: () => null }));
vi.mock('../utils/harden-browser-window', () => ({
  framelessWindowShapeOptions: () => ({}),
  hardenBrowserWindow: vi.fn(),
  secureWebPreferences: () => ({}),
}));
vi.mock('../utils/reveal-browser-window', () => ({ attachBrowserWindowRevealFallbacks: vi.fn() }));
vi.mock('../utils/register-selectable-text-context-menu', () => ({ registerSelectableTextContextMenu: vi.fn() }));
vi.mock('../browser', () => ({ disposeBrowserTabs: mocks.disposeTabs }));
vi.mock('../browser/browser-host-window', () => ({ isBrowserHostWindow: () => false }));
vi.mock('../ipc/handlers/workspace-pty', () => ({ killUserWorkspacePtySessions: mocks.killShells }));
vi.mock('../ipc/handlers/chat-stream-state', () => ({
  activeChatStreamCount: () => 0,
  onChatStreamStateChange: () => () => undefined,
}));
vi.mock('../ipc/handlers/subagent-events', () => ({ runningSubagentCount: () => 0 }));
vi.mock('./settings-window', () => ({
  createSettingsWindow: mocks.createSettingsWindow,
  parseSettingsWindowTab: (tab: unknown) => (tab === 'themes' ? tab : undefined),
}));

import { mainState } from '../state';
import { createAssistantWindow, registerAssistantWindowIpc } from './assistant-window';
import { createMainWindow } from './main-window';
import { getMainWindowPresence } from './main-window-presence';

function lastCreated() {
  return mocks.created[mocks.created.length - 1];
}

function send(channel: string, sender: unknown, ...args: unknown[]): void {
  mocks.ipc.get(channel)!({ sender }, ...args);
}

beforeEach(() => {
  mocks.created.length = 0;
  mocks.ipc.clear();
  vi.clearAllMocks();
  registerAssistantWindowIpc();
});

afterEach(() => {
  mocks.created.forEach(({ win }) => win.close());
});

describe('main window', () => {
  it('stays closed, and can be opened later, when the window cannot be created', () => {
    mocks.failNext = true;
    expect(() => createMainWindow()).toThrow('no display');
    expect(getMainWindowPresence()).toBe('closed');
    expect(mainState.mainWindow).toBeNull();
    createMainWindow();
    expect(getMainWindowPresence()).toBe('open');
  });

  it('leaves nothing of the old window behind when it closes, so a new one can open', () => {
    createAssistantWindow();
    createMainWindow();
    const first = lastCreated().win;
    mainState.monacoWorkspaceUnsavedPaths = ['a.ts'];
    first.close();
    expect(getMainWindowPresence()).toBe('closed');
    expect(mainState.mainWindow).toBeNull();
    expect(mainState.monacoWorkspaceUnsavedPaths).toEqual([]);
    expect(mocks.killShells).toHaveBeenCalledTimes(1);
    expect(mocks.disposeTabs).toHaveBeenCalledTimes(1);
    expect(mocks.quit).not.toHaveBeenCalled();

    createMainWindow();
    expect(lastCreated().win).not.toBe(first);
    expect(mainState.mainWindow).toBe(lastCreated().win);
    expect(getMainWindowPresence()).toBe('open');
  });
});

describe('assistant window', () => {
  it('is an independent, resizable app window on its own route', () => {
    createMainWindow();
    createAssistantWindow();
    const { options, win } = lastCreated();
    expect(options).not.toHaveProperty('parent');
    expect(options).not.toHaveProperty('alwaysOnTop');
    expect(options).toMatchObject({ frame: false, title: 'ValkAde Assistant', minWidth: 520, minHeight: 420 });
    expect(win.loadFile).toHaveBeenCalledWith(expect.any(String), { hash: '/assistant' });
    win.emit('maximize');
    expect(win.webContents.send).toHaveBeenCalledWith('window-maximized-changed', true);
  });

  it('is opened once: any app window asking again brings it forward', () => {
    createMainWindow();
    const main = lastCreated().win;
    send('open-assistant-window', { foreign: true });
    expect(mocks.created).toHaveLength(1);
    send('open-assistant-window', main.webContents);
    const assistant = lastCreated().win;
    assistant.minimized = true;
    send('open-assistant-window', main.webContents);
    expect(mocks.created).toHaveLength(2);
    expect(assistant.restore).toHaveBeenCalled();
    expect(assistant.focus).toHaveBeenCalled();
  });

  it('alone may open the main window, creating it or bringing it forward', () => {
    createAssistantWindow();
    const assistant = lastCreated().win;
    send('open-main-window', assistant.webContents);
    expect(mocks.created).toHaveLength(2);
    const main = lastCreated().win;
    send('open-main-window', main.webContents);
    expect(main.focus).not.toHaveBeenCalled();
    send('open-main-window', assistant.webContents);
    expect(mocks.created).toHaveLength(2);
    expect(main.focus).toHaveBeenCalledTimes(1);
  });

  it('may open Settings (the main window asks through the chat handlers)', () => {
    createMainWindow();
    send('open-settings-window', lastCreated().win.webContents, 'themes');
    expect(mocks.createSettingsWindow).not.toHaveBeenCalled();
    createAssistantWindow();
    send('open-settings-window', lastCreated().win.webContents, 'themes');
    expect(mocks.createSettingsWindow).toHaveBeenCalledWith('themes');
  });
});
