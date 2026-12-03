import { BROWSER_BLANK_URL, DEFAULT_SEARCH_URL_TEMPLATE, normalizeBrowserUrl } from './browser-url';

/** Session recording for browser tabs (a visual timeline; off by default). */
export interface BrowserRecordingSettings {
  enabled: boolean;
  /** Store typed characters instead of `•`. Off by default so passwords never reach disk. */
  includeTypedText: boolean;
  /** Minimum gap between recorded JPEG frames. */
  frameIntervalMs: number;
}

/** `AppConfig.browser`: the integrated browser itself (agent access lives in `workspaceTools`). */
export interface BrowserSettings {
  /** Page a new tab opens. */
  homepage: string;
  /** Address-bar search URL; `{query}` is replaced with the encoded text. */
  searchUrlTemplate: string;
  /** Upper bound for offscreen paints per second (1–60). */
  frameRate: number;
  /** Highest device scale factor a tab renders at (1–3); higher costs more CPU per frame. */
  maxDeviceScaleFactor: number;
  /** User-Agent override; empty uses Electron's own UA without the app token (see `main/browser/user-agent.ts`). */
  userAgent: string;
  /** Viewport of tabs the agent opens while no view shows them. */
  agentViewport: { width: number; height: number };
  /** Use GPU shared textures for zero-copy hardware-accelerated rendering when available. */
  hardwareAcceleration: boolean;
  /** Unload hidden background tabs after this many idle minutes (0 disables timer-based unloading). */
  idleUnloadMinutes: number;
  /** Maximum live Chromium tab hosts kept in memory at once (1–20); excess background tabs unload LRU. */
  maxActiveTabs: number;
  recording: BrowserRecordingSettings;
}

export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = {
  homepage: BROWSER_BLANK_URL,
  searchUrlTemplate: DEFAULT_SEARCH_URL_TEMPLATE,
  frameRate: 60,
  maxDeviceScaleFactor: 2,
  userAgent: '',
  agentViewport: { width: 1280, height: 800 },
  hardwareAcceleration: true,
  idleUnloadMinutes: 5,
  maxActiveTabs: 4,
  recording: { enabled: false, includeTypedText: false, frameIntervalMs: 1000 },
};

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.round(value))) : fallback;
}

function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** Coerce unknown JSON into complete browser settings. */
export function normalizeBrowserSettings(raw: unknown): BrowserSettings {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_BROWSER_SETTINGS;
  const template = typeof o['searchUrlTemplate'] === 'string' ? o['searchUrlTemplate'].trim() : '';
  const searchUrlTemplate = template.includes('{query}') && normalizeBrowserUrl(template.replace('{query}', 'q'))
    ? template
    : d.searchUrlTemplate;
  const userAgent = typeof o['userAgent'] === 'string' && /^[\x20-\x7e]{0,512}$/.test(o['userAgent'].trim())
    ? o['userAgent'].trim()
    : d.userAgent;
  const viewport = o['agentViewport'] && typeof o['agentViewport'] === 'object' ? (o['agentViewport'] as Record<string, unknown>) : {};
  const recording = o['recording'] && typeof o['recording'] === 'object' ? (o['recording'] as Record<string, unknown>) : {};
  return {
    homepage: normalizeBrowserUrl(o['homepage']) ?? d.homepage,
    searchUrlTemplate,
    frameRate: clampInt(o['frameRate'], 1, 60, d.frameRate),
    maxDeviceScaleFactor: clampNumber(o['maxDeviceScaleFactor'], 1, 3, d.maxDeviceScaleFactor),
    userAgent,
    agentViewport: {
      width: clampInt(viewport['width'], 320, 2560, d.agentViewport.width),
      height: clampInt(viewport['height'], 240, 1600, d.agentViewport.height),
    },
    hardwareAcceleration: typeof o['hardwareAcceleration'] === 'boolean' ? o['hardwareAcceleration'] : d.hardwareAcceleration,
    idleUnloadMinutes: clampInt(o['idleUnloadMinutes'], 0, 1440, d.idleUnloadMinutes),
    maxActiveTabs: clampInt(o['maxActiveTabs'], 1, 20, d.maxActiveTabs),
    recording: {
      enabled: recording['enabled'] === true,
      includeTypedText: recording['includeTypedText'] === true,
      frameIntervalMs: clampInt(recording['frameIntervalMs'], 200, 10_000, d.recording.frameIntervalMs),
    },
  };
}
