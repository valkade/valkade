import { BrowserWindow, ipcMain } from 'electron';
import path = require('path');
import { DEV_SERVER_URL } from '../constants';
import { assertAssistantRenderer, assertTrustedAppRenderer } from '../ipc/assert-trusted-renderer';
import { mainState } from '../state';
import { resolveAppIconPath } from '../utils/app-icon';
import {
  framelessWindowShapeOptions,
  hardenBrowserWindow,
  secureWebPreferences,
} from '../utils/harden-browser-window';
import { attachBrowserWindowRevealFallbacks } from '../utils/reveal-browser-window';
import { registerSelectableTextContextMenu } from '../utils/register-selectable-text-context-menu';
import { warmVoiceEngines } from '../tts/warm-voice';
import { createMainWindow } from './main-window';
import { isWindowLeaving } from './main-window-finishing';
import { createSettingsWindow, parseSettingsWindowTab } from './settings-window';
import { guardWindowClose } from './window-close-guard';

function preloadPath(): string {
  return path.join(__dirname, '..', '..', 'preload', 'preload.bundle.js');
}

function rendererIndexHtml(): string {
  return path.join(__dirname, '..', '..', 'renderer', 'browser', 'index.html');
}

/**
 * The assistant (`#/assistant`): a window of its own, not a child of the main window, so either can
 * close while the other stays (`window-close-guard.ts` has the rules).
 */
export function createAssistantWindow(): void {
  const existing = mainState.assistantWindow;
  if (existing && !existing.isDestroyed()) {
    if (isWindowLeaving(existing)) {
      existing.once('closed', () => createAssistantWindow());
      return;
    }
    if (existing.isMinimized()) {
      existing.restore();
    }
    existing.focus();
    return;
  }

  const icon = resolveAppIconPath();
  const win = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 520,
    minHeight: 420,
    frame: false,
    ...framelessWindowShapeOptions(),
    show: false,
    backgroundColor: '#1c1916',
    title: 'ValkAde Assistant',
    ...(icon ? { icon } : {}),
    webPreferences: secureWebPreferences(preloadPath()),
  });
  mainState.assistantWindow = win;
  win.on('closed', () => {
    if (mainState.assistantWindow === win) {
      mainState.assistantWindow = null;
    }
  });
  guardWindowClose('assistant', win);
  hardenBrowserWindow(win);
  win.removeMenu();
  registerSelectableTextContextMenu(win);
  // The page's own <title> would name it like the main window in the taskbar.
  win.on('page-title-updated', (event) => event.preventDefault());
  attachBrowserWindowRevealFallbacks(win);

  const broadcastMaximized = (): void => {
    win.webContents.send('window-maximized-changed', win.isMaximized());
  };
  win.on('maximize', broadcastMaximized);
  win.on('unmaximize', broadcastMaximized);
  win.webContents.on('did-finish-load', broadcastMaximized);

  if (DEV_SERVER_URL) {
    win.loadURL(`${DEV_SERVER_URL}/#/assistant`);
  } else {
    win.loadFile(rendererIndexHtml(), { hash: '/assistant' });
  }
  void warmVoiceEngines();
}

/** Opening the assistant, and what the assistant window may open. */
export function registerAssistantWindowIpc(): void {
  ipcMain.on('open-assistant-window', (event) => {
    try {
      assertTrustedAppRenderer(event);
    } catch {
      return;
    }
    createAssistantWindow();
  });

  ipcMain.on('open-main-window', (event) => {
    try {
      assertAssistantRenderer(event);
    } catch {
      return;
    }
    createMainWindow();
  });

  // The chat handlers' listener on this channel answers the main window only.
  ipcMain.on('open-settings-window', (event, tab?: unknown) => {
    try {
      assertAssistantRenderer(event);
    } catch {
      return;
    }
    createSettingsWindow(parseSettingsWindowTab(tab));
  });
}
