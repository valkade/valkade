/**
 * Production wiring of the integrated browser: one tab manager pushing to the main window, plus
 * the agent controller the loopback broker calls.
 */
import * as path from 'node:path';
import { app, clipboard } from 'electron';
import { normalizeBrowserSettings, type BrowserSettings } from '../../shared/browser/browser-settings';
import { loadConfigSync } from '../config/load-save';
import { mainState } from '../state';
import { BrowserAgentController } from './agent/browser-agent-controller';
import { disableGpuSharedTextureForSession } from './browser-host-window';
import { BrowserTabManager } from './browser-tab-manager';
import { JsonlRecorderFactory } from './recording/jsonl-recorder';
import { setBrowserAgentControllerFactory } from './browser-broker';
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
    });
  }
  return manager;
}

export function getBrowserAgentController(): BrowserAgentController {
  if (!agent) agent = new BrowserAgentController(getBrowserTabManager(), () => browserSettings().agentViewport);
  return agent;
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
