/**
 * Parsers for renderer → main browser IPC payloads. Each returns null for anything malformed so
 * handlers never act on unchecked shapes.
 */
import type {
  BrowserAttachViewRequest,
  BrowserContextAction,
  BrowserControlAction,
  BrowserCreateTabRequest,
  BrowserFindRequest,
  BrowserHistoryAction,
  BrowserViewport,
} from '../../shared/browser/browser-ipc';
import {
  BROWSER_MODIFIERS,
  BROWSER_TEXT_INPUT_MAX,
  type BrowserInputEvent,
  type BrowserModifier,
  type BrowserMouseButton,
} from '../../shared/browser/browser-input';
import { isBrowserTabUuid } from '../../shared/browser/browser-tab-id';
import { BROWSER_URL_MAX_LENGTH } from '../../shared/browser/browser-url';

type Raw = Record<string, unknown>;

function record(raw: unknown): Raw | null {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Raw) : null;
}

function finite(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max ? value : null;
}

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

const BUTTONS: readonly BrowserMouseButton[] = ['left', 'middle', 'right'];

function modifiers(raw: unknown): BrowserModifier[] | null {
  if (!Array.isArray(raw) || raw.length > 4) return null;
  const out: BrowserModifier[] = [];
  for (const m of raw) {
    if (!BROWSER_MODIFIERS.includes(m as BrowserModifier)) return null;
    if (!out.includes(m as BrowserModifier)) out.push(m as BrowserModifier);
  }
  return out;
}

export function parseTabId(raw: unknown): string | null {
  return isBrowserTabUuid(raw) ? raw : null;
}

export function parseViewport(raw: unknown): BrowserViewport | null {
  const o = record(raw);
  if (!o) return null;
  const width = finite(o['width'], 1, 10_000);
  const height = finite(o['height'], 1, 10_000);
  const scaleFactor = finite(o['scaleFactor'], 0.25, 8);
  return width !== null && height !== null && scaleFactor !== null ? { width, height, scaleFactor } : null;
}

export function parseCreateTab(raw: unknown): BrowserCreateTabRequest | null {
  const o = record(raw);
  const tabId = parseTabId(o?.['tabId']);
  if (!o || !tabId) return null;
  const req: BrowserCreateTabRequest = { tabId };
  if (o['url'] !== undefined) {
    const url = str(o['url'], BROWSER_URL_MAX_LENGTH);
    if (url === null) return null;
    req.url = url;
  }
  if (o['title'] !== undefined) {
    const title = str(o['title'], 300);
    if (title === null) return null;
    req.title = title;
  }
  if (o['ephemeral'] === true) req.ephemeral = true;
  if (o['viewport'] !== undefined) {
    const viewport = parseViewport(o['viewport']);
    if (!viewport) return null;
    req.viewport = viewport;
  }
  return req;
}

export function parseAttachView(raw: unknown): BrowserAttachViewRequest | null {
  const o = record(raw);
  const tabId = parseTabId(o?.['tabId']);
  const viewport = parseViewport(o?.['viewport']);
  if (!o || !tabId || !viewport || typeof o['visible'] !== 'boolean') return null;
  if (o['supportsSharedTexture'] !== undefined && typeof o['supportsSharedTexture'] !== 'boolean') return null;
  return {
    tabId,
    viewport,
    visible: o['visible'],
    ...(o['supportsSharedTexture'] === true ? { supportsSharedTexture: true } : {}),
  };
}

const HISTORY: readonly BrowserHistoryAction[] = ['back', 'forward', 'reload', 'reload-hard', 'stop'];
const CONTROL: readonly BrowserControlAction[] = ['take-over', 'release-to-agent', 'stop-agent'];
const CONTEXT: readonly BrowserContextAction[] = [
  'back', 'forward', 'reload', 'cut', 'copy', 'paste', 'select-all', 'copy-link', 'open-link-in-new-tab', 'copy-image-address',
];

export function parseHistoryAction(raw: unknown): BrowserHistoryAction | null {
  return HISTORY.includes(raw as BrowserHistoryAction) ? (raw as BrowserHistoryAction) : null;
}

export function parseControlAction(raw: unknown): BrowserControlAction | null {
  return CONTROL.includes(raw as BrowserControlAction) ? (raw as BrowserControlAction) : null;
}

export function parseContextAction(raw: unknown): BrowserContextAction | null {
  return CONTEXT.includes(raw as BrowserContextAction) ? (raw as BrowserContextAction) : null;
}

export function parseFind(raw: unknown): BrowserFindRequest | null {
  const o = record(raw);
  const tabId = parseTabId(o?.['tabId']);
  const text = str(o?.['text'], 500);
  if (!o || !tabId || text === null || typeof o['forward'] !== 'boolean' || typeof o['findNext'] !== 'boolean') return null;
  return { tabId, text, forward: o['forward'], findNext: o['findNext'] };
}

export function parseBrowserInputEvent(raw: unknown): BrowserInputEvent | null {
  const o = record(raw);
  if (!o) return null;
  switch (o['kind']) {
    case 'mouse': {
      const type = o['type'];
      const x = finite(o['x'], -10_000, 10_000);
      const y = finite(o['y'], -10_000, 10_000);
      const mods = modifiers(o['modifiers']);
      const clickCount = finite(o['clickCount'], 0, 3);
      if (!['down', 'up', 'move', 'enter', 'leave'].includes(type as string) || x === null || y === null || !mods || clickCount === null) return null;
      if (!BUTTONS.includes(o['button'] as BrowserMouseButton) || !Array.isArray(o['buttons'])) return null;
      const buttons = (o['buttons'] as unknown[]).filter((b): b is BrowserMouseButton => BUTTONS.includes(b as BrowserMouseButton));
      if (buttons.length !== (o['buttons'] as unknown[]).length || buttons.length > 3) return null;
      return {
        kind: 'mouse', type: type as 'down' | 'up' | 'move' | 'enter' | 'leave', x, y,
        button: o['button'] as BrowserMouseButton, buttons, clickCount: Math.round(clickCount), modifiers: mods,
      };
    }
    case 'wheel': {
      const x = finite(o['x'], -10_000, 10_000);
      const y = finite(o['y'], -10_000, 10_000);
      const deltaX = finite(o['deltaX'], -100_000, 100_000);
      const deltaY = finite(o['deltaY'], -100_000, 100_000);
      const mods = modifiers(o['modifiers']);
      if (x === null || y === null || deltaX === null || deltaY === null || !mods) return null;
      return { kind: 'wheel', x, y, deltaX, deltaY, modifiers: mods };
    }
    case 'key': {
      const key = str(o['key'], 32);
      const code = str(o['code'], 32);
      const mods = modifiers(o['modifiers']);
      if ((o['type'] !== 'down' && o['type'] !== 'up') || !key || code === null || !mods || typeof o['repeat'] !== 'boolean') return null;
      return { kind: 'key', type: o['type'], key, code, modifiers: mods, repeat: o['repeat'] };
    }
    case 'text': {
      const text = str(o['text'], BROWSER_TEXT_INPUT_MAX);
      return text ? { kind: 'text', text } : null;
    }
    default:
      return null;
  }
}
