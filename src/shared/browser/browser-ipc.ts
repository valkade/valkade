/**
 * IPC surface of the integrated browser (main handlers, preload, renderer). Tab ids here are the
 * bare uuid (see `browser-tab-id.ts`); only the editor grid uses the `browser:` prefix.
 */
import type { BrowserInputEvent } from './browser-input';

export const BROWSER_IPC = {
  // renderer → main (invoke)
  createTab: 'browser:create-tab',
  closeTab: 'browser:close-tab',
  unloadTab: 'browser:unload-tab',
  listTabs: 'browser:list-tabs',
  navigate: 'browser:navigate',
  history: 'browser:history',
  attachView: 'browser:attach-view',
  detachView: 'browser:detach-view',
  capturePreview: 'browser:capture-preview',
  find: 'browser:find',
  stopFind: 'browser:stop-find',
  contextAction: 'browser:context-action',
  respondPermission: 'browser:respond-permission',
  control: 'browser:control',
  showDownload: 'browser:show-download',
  openInSystemBrowser: 'browser:open-in-system-browser',
  // renderer → main (send; high-frequency, no reply)
  input: 'browser:input',
  setViewport: 'browser:set-viewport',
  setVisible: 'browser:set-visible',
  setFocus: 'browser:set-focus',
  // main → renderer
  framePort: 'browser:frame-port',
  tabState: 'browser:tab-state',
  tabOpened: 'browser:tab-opened',
  tabClosed: 'browser:tab-closed',
  cursor: 'browser:cursor',
  agentPointer: 'browser:agent-pointer',
  screenshotCapture: 'browser:screenshot-capture',
  contextMenu: 'browser:context-menu',
  permissionRequest: 'browser:permission-request',
  findResult: 'browser:find-result',
  download: 'browser:download',
  notice: 'browser:notice',
} as const;

/** `window.postMessage` type the preload uses to hand a frame port to the page. */
export const BROWSER_FRAME_PORT_MESSAGE = 'valkade:browser-frame-port';
/** `window.postMessage` type the preload uses to transfer a GPU-backed `VideoFrame` to the page. */
export const BROWSER_SHARED_FRAME_MESSAGE = 'valkade:browser-shared-frame';

export type BrowserRenderMode = 'gpu' | 'cpu';

/** CSS-pixel viewport plus the device scale factor the page renders at. */
export interface BrowserViewport {
  width: number;
  height: number;
  scaleFactor: number;
}

export type BrowserActor = 'user' | 'agent';

/** Who drives a tab. `userHold`: the user took over and the agent may not act until released. */
export interface BrowserControlState {
  mode: BrowserActor;
  agentLabel?: string;
  userHold: boolean;
  since: number;
}

export interface BrowserTabState {
  tabId: string;
  url: string;
  title: string;
  /** The site's short name (manifest `short_name`, `application-name`, …) for tab labels; '' if none. */
  siteName: string;
  faviconDataUrl: string | null;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** In-memory profile that is cleared when the tab closes. */
  ephemeral: boolean;
  control: BrowserControlState;
  crashed: boolean;
  lastError: { code: number; description: string; url: string } | null;
  blocked: { url: string; reason: string; actor: BrowserActor; at: number } | null;
  audible: boolean;
  recording: boolean;
  /** True when the tab has no live Chromium host (lazy-restored or deloaded to save memory). */
  unloaded: boolean;
  /** Active offscreen rendering path when loaded (`gpu` shared texture vs `cpu` bitmap), else null. */
  renderMode: BrowserRenderMode | null;
  viewport: BrowserViewport;
  createdBy: 'user' | 'agent' | 'page';
  openerTabId?: string;
}

export type BrowserFailure = { ok: false; error: string };
export type BrowserResult<T extends object = object> = ({ ok: true } & T) | BrowserFailure;

export interface BrowserCreateTabRequest {
  tabId: string;
  url?: string;
  title?: string;
  ephemeral?: boolean;
  viewport?: BrowserViewport;
}

export interface BrowserNavigateRequest {
  tabId: string;
  /** Address-bar text: a URL or a search. */
  text: string;
}

export type BrowserHistoryAction = 'back' | 'forward' | 'reload' | 'reload-hard' | 'stop';

export interface BrowserAttachViewRequest {
  tabId: string;
  viewport: BrowserViewport;
  visible: boolean;
  /** Viewer preload installed the Electron `sharedTexture` receiver and can consume GPU VideoFrames. */
  supportsSharedTexture?: boolean;
}

export type BrowserControlAction = 'take-over' | 'release-to-agent' | 'stop-agent';

export interface BrowserFindRequest {
  tabId: string;
  text: string;
  forward: boolean;
  findNext: boolean;
}

export interface BrowserFindResult {
  tabId: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export type BrowserContextAction =
  | 'back' | 'forward' | 'reload'
  | 'cut' | 'copy' | 'paste' | 'select-all'
  | 'copy-link' | 'open-link-in-new-tab' | 'copy-image-address';

export interface BrowserContextMenuEvent {
  tabId: string;
  menuId: string;
  /** CSS px relative to the page viewport. */
  x: number;
  y: number;
  linkUrl: string;
  srcUrl: string;
  mediaType: string;
  selectionText: string;
  isEditable: boolean;
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean };
}

export type BrowserPermissionKind = 'media' | 'geolocation' | 'clipboard-read';

export interface BrowserPermissionRequest {
  requestId: string;
  tabId: string;
  origin: string;
  permission: BrowserPermissionKind;
  mediaTypes?: string[];
}

export interface BrowserDownloadEvent {
  downloadId: string;
  tabId: string;
  filename: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted';
  receivedBytes: number;
  totalBytes: number;
}

export interface BrowserNotice {
  tabId: string;
  level: 'info' | 'warning';
  message: string;
}

export interface BrowserAgentPointerEvent {
  tabId: string;
  /** Exact rounded page DIP (CSS px) coordinate sent to Chromium. */
  x: number;
  y: number;
  /** True while an agent mouse button is currently held down. */
  pressed: boolean;
  /** Monotonic per-tab counter incremented on each agent mouse-down. */
  clickSeq: number;
}

/** Viewport CSS-pixel rectangle for an element screenshot capture effect. */
export interface BrowserCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserScreenshotCaptureEvent {
  tabId: string;
  /** Captured element bounds in viewport CSS px; omitted for viewport/full-page captures. */
  rect?: BrowserCaptureRect;
  fullPage: boolean;
  /** Monotonic counter so back-to-back captures always replay the visual effect. */
  seq: number;
}

export interface BrowserTabOpenedEvent {
  tab: BrowserTabState;
  openerTabId?: string;
  /** Activate the new tab (user-initiated opens); agent/background opens stay inactive. */
  foreground: boolean;
}

export interface BrowserInputMessage {
  tabId: string;
  event: BrowserInputEvent;
}

/** Frame message on the per-view MessagePort (main → renderer). Pixels are BGRA, premultiplied. */
export interface BrowserFrameMessage {
  t: 'frame';
  seq: number;
  epoch: number;
  /** Full frame size in device pixels. */
  fw: number;
  fh: number;
  /** Device pixels per page CSS pixel (the tab's fixed device scale factor). */
  scale: number;
  /** Dirty region in device pixels; `data` holds exactly `w * h * 4` bytes. */
  x: number;
  y: number;
  w: number;
  h: number;
  data: Uint8Array;
}

/** Lifecycle control message on the per-view MessagePort (main → renderer). */
export interface BrowserFrameUnloadedMessage {
  t: 'unloaded';
  epoch: number;
}

/** Renderer → main on the frame port. */
export type BrowserFramePortReply = { t: 'ack'; seq: number } | { t: 'full' };

/** Preload → page `postMessage` data that accompanies a transferred frame port. */
export interface BrowserFramePortEnvelope {
  type: typeof BROWSER_FRAME_PORT_MESSAGE;
  tabId: string;
  epoch: number;
}

/** Metadata sent alongside an imported Electron shared texture (main → preload → page). */
export interface BrowserSharedFrameMeta {
  tabId: string;
  epoch: number;
  seq: number;
  /** Full frame size in device pixels. */
  fw: number;
  fh: number;
  /** Device pixels per page CSS pixel. */
  scale: number;
}

/** Preload → page `postMessage` payload transferring a GPU-backed `VideoFrame` zero-copy. */
export interface BrowserSharedFrameEnvelope<TFrame = unknown> extends BrowserSharedFrameMeta {
  type: typeof BROWSER_SHARED_FRAME_MESSAGE;
  frame: TFrame;
}
