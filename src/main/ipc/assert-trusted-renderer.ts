import type { BrowserWindow, IpcMainEvent, IpcMainInvokeEvent, WebContents } from 'electron';
import { mainState } from '../state';

/** True when the IPC sender is the primary app window (not settings/health satellites). */
export function isTrustedMainRenderer(sender: WebContents): boolean {
  const mw = mainState.mainWindow;
  return !!mw && !mw.isDestroyed() && sender === mw.webContents;
}

function isOwnedAppWindow(sender: WebContents, win: BrowserWindow | null): boolean {
  return !!win && !win.isDestroyed() && sender === win.webContents;
}

/** True when the IPC sender is the Settings window. */
export function isSettingsRenderer(sender: WebContents): boolean {
  return isOwnedAppWindow(sender, mainState.settingsWindow);
}

/** True when the IPC sender is the assistant window. */
export function isAssistantRenderer(sender: WebContents): boolean {
  return isOwnedAppWindow(sender, mainState.assistantWindow);
}

/** Main, settings, health, dependencies, updater, or assistant window — trusted app-owned UI surfaces. */
export function isTrustedAppRenderer(sender: WebContents): boolean {
  if (isTrustedMainRenderer(sender)) {
    return true;
  }
  return (
    isOwnedAppWindow(sender, mainState.settingsWindow) ||
    isOwnedAppWindow(sender, mainState.healthWindow) ||
    isOwnedAppWindow(sender, mainState.dependenciesWindow) ||
    isOwnedAppWindow(sender, mainState.updaterWindow) ||
    isAssistantRenderer(sender)
  );
}

export function assertTrustedMainRenderer(event: IpcMainEvent | IpcMainInvokeEvent): void {
  if (!isTrustedMainRenderer(event.sender)) {
    throw new Error('Untrusted IPC sender');
  }
}

export function assertTrustedAppRenderer(event: IpcMainEvent | IpcMainInvokeEvent): void {
  if (!isTrustedAppRenderer(event.sender)) {
    throw new Error('Untrusted IPC sender');
  }
}

/** Assistant window only (its conversation, log and approvals). */
export function assertAssistantRenderer(event: IpcMainEvent | IpcMainInvokeEvent): void {
  if (!isAssistantRenderer(event.sender)) {
    throw new Error('Untrusted IPC sender');
  }
}

/** The windows with a voice: main and assistant. */
export function assertTrustedVoiceRenderer(event: IpcMainEvent | IpcMainInvokeEvent): void {
  if (!isTrustedMainRenderer(event.sender) && !isAssistantRenderer(event.sender)) {
    throw new Error('Untrusted IPC sender');
  }
}

/**
 * Same as {@link assertTrustedMainRenderer}; named for `ipcMain.handle` callers that
 * catch and map to `{ ok: false, error: 'Untrusted IPC sender' }`.
 */
export function assertTrustedMainRendererOrThrow(event: IpcMainEvent | IpcMainInvokeEvent): void {
  assertTrustedMainRenderer(event);
}
