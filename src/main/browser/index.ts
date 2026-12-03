/**
 * Production wiring of the integrated browser: one tab manager pushing to the main window, plus
 * the agent controller the loopback broker calls.
 */
import * as path from 'node:path';
import { app, clipboard, nativeImage, screen } from 'electron';
import type { ScreenMetrics } from './cdp/cdp-session';
import { normalizeBrowserSettings, type BrowserSettings } from '../../shared/browser/browser-settings';
import { loadConfigSync } from '../config/load-save';
import { broadcastToAppWindows } from '../ipc/handlers/theme-broadcast';
import { mainState } from '../state';
import { saveCaptureAsset } from '../web/screenshot-assets';
import { BrowserAgentController } from './agent/browser-agent-controller';
import { BrowserAgentError } from './browser-errors';
import { disableGpuSharedTextureForSession } from './browser-host-window';
import { BrowserTabManager } from './browser-tab-manager';
import { JsonlRecorderFactory } from './recording/jsonl-recorder';
import { setBrowserAgentControllerFactory } from './browser-broker';
import { applyAppUserAgentFallback } from './user-agent';
import { createBrowserPopupWindow } from './browser-popup-window';
import { reserveLoopbackPort } from './navigation-policy';
import { DEV_SERVER_URL } from '../constants';

export { isBrowserHostWindow } from './browser-host-window';

const SETTINGS_TTL_MS = 2000;
let settingsCache: { at: number; value: BrowserSettings } | null = null;

/** Browser settings, re-read from config at most every couple of seconds (hot paths call this). */
export function browserSettings(): BrowserSettings {
  const now = Date.now();
  if (!settingsCache || now - settingsCache.at > SETTINGS_TTL_MS) {
    let value: BrowserSettings;
    try {
      value = normalizeBrowserSettings(loadConfigSync().browser);
    } catch {
      value = settingsCache?.value ?? normalizeBrowserSettings(undefined);
    }
    settingsCache = { at: now, value };
  }
  return settingsCache.value;
}

let manager: BrowserTabManager | null = null;
let agent: BrowserAgentController | null = null;
let gpuWatchInstalled = false;
let gpuCrashCount = 0;

function installGpuCrashWatch(): void {
  if (gpuWatchInstalled) return;
  gpuWatchInstalled = true;
  app.on('child-process-gone', (_event, details) => {
    if (details.type !== 'GPU') return;
    if (++gpuCrashCount >= 2) {
      disableGpuSharedTextureForSession();
    }
  });
}

function liveMainWindow() {
  const win = mainState.mainWindow;
  return win && !win.isDestroyed() ? win : null;
}

/** The display ValkAde is on, and its window's position: what a browser window there would report. */
function tabScreenMetrics(): ScreenMetrics | null {
  try {
    const win = liveMainWindow();
    const bounds = win?.getBounds();
    const display = bounds ? screen.getDisplayMatching(bounds) : screen.getPrimaryDisplay();
    return {
      screenWidth: display.size.width,
      screenHeight: display.size.height,
      positionX: bounds?.x ?? display.workArea.x,
      positionY: bounds?.y ?? display.workArea.y,
    };
  } catch {
    return null;
  }
}

export function getBrowserTabManager(): BrowserTabManager {
  if (!manager) {
    installGpuCrashWatch();
    manager = new BrowserTabManager({
      settings: browserSettings,
      push: (channel, payload) => {
        try {
          liveMainWindow()?.webContents.send(channel, payload);
        } catch {
          // window torn down between check and send
        }
      },
      canCreateTabs: () => liveMainWindow() !== null,
      recorders: new JsonlRecorderFactory(
        () => path.join(app.getPath('userData'), 'browser-recordings'),
        () => browserSettings().recording,
      ),
      platform: process.platform,
      clipboardWrite: (text) => clipboard.writeText(text),
      applyAppUserAgent: applyAppUserAgentFallback,
      screenMetrics: tabScreenMetrics,
      createPopupWindow: (options, hooks) => createBrowserPopupWindow(options, liveMainWindow(), hooks),
    });
  }
  return manager;
}

const VISION_MAX_EDGE_PX = 1568;
const VISION_JPEG_QUALITY = 82;

function encodeBrowserScreenshotForVision(png: Buffer): { mimeType: 'image/jpeg' | 'image/png'; dataBase64: string } {
  const image = nativeImage.createFromBuffer(png);
  if (image.isEmpty()) {
    throw new BrowserAgentError('CDP_ERROR', 'Browser screenshot could not be decoded.');
  }
  const size = image.getSize();
  const longest = Math.max(size.width, size.height);
  const resized =
    longest > VISION_MAX_EDGE_PX
      ? size.width >= size.height
        ? image.resize({ width: VISION_MAX_EDGE_PX, quality: 'good' })
        : image.resize({ height: VISION_MAX_EDGE_PX, quality: 'good' })
      : image;
  const jpeg = resized.toJPEG(VISION_JPEG_QUALITY);
  if (jpeg.length > 0 && jpeg.length < png.length) {
    return { mimeType: 'image/jpeg', dataBase64: jpeg.toString('base64') };
  }
  const outPng = resized === image ? png : resized.toPNG();
  return { mimeType: 'image/png', dataBase64: outPng.toString('base64') };
}

export function getBrowserAgentController(): BrowserAgentController {
  if (!agent) {
    agent = new BrowserAgentController(getBrowserTabManager(), () => browserSettings().agentViewport, {
      saveAsset: async (png) => {
        const url = await saveCaptureAsset(png);
        broadcastToAppWindows('screenshot-assets-changed', undefined);
        return url;
      },
      encodeForVision: encodeBrowserScreenshotForVision,
    });
  }
  return agent;
}

/** A chat conversation (the agent's session id) was deleted: drop its leases and per-session state. */
export function endBrowserAgentSession(sessionId: string): void {
  agent?.endSession(sessionId);
}

setBrowserAgentControllerFactory(getBrowserAgentController);
if (DEV_SERVER_URL) {
  // The dev renderer is the app itself; the agent has no business loading it.
  reserveLoopbackPort(Number(new URL(DEV_SERVER_URL).port) || 80);
}

/** Close every tab and host window (main window closed or reloaded, app quitting). */
export function disposeBrowserTabs(): void {
  manager?.destroyAll();
}
