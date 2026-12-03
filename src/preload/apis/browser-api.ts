import type { PreloadIpc } from '../preload-ipc';
import {
  BROWSER_IPC,
  type BrowserAgentPointerEvent,
  type BrowserAttachViewRequest,
  type BrowserContextAction,
  type BrowserContextMenuEvent,
  type BrowserControlAction,
  type BrowserCreateTabRequest,
  type BrowserDownloadEvent,
  type BrowserFindRequest,
  type BrowserFindResult,
  type BrowserHistoryAction,
  type BrowserNotice,
  type BrowserPermissionRequest,
  type BrowserResult,
  type BrowserScreenshotCaptureEvent,
  type BrowserTabOpenedEvent,
  type BrowserTabState,
  type BrowserViewport,
} from '../../shared/browser/browser-ipc';
import type { BrowserInputEvent } from '../../shared/browser/browser-input';

function subscribe<T>(ipc: PreloadIpc, channel: string, callback: (payload: T) => void): () => void {
  const listener = (_event: unknown, payload: T) => callback(payload);
  ipc.on(channel, listener);
  return () => { ipc.removeListener(channel, listener); };
}

/** Integrated browser tabs (main window only). Frames arrive on a MessagePort or GPU VideoFrame relay. */
export const createBrowserApi = (ipc: PreloadIpc, supportsSharedTexture = false) => ({
  /** True when Electron's GPU `sharedTexture` receiver is active in this window's preload. */
  browserSupportsSharedTexture: supportsSharedTexture,
  createBrowserTab: (req: BrowserCreateTabRequest): Promise<BrowserResult<{ tab: BrowserTabState }>> =>
    ipc.invoke(BROWSER_IPC.createTab, req),
  closeBrowserTab: (tabId: string): Promise<BrowserResult> => ipc.invoke(BROWSER_IPC.closeTab, tabId),
  unloadBrowserTab: (tabId: string): Promise<BrowserResult> => ipc.invoke(BROWSER_IPC.unloadTab, tabId),
  listBrowserTabs: (): Promise<BrowserResult<{ tabs: BrowserTabState[] }>> => ipc.invoke(BROWSER_IPC.listTabs),
  navigateBrowserTab: (tabId: string, text: string): Promise<BrowserResult<{ url: string }>> =>
    ipc.invoke(BROWSER_IPC.navigate, { tabId, text }),
  browserTabHistory: (tabId: string, action: BrowserHistoryAction): Promise<BrowserResult> =>
    ipc.invoke(BROWSER_IPC.history, { tabId, action }),
  attachBrowserView: (req: BrowserAttachViewRequest): Promise<BrowserResult<{ epoch: number; tab: BrowserTabState }>> =>
    ipc.invoke(BROWSER_IPC.attachView, req),
  detachBrowserView: (tabId: string, epoch: number): Promise<BrowserResult> =>
    ipc.invoke(BROWSER_IPC.detachView, { tabId, epoch }),
  captureBrowserPreview: (tabId: string): Promise<BrowserResult<{ dataUrl: string | null }>> =>
    ipc.invoke(BROWSER_IPC.capturePreview, tabId),
  findInBrowserTab: (req: BrowserFindRequest): Promise<BrowserResult> => ipc.invoke(BROWSER_IPC.find, req),
  stopFindInBrowserTab: (tabId: string): Promise<BrowserResult> => ipc.invoke(BROWSER_IPC.stopFind, tabId),
  browserContextAction: (tabId: string, menuId: string, action: BrowserContextAction): Promise<BrowserResult> =>
    ipc.invoke(BROWSER_IPC.contextAction, { tabId, menuId, action }),
  respondBrowserPermission: (requestId: string, allow: boolean, remember: boolean): Promise<BrowserResult> =>
    ipc.invoke(BROWSER_IPC.respondPermission, { requestId, allow, remember }),
  browserTabControl: (tabId: string, action: BrowserControlAction): Promise<BrowserResult> =>
    ipc.invoke(BROWSER_IPC.control, { tabId, action }),
  showBrowserDownload: (downloadId: string): Promise<BrowserResult> => ipc.invoke(BROWSER_IPC.showDownload, downloadId),
  openBrowserTabInSystemBrowser: (tabId: string): Promise<BrowserResult> => ipc.invoke(BROWSER_IPC.openInSystemBrowser, tabId),
  sendBrowserInput: (tabId: string, event: BrowserInputEvent): void => ipc.send(BROWSER_IPC.input, { tabId, event }),
  setBrowserViewport: (tabId: string, viewport: BrowserViewport): void => ipc.send(BROWSER_IPC.setViewport, { tabId, viewport }),
  setBrowserVisible: (tabId: string, visible: boolean): void => ipc.send(BROWSER_IPC.setVisible, { tabId, visible }),
  setBrowserFocus: (tabId: string, focused: boolean): void => ipc.send(BROWSER_IPC.setFocus, { tabId, focused }),
  onBrowserTabState: (cb: (state: BrowserTabState) => void) => subscribe(ipc, BROWSER_IPC.tabState, cb),
  onBrowserTabOpened: (cb: (event: BrowserTabOpenedEvent) => void) => subscribe(ipc, BROWSER_IPC.tabOpened, cb),
  onBrowserTabClosed: (cb: (event: { tabId: string }) => void) => subscribe(ipc, BROWSER_IPC.tabClosed, cb),
  onBrowserCursor: (cb: (event: { tabId: string; cursor: string }) => void) => subscribe(ipc, BROWSER_IPC.cursor, cb),
  onBrowserAgentPointer: (cb: (event: BrowserAgentPointerEvent) => void) => subscribe(ipc, BROWSER_IPC.agentPointer, cb),
  onBrowserScreenshotCapture: (cb: (event: BrowserScreenshotCaptureEvent) => void) => subscribe(ipc, BROWSER_IPC.screenshotCapture, cb),
  onBrowserContextMenu: (cb: (event: BrowserContextMenuEvent) => void) => subscribe(ipc, BROWSER_IPC.contextMenu, cb),
  onBrowserPermissionRequest: (cb: (event: BrowserPermissionRequest) => void) => subscribe(ipc, BROWSER_IPC.permissionRequest, cb),
  onBrowserFindResult: (cb: (event: BrowserFindResult) => void) => subscribe(ipc, BROWSER_IPC.findResult, cb),
  onBrowserDownload: (cb: (event: BrowserDownloadEvent) => void) => subscribe(ipc, BROWSER_IPC.download, cb),
  onBrowserNotice: (cb: (event: BrowserNotice) => void) => subscribe(ipc, BROWSER_IPC.notice, cb),
});

export type BrowserApi = ReturnType<typeof createBrowserApi>;
