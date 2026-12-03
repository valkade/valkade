/**
 * The hidden offscreen window that hosts one browser tab. It is never shown or focused; its
 * pixels reach the app only as frames (GPU shared textures when hardware acceleration is active,
 * else CPU bitmaps). No preload, sandboxed, and never `hardenBrowserWindow` (that policy only
 * allows app origins).
 */
import { app, BrowserWindow, sharedTexture, type Session, type WebPreferences } from 'electron';

const hostWindows = new WeakSet<BrowserWindow>();
let gpuSharedTextureDisabled = false;

/** True for windows that show web pages: tab hosts and page popup windows (never app windows). */
export function isBrowserHostWindow(win: BrowserWindow | null | undefined): boolean {
  return !!win && hostWindows.has(win);
}

/** Mark a window that shows untrusted web content, so app broadcasts and window counts skip it. */
export function markBrowserContentWindow(win: BrowserWindow): void {
  hostWindows.add(win);
}

/** webPreferences every window showing web pages gets: sandboxed, no Node, no preload. */
export function contentWebPreferences(): WebPreferences {
  return {
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    plugins: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    safeDialogs: true,
    disableDialogs: true,
    autoplayPolicy: 'document-user-activation-required',
  };
}

/** True when Electron can paint offscreen tabs via zero-copy GPU shared textures. */
export function isGpuSharedTextureSupported(settingEnabled: boolean): boolean {
  if (!settingEnabled || gpuSharedTextureDisabled) return false;
  if (!sharedTexture || typeof sharedTexture.importSharedTexture !== 'function' || typeof sharedTexture.sendSharedTexture !== 'function') {
    return false;
  }
  try {
    if (!app.isHardwareAccelerationEnabled()) return false;
    if (app.commandLine?.hasSwitch?.('disable-gpu')) return false;
  } catch {
    return false;
  }
  return true;
}

/** Latch off GPU shared textures for the rest of this app session after persistent GPU failures. */
export function disableGpuSharedTextureForSession(): void {
  gpuSharedTextureDisabled = true;
}

/** Test hook. */
export function resetGpuSharedTextureSupportForTests(): void {
  gpuSharedTextureDisabled = false;
}

export interface BrowserHostWindowOptions {
  session: Session;
  width: number;
  height: number;
  deviceScaleFactor: number;
  useSharedTexture: boolean;
}

export function createBrowserHostWindow(opts: BrowserHostWindowOptions): BrowserWindow {
  const win = new BrowserWindow({
    show: false,
    frame: false,
    thickFrame: false,
    hasShadow: false,
    skipTaskbar: true,
    useContentSize: true,
    enableLargerThanScreen: true,
    width: opts.width,
    height: opts.height,
    backgroundColor: '#ffffff',
    webPreferences: {
      ...contentWebPreferences(),
      session: opts.session,
      // Start throttled; BrowserTabHost disables throttling while visible, agent-driven or recording.
      backgroundThrottling: true,
      offscreen: { useSharedTexture: opts.useSharedTexture, deviceScaleFactor: opts.deviceScaleFactor },
    },
  });
  markBrowserContentWindow(win);
  // Defense in depth: nothing may ever put the host on screen (e.g. HTML fullscreen).
  win.on('show', () => win.hide());
  win.setMenu(null);
  return win;
}
