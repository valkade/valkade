/**
 * A page popup that asks for a window of its own (`window.open` with a size or `popup`, as
 * "Sign in with …" buttons do) opens as a small real window, as in Chrome, instead of a tab. That
 * keeps `window.opener` and `postMessage` working, which OAuth popups need to report back.
 *
 * Why not a tab: tabs render offscreen, and Electron (45, still on main) never gives an offscreen
 * popup its size: `AddNewContents` doesn't call `OffScreenWebContentsView::SetWebContents`, so
 * the view stays 0×0 and paints nothing.
 *
 * The window is as untrusted as a tab host: sandboxed, no preload, skipped by app broadcasts
 * (`markBrowserContentWindow`), and held to the same navigation policy. It belongs to no tab, so
 * session hooks deny its permission requests and cancel its downloads. Its title always leads with
 * the page's host, so a sign-in form can't hide where it really is.
 */
import { BrowserWindow, type BrowserWindowConstructorOptions, type Rectangle, type WebContents } from 'electron';
import { contentWebPreferences, markBrowserContentWindow } from './browser-host-window';
import { checkNavigationSync } from './navigation-policy';

export const POPUP_WINDOW_LIMITS = { minWidth: 360, maxWidth: 1200, minHeight: 320, maxHeight: 1000 } as const;
const DEFAULT_POPUP_SIZE = { width: 520, height: 640 };

export interface PopupWindowHooks {
  /** The popup opened another window: it becomes a tab (already policy-checked). */
  onWindowOpen(url: string): void;
}

/** The popup's size from its `window.open` features, clamped; the page never picks the position. */
export function popupBounds(requested: { width?: number; height?: number }, parent: Rectangle | null): Rectangle {
  const clamp = (value: number | undefined, fallback: number, min: number, max: number) =>
    Math.round(Math.min(max, Math.max(min, Number.isFinite(value) && value! > 0 ? value! : fallback)));
  const width = clamp(requested.width, DEFAULT_POPUP_SIZE.width, POPUP_WINDOW_LIMITS.minWidth, POPUP_WINDOW_LIMITS.maxWidth);
  const height = clamp(requested.height, DEFAULT_POPUP_SIZE.height, POPUP_WINDOW_LIMITS.minHeight, POPUP_WINDOW_LIMITS.maxHeight);
  if (!parent) return { x: 0, y: 0, width, height };
  return {
    x: Math.round(parent.x + (parent.width - width) / 2),
    y: Math.round(parent.y + Math.max(0, (parent.height - height) / 3)),
    width,
    height,
  };
}

/** Window title: the page's host first (marked when not HTTPS), then its own title. */
export function popupTitle(url: string, pageTitle: string): string {
  let site = '';
  try {
    const parsed = new URL(url);
    site = parsed.host ? (parsed.protocol === 'https:' ? parsed.host : `Not secure: ${parsed.host}`) : '';
  } catch {
    // keep empty
  }
  const title = pageTitle.replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!site) return title || 'Popup';
  return title && title !== site ? `${site} | ${title}` : site;
}

/** Build the window around the popup's own webContents (`createWindow` options from Electron). */
export function createBrowserPopupWindow(
  options: BrowserWindowConstructorOptions,
  parent: BrowserWindow | null,
  hooks: PopupWindowHooks,
): BrowserWindow {
  const bounds = popupBounds(options, parent && !parent.isDestroyed() ? parent.getBounds() : null);
  // Electron passes the popup's already-created webContents here; its typings don't list the field.
  const guest = (options as { webContents?: WebContents }).webContents;
  const adopted = (guest ? { webContents: guest } : {}) as BrowserWindowConstructorOptions;
  const win = new BrowserWindow({
    // Only the webContents is taken from the page's request; everything else is ours.
    ...adopted,
    ...(parent && !parent.isDestroyed() ? { parent, x: bounds.x, y: bounds.y } : { center: true }),
    // window.open sizes are the page's viewport, as in browsers.
    useContentSize: true,
    width: bounds.width,
    height: bounds.height,
    minWidth: POPUP_WINDOW_LIMITS.minWidth,
    minHeight: POPUP_WINDOW_LIMITS.minHeight,
    show: true,
    autoHideMenuBar: true,
    fullscreenable: false,
    backgroundColor: '#ffffff',
    title: 'Loading…',
    webPreferences: contentWebPreferences(),
  });
  markBrowserContentWindow(win);
  win.setMenu(null);
  wirePopupContents(win, hooks);
  return win;
}

function wirePopupContents(win: BrowserWindow, hooks: PopupWindowHooks): void {
  const wc = win.webContents;
  let pageTitle = '';
  const refreshTitle = () => {
    if (!win.isDestroyed()) win.setTitle(popupTitle(wc.getURL(), pageTitle));
  };
  const guard = (event: { preventDefault(): void }, url: string, subframe: boolean) => {
    if (checkNavigationSync(url, 'user', { subframe }).allowed === false) event.preventDefault();
  };

  wc.setWebRTCIPHandlingPolicy('default_public_interface_only');
  wc.setWindowOpenHandler(({ url }) => {
    const verdict = checkNavigationSync(url, 'user');
    if (verdict.allowed === true) hooks.onWindowOpen(verdict.url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (details) => guard(details, details.url, !details.isMainFrame));
  wc.on('will-frame-navigate', (details) => guard(details, details.url, !details.isMainFrame));
  wc.on('will-redirect', (details) => guard(details, details.url, !details.isMainFrame));
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.on('will-prevent-unload', (event) => event.preventDefault());
  wc.on('select-bluetooth-device', (event, _devices, callback) => {
    event.preventDefault();
    callback('');
  });
  wc.on('page-title-updated', (event, title) => {
    event.preventDefault();
    pageTitle = title;
    refreshTitle();
  });
  wc.on('did-navigate', () => {
    pageTitle = '';
    refreshTitle();
  });
  wc.on('did-navigate-in-page', (_event, _url, isMainFrame) => {
    if (isMainFrame) refreshTitle();
  });
  // No menu, so give the usual close shortcut back.
  wc.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && (input.control || input.meta) && !input.alt && input.key.toLowerCase() === 'w') {
      event.preventDefault();
      win.close();
    }
  });
}
