import type { IpcRenderer, SharedTexture } from 'electron';
import {
  BROWSER_FRAME_PORT_MESSAGE,
  BROWSER_IPC,
  BROWSER_SHARED_FRAME_MESSAGE,
  type BrowserFramePortEnvelope,
  type BrowserSharedFrameEnvelope,
  type BrowserSharedFrameMeta,
} from '../../shared/browser/browser-ipc';

// The preload compiles without DOM lib types; this is the one page global it touches.
declare const window: {
  location: { origin: string };
  postMessage(message: unknown, targetOrigin: string, transfer?: unknown[]): void;
};

interface ClosableVideoFrame {
  close(): void;
}

function targetOrigin(): string {
  // file:// pages have an opaque "null" origin, which postMessage cannot target by name.
  return window.location.origin === 'null' ? '*' : window.location.origin;
}

function isSharedFrameMeta(raw: unknown): raw is BrowserSharedFrameMeta {
  const m = raw as Partial<BrowserSharedFrameMeta> | null;
  return (
    !!m &&
    typeof m.tabId === 'string' &&
    typeof m.epoch === 'number' &&
    typeof m.seq === 'number' &&
    typeof m.fw === 'number' &&
    typeof m.fh === 'number' &&
    typeof m.scale === 'number' &&
    m.scale > 0
  );
}

/**
 * contextBridge cannot pass a MessagePort or GPU VideoFrame, so the preload hands both to the
 * page via `window.postMessage` transfer lists (the documented Electron pattern). The page only
 * accepts envelopes whose `source` is its own window.
 *
 * Returns true when Electron's GPU `sharedTexture` receiver was installed successfully.
 *
 * Note: in Electron 45, `sharedTexture.sendSharedTexture` permanently breaks main→renderer
 * `webContents.send` → `ipcRenderer.on` delivery on non-sandboxed (`sandbox: false`) windows.
 * Only install the shared-texture receiver when this renderer is sandboxed (`process.sandboxed`).
 */
export function installBrowserFramePortRelay(
  ipcRenderer: IpcRenderer,
  sharedTex?: SharedTexture,
  sandboxed = typeof process !== 'undefined' && (process as { sandboxed?: boolean }).sandboxed === true,
): boolean {
  ipcRenderer.on(BROWSER_IPC.framePort, (event, meta: { tabId?: unknown; epoch?: unknown }) => {
    if (typeof meta?.tabId !== 'string' || typeof meta?.epoch !== 'number' || !event.ports.length) return;
    const envelope: BrowserFramePortEnvelope = { type: BROWSER_FRAME_PORT_MESSAGE, tabId: meta.tabId, epoch: meta.epoch };
    window.postMessage(envelope, targetOrigin(), event.ports);
  });

  if (!sandboxed || !sharedTex || typeof sharedTex.setSharedTextureReceiver !== 'function') {
    return false;
  }
  try {
    sharedTex.setSharedTextureReceiver(async ({ importedSharedTexture }, meta: unknown) => {
      try {
        if (!isSharedFrameMeta(meta)) return;
        const frame = importedSharedTexture.getVideoFrame() as unknown as ClosableVideoFrame;
        const envelope: BrowserSharedFrameEnvelope<ClosableVideoFrame> = {
          type: BROWSER_SHARED_FRAME_MESSAGE,
          tabId: meta.tabId,
          epoch: meta.epoch,
          seq: meta.seq,
          fw: meta.fw,
          fh: meta.fh,
          scale: meta.scale,
          frame,
        };
        try {
          window.postMessage(envelope, targetOrigin(), [frame]);
        } catch {
          frame.close();
        }
      } finally {
        importedSharedTexture.release();
      }
    });
    return true;
  } catch {
    return false;
  }
}
