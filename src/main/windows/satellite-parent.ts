import type { BrowserWindow } from 'electron';
import { mainState } from '../state';
import { getMainWindowPresence } from './main-window-presence';

/**
 * The window a new Settings, Dependencies, Health or Updates window belongs to: the main window while
 * it is on screen. Null when the assistant window asked with the main window closed, hidden or
 * minimized; the new window then stands alone.
 */
export function satelliteParent(): BrowserWindow | null {
  const win = mainState.mainWindow;
  if (!win || win.isDestroyed() || getMainWindowPresence() === 'finishing' || win.isMinimized?.()) {
    return null;
  }
  return win;
}

/** Bring an open satellite forward, with its parent: a minimized parent hides its child windows. */
export function focusSatellite(win: BrowserWindow): void {
  const parent = win.getParentWindow?.();
  if (parent && !parent.isDestroyed() && parent.isMinimized()) {
    parent.restore();
  }
  if (win.isMinimized?.()) {
    win.restore();
  }
  win.focus();
}
