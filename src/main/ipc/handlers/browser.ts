/**
 * Integrated browser IPC. Main-window only. Dev browser-bridge tabs (which act as the main window
 * but cannot receive MessagePorts) get `frames-unavailable` and fall back to preview polling;
 * they never resize or hide the real window's pages.
 */
import { ipcMain, shell, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { BROWSER_IPC, type BrowserFailure, type BrowserResult, type BrowserTabState } from '../../../shared/browser/browser-ipc';
import { systemBrowserUrl } from '../../../shared/browser/sign-in-rejection';
import { getBrowserTabManager } from '../../browser';
import {
  parseAttachView,
  parseBrowserInputEvent,
  parseContextAction,
  parseControlAction,
  parseCreateTab,
  parseFind,
  parseHistoryAction,
  parseTabId,
  parseViewport,
} from '../../browser/browser-ipc-validate';
import { isBrowserBridgeEvent } from '../../main-window-view';
import { assertTrustedMainRenderer, isTrustedMainRenderer } from '../assert-trusted-renderer';

const INVALID: BrowserFailure = { ok: false, error: 'Invalid request.' };

function trusted(event: IpcMainInvokeEvent): boolean {
  try {
    assertTrustedMainRenderer(event);
    return true;
  } catch {
    return false;
  }
}

function field(raw: unknown, key: string): unknown {
  return raw && typeof raw === 'object' ? (raw as Record<string, unknown>)[key] : undefined;
}

export function registerBrowserIpc(): void {
  const handle = <T>(channel: string, fn: (event: IpcMainInvokeEvent, raw: unknown) => T | Promise<T>) => {
    ipcMain.handle(channel, async (event, raw: unknown) => {
      if (!trusted(event)) return { ok: false, error: 'Untrusted IPC sender' };
      return fn(event, raw);
    });
  };
  const on = (channel: string, fn: (event: IpcMainEvent, raw: unknown) => void) => {
    ipcMain.on(channel, (event, raw: unknown) => {
      if (isTrustedMainRenderer(event.sender)) fn(event, raw);
    });
  };
  const tabs = () => getBrowserTabManager();

  handle(BROWSER_IPC.createTab, (_event, raw): BrowserResult<{ tab: BrowserTabState }> => {
    const req = parseCreateTab(raw);
    if (!req) return INVALID;
    const result = tabs().createTab(req, 'user');
    return result.ok ? { ok: true, tab: result.value } : result;
  });
  handle(BROWSER_IPC.closeTab, (_event, raw): BrowserResult => {
    const tabId = parseTabId(raw);
    if (!tabId) return INVALID;
    tabs().closeTab(tabId);
    return { ok: true };
  });
  handle(BROWSER_IPC.unloadTab, (_event, raw): BrowserResult => {
    const tabId = parseTabId(raw);
    if (!tabId) return INVALID;
    tabs().unloadTab(tabId);
    return { ok: true };
  });
  handle(BROWSER_IPC.listTabs, (): BrowserResult<{ tabs: BrowserTabState[] }> => ({ ok: true, tabs: tabs().listTabs() }));
  handle(BROWSER_IPC.navigate, (_event, raw): BrowserResult<{ url: string }> => {
    const tabId = parseTabId(field(raw, 'tabId'));
    const text = field(raw, 'text');
    if (!tabId || typeof text !== 'string' || text.length > 8192) return INVALID;
    const result = tabs().navigateFromAddressBar(tabId, text);
    return result.ok ? { ok: true, url: result.value.url } : result;
  });
  handle(BROWSER_IPC.history, (_event, raw): BrowserResult => {
    const tabId = parseTabId(field(raw, 'tabId'));
    const action = parseHistoryAction(field(raw, 'action'));
    if (!tabId || !action) return INVALID;
    return tabs().history(tabId, action) ? { ok: true } : { ok: false, error: 'Unknown tab.' };
  });
  handle(BROWSER_IPC.attachView, (event, raw): BrowserResult<{ epoch: number; tab: BrowserTabState }> => {
    if (isBrowserBridgeEvent(event)) return { ok: false, error: 'frames-unavailable' };
    const req = parseAttachView(raw);
    if (!req) return INVALID;
    const result = tabs().attachView(req.tabId, event.sender, req.viewport, req.visible, {
      supportsSharedTexture: req.supportsSharedTexture === true,
    });
    return result.ok ? { ok: true, epoch: result.value.epoch, tab: result.value.state } : result;
  });
  handle(BROWSER_IPC.detachView, (event, raw): BrowserResult => {
    if (isBrowserBridgeEvent(event)) return { ok: true };
    const tabId = parseTabId(field(raw, 'tabId'));
    const epoch = field(raw, 'epoch');
    if (!tabId || typeof epoch !== 'number') return INVALID;
    tabs().detachView(tabId, epoch);
    return { ok: true };
  });
  handle(BROWSER_IPC.capturePreview, async (_event, raw): Promise<BrowserResult<{ dataUrl: string | null }>> => {
    const tabId = parseTabId(raw);
    if (!tabId) return INVALID;
    return { ok: true, dataUrl: await tabs().capturePreview(tabId) };
  });
  handle(BROWSER_IPC.find, (_event, raw): BrowserResult => {
    const req = parseFind(raw);
    if (!req) return INVALID;
    tabs().find(req.tabId, req.text, req.forward, req.findNext);
    return { ok: true };
  });
  handle(BROWSER_IPC.stopFind, (_event, raw): BrowserResult => {
    const tabId = parseTabId(raw);
    if (!tabId) return INVALID;
    tabs().stopFind(tabId);
    return { ok: true };
  });
  handle(BROWSER_IPC.contextAction, (_event, raw): BrowserResult => {
    const tabId = parseTabId(field(raw, 'tabId'));
    const menuId = field(raw, 'menuId');
    const action = parseContextAction(field(raw, 'action'));
    if (!tabId || typeof menuId !== 'string' || menuId.length > 16 || !action) return INVALID;
    tabs().contextAction(tabId, menuId, action);
    return { ok: true };
  });
  handle(BROWSER_IPC.respondPermission, (_event, raw): BrowserResult => {
    const requestId = field(raw, 'requestId');
    const allow = field(raw, 'allow');
    const remember = field(raw, 'remember');
    if (typeof requestId !== 'string' || requestId.length > 64 || typeof allow !== 'boolean') return INVALID;
    return tabs().sessions.permissions.respond(requestId, allow, remember === true) ? { ok: true } : { ok: false, error: 'Request expired.' };
  });
  handle(BROWSER_IPC.control, (_event, raw): BrowserResult => {
    const tabId = parseTabId(field(raw, 'tabId'));
    const action = parseControlAction(field(raw, 'action'));
    if (!tabId || !action) return INVALID;
    return tabs().control(tabId, action) ? { ok: true } : { ok: false, error: 'Unknown tab.' };
  });
  handle(BROWSER_IPC.showDownload, (_event, raw): BrowserResult => {
    if (typeof raw !== 'string' || raw.length > 64) return INVALID;
    return tabs().sessions.downloads.show(raw) ? { ok: true } : { ok: false, error: 'Download not found.' };
  });
  // The tab's own committed URL, never one the renderer names: only what the user is looking at leaves the app.
  handle(BROWSER_IPC.openInSystemBrowser, async (_event, raw): Promise<BrowserResult> => {
    const tabId = parseTabId(raw);
    if (!tabId) return INVALID;
    const state = tabs().getState(tabId);
    if (!state) return { ok: false, error: 'Unknown tab.' };
    const url = systemBrowserUrl(state.url);
    if (!url) return { ok: false, error: 'This page cannot be opened in your browser.' };
    try {
      await shell.openExternal(url);
      return { ok: true };
    } catch {
      return { ok: false, error: 'Could not open your browser.' };
    }
  });

  on(BROWSER_IPC.input, (_event, raw) => {
    const tabId = parseTabId(field(raw, 'tabId'));
    const input = parseBrowserInputEvent(field(raw, 'event'));
    if (tabId && input) tabs().dispatchUserInput(tabId, input);
  });
  on(BROWSER_IPC.setViewport, (event, raw) => {
    if (isBrowserBridgeEvent(event)) return;
    const tabId = parseTabId(field(raw, 'tabId'));
    const viewport = parseViewport(field(raw, 'viewport'));
    if (tabId && viewport) tabs().setViewport(tabId, viewport);
  });
  on(BROWSER_IPC.setVisible, (event, raw) => {
    if (isBrowserBridgeEvent(event)) return;
    const tabId = parseTabId(field(raw, 'tabId'));
    const visible = field(raw, 'visible');
    if (tabId && typeof visible === 'boolean') tabs().setVisible(tabId, visible);
  });
  on(BROWSER_IPC.setFocus, (_event, raw) => {
    const tabId = parseTabId(field(raw, 'tabId'));
    const focused = field(raw, 'focused');
    if (tabId && typeof focused === 'boolean') tabs().setUserFocus(tabId, focused);
  });
}
