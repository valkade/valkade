/**
 * Private loopback API the Python sidecar's `browser_*` tools call, on its own port and token
 * (no other loopback service's token can drive the logged-in browser).
 *
 * Every request: bearer auth → known route → `allowBrowserControl` re-read from config → body
 * cap → validation → the agent controller (which applies the navigation policy and leases).
 * Errors are fixed, code-keyed messages; page content and typed text are never echoed.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { BROWSER_URL_MAX_LENGTH } from '../../shared/browser/browser-url';
import { BROWSER_TEXT_INPUT_MAX, type BrowserMouseButton } from '../../shared/browser/browser-input';
import { isBrowserTabUuid } from '../../shared/browser/browser-tab-id';
import { loadConfigSync } from '../config/load-save';
import {
  authorizeBrokerRequest,
  BodyTooLargeError,
  createLoopbackBroker,
  readBodyText,
  replyJson,
} from '../web/loopback-broker';
import type { BrowserAgentController } from './agent/browser-agent-controller';
import { BrowserAgentError, isBrowserAgentError, type BrowserAgentErrorCode } from './browser-errors';
import {
  SCROLL_MAX_PX,
  SCROLL_MIN_PX,
  WAIT_MAX_MS,
  WAIT_MIN_MS,
  type AgentHistoryAction,
  type AgentScrollDirection,
} from './cdp/cdp-controller';
import {
  VIDEO_CAPTION_MODES,
  VIDEO_CONTROL_ACTIONS,
  VIDEO_INDEX_MAX,
  VIDEO_RATE_MAX,
  VIDEO_RATE_MIN,
  VIDEO_SEEK_MAX_SECONDS,
  VIDEO_STEP_FRAMES_MAX,
  VIDEO_STEP_FRAMES_MIN,
  VIDEO_VOLUME_MAX,
  VIDEO_VOLUME_MIN,
  type VideoCaptionMode,
  type VideoControlAction,
} from './cdp/video-hook';
import {
  blockedAgentKeyReason,
  electronKeyCode,
  normalizeAgentKey,
  normalizeAgentModifiers,
} from './input/input-translate';

export const BROWSER_BROKER_OPS = [
  'tabs',
  'snapshot',
  'screenshot',
  'wait',
  'video_state',
  'video_overlays',
  'navigate',
  'click',
  'hover',
  'type',
  'scroll',
  'key',
  'history',
  'video_control',
] as const;
export type BrowserBrokerOp = (typeof BROWSER_BROKER_OPS)[number];

const BODY_LIMITS: Record<BrowserBrokerOp, number> = {
  tabs: 2048,
  snapshot: 2048,
  screenshot: 2048,
  wait: 2048,
  video_state: 2048,
  video_overlays: 2048,
  navigate: 4096,
  click: 2048,
  hover: 2048,
  type: 16_384,
  scroll: 2048,
  key: 2048,
  history: 2048,
  video_control: 2048,
};
const RESPONSE_LIMITS: Record<BrowserBrokerOp, number> = {
  tabs: 16_384,
  snapshot: 262_144,
  screenshot: 4 * 1024 * 1024,
  wait: 16_384,
  video_state: 65_536,
  video_overlays: 65_536,
  navigate: 16_384,
  click: 16_384,
  hover: 16_384,
  type: 16_384,
  scroll: 16_384,
  key: 16_384,
  history: 16_384,
  video_control: 32_768,
};
const MOUSE_BUTTONS: ReadonlySet<BrowserMouseButton> = new Set(['left', 'right', 'middle']);
const SCROLL_DIRECTIONS: ReadonlySet<AgentScrollDirection> = new Set(['down', 'up', 'left', 'right']);
const HISTORY_ACTIONS: ReadonlySet<AgentHistoryAction> = new Set(['back', 'forward', 'reload']);
const VIDEO_ACTIONS: ReadonlySet<VideoControlAction> = new Set(VIDEO_CONTROL_ACTIONS);
const CAPTION_MODES: ReadonlySet<VideoCaptionMode> = new Set(VIDEO_CAPTION_MODES);
const MAX_IN_FLIGHT = 8;
const MAX_PER_SESSION = 3;
const SESSION_ID_RE = /^[A-Za-z0-9._:-]{1,160}$/;
const REF_RE = /^e\d{1,7}$/;

/** Broker error code → HTTP status and model-facing message (fixed text only). */
const ERRORS: Record<BrowserAgentErrorCode, { status: number; code: string; message?: string }> = {
  TAB_NOT_FOUND: { status: 404, code: 'no_tab' },
  NO_CONTROL: { status: 409, code: 'no_control' },
  USER_HAS_CONTROL: { status: 409, code: 'user_control' },
  USER_TOOK_OVER: { status: 409, code: 'user_control' },
  POLICY_BLOCKED: { status: 403, code: 'blocked_url' },
  STALE_REF: { status: 409, code: 'stale_ref' },
  REF_NOT_FOUND: { status: 404, code: 'ref_not_found' },
  NOT_INTERACTABLE: { status: 409, code: 'not_interactable' },
  SENSITIVE_FIELD: { status: 403, code: 'sensitive_field' },
  TIMEOUT: { status: 504, code: 'timeout' },
  NAVIGATION_FAILED: { status: 502, code: 'navigation_failed' },
  BUSY: { status: 429, code: 'busy' },
  UNAVAILABLE: { status: 503, code: 'unavailable' },
  CDP_ERROR: { status: 500, code: 'browser_error', message: 'The browser could not complete that action.' },
};

let controllerFactory: (() => BrowserAgentController) | null = null;
let inFlight = 0;
const perSession = new Map<string, number>();

/** Late-bound so this module (imported by `server.ts`) does not pull the browser into startup. */
export function setBrowserAgentControllerFactory(factory: () => BrowserAgentController): void {
  controllerFactory = factory;
}

const broker = createLoopbackBroker('/browser', handleBrowser, 'Browser unavailable.');

export function browserBrokerEnvironment(): Record<string, string> {
  return { BROWSER_URL: broker.endpoint, BROWSER_TOKEN: broker.token };
}

export function browserBrokerPort(): number {
  return broker.port;
}

export function startBrowserBroker(): Promise<void> {
  return broker.start();
}

class BadRequest extends Error {}

function fail(response: ServerResponse, status: number, code: string, message: string): void {
  replyJson(response, status, { error: { code, message } });
}

function optionalTabId(body: Record<string, unknown>): string | undefined {
  const raw = body['tab_id'];
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (!isBrowserTabUuid(raw)) throw new BadRequest('tab_id is not a browser tab id.');
  return raw;
}

function optionalRef(body: Record<string, unknown>): string | undefined {
  const ref = body['ref'];
  if (ref === undefined || ref === null || ref === '') return undefined;
  if (typeof ref !== 'string' || !REF_RE.test(ref)) throw new BadRequest('ref must look like e12.');
  return ref;
}

function requiredRef(body: Record<string, unknown>): string {
  const ref = optionalRef(body);
  if (!ref) throw new BadRequest('ref must look like e12.');
  return ref;
}

function optionalLabel(body: Record<string, unknown>): string | undefined {
  const label = body['expect_label'];
  if (label === undefined || label === null || label === '') return undefined;
  if (typeof label !== 'string' || label.length > 300) throw new BadRequest('expect_label is invalid.');
  return label;
}

function optionalButton(body: Record<string, unknown>): BrowserMouseButton | undefined {
  const raw = body['button'];
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || !MOUSE_BUTTONS.has(raw as BrowserMouseButton)) {
    throw new BadRequest('button must be left, right, or middle.');
  }
  return raw as BrowserMouseButton;
}

function optionalClickCount(body: Record<string, unknown>): 1 | 2 | undefined {
  const raw = body['click_count'];
  if (raw === undefined || raw === null) return undefined;
  if (raw !== 1 && raw !== 2) throw new BadRequest('click_count must be 1 or 2.');
  return raw;
}

function optionalShortString(body: Record<string, unknown>, field: string, maxLen = 500): string | undefined {
  const raw = body[field];
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string' || raw.length > maxLen) throw new BadRequest(`${field} must be a string of at most ${maxLen} characters.`);
  return raw;
}

function optionalVideoIndex(body: Record<string, unknown>): number | undefined {
  const raw = body['video_index'];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > VIDEO_INDEX_MAX) {
    throw new BadRequest(`video_index must be an integer between 0 and ${VIDEO_INDEX_MAX}.`);
  }
  return raw;
}

function optionalFiniteNumber(
  body: Record<string, unknown>,
  field: string,
  min: number,
  max: number,
): number | undefined {
  const raw = body[field];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < min || raw > max) {
    throw new BadRequest(`${field} must be a number between ${min} and ${max}.`);
  }
  return raw;
}

async function run(op: BrowserBrokerOp, sessionId: string, body: Record<string, unknown>, agent: BrowserAgentController): Promise<object> {
  const tabId = optionalTabId(body);
  const tab = tabId ? { tabId } : {};
  switch (op) {
    case 'tabs':
      return { tabs: agent.listTabs(sessionId) };
    case 'snapshot': {
      const rawMax = body['max_chars'];
      let maxChars: number | undefined;
      if (rawMax !== undefined && rawMax !== null) {
        if (typeof rawMax !== 'number' || !Number.isInteger(rawMax) || rawMax < 100 || rawMax > 30_000) {
          throw new BadRequest('max_chars must be an integer between 100 and 30000.');
        }
        maxChars = rawMax;
      }
      const snap = await agent.snapshot(sessionId, { ...tab, ...(maxChars !== undefined ? { maxChars } : {}) });
      return {
        tab_id: snap.tabId, url: snap.url, title: snap.title, text: snap.text, refs: snap.refs,
        ref_count: snap.refCount, truncated: snap.truncated, generation: snap.generation,
      };
    }
    case 'screenshot': {
      const rawFullPage = body['full_page'];
      if (rawFullPage !== undefined && typeof rawFullPage !== 'boolean') {
        throw new BadRequest('full_page must be a boolean.');
      }
      const ref = optionalRef(body);
      if (rawFullPage === true && ref) {
        throw new BadRequest('full_page cannot be combined with ref.');
      }
      const label = ref ? optionalLabel(body) : undefined;
      const shot = await agent.screenshot(sessionId, {
        ...tab,
        ...(rawFullPage === true ? { fullPage: true } : {}),
        ...(ref ? { ref } : {}),
        ...(label ? { expectLabel: label } : {}),
      });
      return {
        tab_id: shot.tabId,
        url: shot.url,
        title: shot.title,
        width: shot.width,
        height: shot.height,
        full_page: shot.fullPage,
        ...(shot.ref ? { ref: shot.ref } : {}),
        ...(shot.label ? { label: shot.label } : {}),
        image_url: shot.imageUrl,
        mime_type: shot.mimeType,
        data_base64: shot.dataBase64,
      };
    }
    case 'wait': {
      const text = optionalShortString(body, 'text');
      const urlContains = optionalShortString(body, 'url_contains');
      const rawTimeout = body['timeout_ms'];
      let timeoutMs: number | undefined;
      if (rawTimeout !== undefined && rawTimeout !== null) {
        if (typeof rawTimeout !== 'number' || !Number.isInteger(rawTimeout) || rawTimeout < WAIT_MIN_MS || rawTimeout > WAIT_MAX_MS) {
          throw new BadRequest(`timeout_ms must be an integer between ${WAIT_MIN_MS} and ${WAIT_MAX_MS}.`);
        }
        timeoutMs = rawTimeout;
      }
      const res = await agent.waitFor(sessionId, {
        ...tab,
        ...(text !== undefined ? { text } : {}),
        ...(urlContains !== undefined ? { urlContains } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });
      return { tab_id: res.tabId, url: res.url, title: res.title, matched: res.matched };
    }
    case 'navigate': {
      const url = body['url'];
      if (typeof url !== 'string' || !url || url.length > BROWSER_URL_MAX_LENGTH) throw new BadRequest('url is required.');
      const page = await agent.navigate(sessionId, { ...tab, url });
      return { tab_id: page.tabId, url: page.url, title: page.title, http_status: page.httpStatus ?? null };
    }
    case 'click': {
      const label = optionalLabel(body);
      const button = optionalButton(body);
      const clickCount = optionalClickCount(body);
      const page = await agent.click(sessionId, {
        ...tab,
        ref: requiredRef(body),
        ...(label ? { expectLabel: label } : {}),
        ...(button ? { button } : {}),
        ...(clickCount ? { clickCount } : {}),
      });
      return { tab_id: page.tabId, url: page.url, title: page.title, navigated: page.navigated === true };
    }
    case 'hover': {
      const label = optionalLabel(body);
      const page = await agent.hover(sessionId, { ...tab, ref: requiredRef(body), ...(label ? { expectLabel: label } : {}) });
      return { tab_id: page.tabId, url: page.url, title: page.title };
    }
    case 'type': {
      const text = body['text'];
      if (typeof text !== 'string' || text.length > BROWSER_TEXT_INPUT_MAX) throw new BadRequest('text is required (at most 4000 characters).');
      if (body['submit'] !== undefined && typeof body['submit'] !== 'boolean') throw new BadRequest('submit must be a boolean.');
      const label = optionalLabel(body);
      const page = await agent.type(sessionId, {
        ...tab, ref: requiredRef(body), text, submit: body['submit'] === true, ...(label ? { expectLabel: label } : {}),
      });
      return { tab_id: page.tabId, url: page.url, title: page.title, navigated: page.navigated === true };
    }
    case 'scroll': {
      const rawDir = body['direction'];
      let direction: AgentScrollDirection = 'down';
      if (rawDir !== undefined && rawDir !== null && rawDir !== '') {
        if (typeof rawDir !== 'string' || !SCROLL_DIRECTIONS.has(rawDir as AgentScrollDirection)) {
          throw new BadRequest('direction must be down, up, left, or right.');
        }
        direction = rawDir as AgentScrollDirection;
      }
      const rawAmount = body['amount'];
      let amount = 500;
      if (rawAmount !== undefined && rawAmount !== null) {
        if (typeof rawAmount !== 'number' || !Number.isInteger(rawAmount) || rawAmount < SCROLL_MIN_PX || rawAmount > SCROLL_MAX_PX) {
          throw new BadRequest(`amount must be an integer between ${SCROLL_MIN_PX} and ${SCROLL_MAX_PX}.`);
        }
        amount = rawAmount;
      }
      const ref = optionalRef(body);
      const label = ref ? optionalLabel(body) : undefined;
      const page = await agent.scroll(sessionId, {
        ...tab,
        direction,
        amount,
        ...(ref ? { ref } : {}),
        ...(label ? { expectLabel: label } : {}),
      });
      return { tab_id: page.tabId, url: page.url, title: page.title };
    }
    case 'key': {
      const rawKey = body['key'];
      if (typeof rawKey !== 'string') throw new BadRequest('key is required.');
      const key = normalizeAgentKey(rawKey);
      if (!key || !electronKeyCode(key, '')) throw new BadRequest('key is not a supported key name.');
      const rawMods = body['modifiers'];
      let modifiers = undefined;
      if (rawMods !== undefined && rawMods !== null) {
        if (!Array.isArray(rawMods) || rawMods.length > 4) throw new BadRequest('modifiers must be an array of at most 4 modifier names.');
        const normalized = normalizeAgentModifiers(rawMods);
        if (!normalized) throw new BadRequest('modifiers must contain only shift, control, alt, or meta.');
        modifiers = normalized;
      }
      const blocked = blockedAgentKeyReason(key, modifiers ?? []);
      if (blocked) throw new BrowserAgentError('POLICY_BLOCKED', blocked);
      const page = await agent.pressKey(sessionId, { ...tab, key, ...(modifiers ? { modifiers } : {}) });
      return { tab_id: page.tabId, url: page.url, title: page.title, navigated: page.navigated === true };
    }
    case 'video_state': {
      const ref = optionalRef(body);
      const videoIndex = optionalVideoIndex(body);
      if (ref && videoIndex !== undefined) {
        throw new BadRequest('Specify either ref or video_index, not both.');
      }
      const rawIncludeCues = body['include_cues'];
      if (rawIncludeCues !== undefined && typeof rawIncludeCues !== 'boolean') {
        throw new BadRequest('include_cues must be a boolean.');
      }
      const rawIncludeControls = body['include_controls'];
      if (rawIncludeControls !== undefined && typeof rawIncludeControls !== 'boolean') {
        throw new BadRequest('include_controls must be a boolean.');
      }
      const label = ref ? optionalLabel(body) : undefined;
      const state = await agent.videoState(sessionId, {
        ...tab,
        ...(ref ? { ref } : {}),
        ...(label ? { expectLabel: label } : {}),
        ...(videoIndex !== undefined ? { videoIndex } : {}),
        ...(rawIncludeCues !== undefined ? { includeCues: rawIncludeCues } : {}),
        ...(rawIncludeControls !== undefined ? { includeControls: rawIncludeControls } : {}),
      });
      return {
        tab_id: state.tabId,
        url: state.url,
        title: state.title,
        videos: state.videos,
        refs: state.refs,
        generation: state.generation,
      };
    }
    case 'video_overlays': {
      const ref = optionalRef(body);
      const videoIndex = optionalVideoIndex(body);
      if (ref && videoIndex !== undefined) {
        throw new BadRequest('Specify either ref or video_index, not both.');
      }
      const label = ref ? optionalLabel(body) : undefined;
      const result = await agent.videoOverlays(sessionId, {
        ...tab,
        ...(ref ? { ref } : {}),
        ...(label ? { expectLabel: label } : {}),
        ...(videoIndex !== undefined ? { videoIndex } : {}),
      });
      return {
        tab_id: result.tabId,
        url: result.url,
        title: result.title,
        ad_detected: result.adDetected,
        ...(result.adPod ? { ad_pod: result.adPod } : {}),
        ...(result.adRemainingSeconds !== undefined ? { ad_remaining_seconds: result.adRemainingSeconds } : {}),
        videos: result.videos,
        detached_overlays: result.detachedOverlays,
        refs: result.refs,
        generation: result.generation,
      };
    }
    case 'history': {
      const rawAction = body['action'];
      if (typeof rawAction !== 'string' || !HISTORY_ACTIONS.has(rawAction as AgentHistoryAction)) {
        throw new BadRequest('action must be back, forward, or reload.');
      }
      const page = await agent.history(sessionId, { ...tab, action: rawAction as AgentHistoryAction });
      return {
        tab_id: page.tabId,
        url: page.url,
        title: page.title,
        http_status: page.httpStatus ?? null,
        navigated: page.navigated === true,
      };
    }
    case 'video_control': {
      const rawAction = body['action'];
      if (typeof rawAction !== 'string' || !VIDEO_ACTIONS.has(rawAction as VideoControlAction)) {
        throw new BadRequest(`action must be one of: ${VIDEO_CONTROL_ACTIONS.join(', ')}.`);
      }
      const action = rawAction as VideoControlAction;
      const ref = optionalRef(body);
      const videoIndex = optionalVideoIndex(body);
      if (ref && videoIndex !== undefined) {
        throw new BadRequest('Specify either ref or video_index, not both.');
      }
      const label = ref ? optionalLabel(body) : undefined;
      const timeSeconds = optionalFiniteNumber(body, 'time_seconds', 0, VIDEO_SEEK_MAX_SECONDS);
      const deltaSeconds = optionalFiniteNumber(body, 'delta_seconds', -VIDEO_SEEK_MAX_SECONDS, VIDEO_SEEK_MAX_SECONDS);
      const rate = optionalFiniteNumber(body, 'rate', VIDEO_RATE_MIN, VIDEO_RATE_MAX);
      const volume = optionalFiniteNumber(body, 'volume', VIDEO_VOLUME_MIN, VIDEO_VOLUME_MAX);

      let frames: number | undefined;
      const rawFrames = body['frames'];
      if (rawFrames !== undefined && rawFrames !== null) {
        if (
          typeof rawFrames !== 'number' ||
          !Number.isInteger(rawFrames) ||
          rawFrames === 0 ||
          rawFrames < VIDEO_STEP_FRAMES_MIN ||
          rawFrames > VIDEO_STEP_FRAMES_MAX
        ) {
          throw new BadRequest(
            `frames must be a non-zero integer between ${VIDEO_STEP_FRAMES_MIN} and ${VIDEO_STEP_FRAMES_MAX}.`,
          );
        }
        frames = rawFrames;
      }

      let captionsMode: VideoCaptionMode | undefined;
      const rawMode = body['captions_mode'];
      if (rawMode !== undefined && rawMode !== null && rawMode !== '') {
        if (typeof rawMode !== 'string' || !CAPTION_MODES.has(rawMode as VideoCaptionMode)) {
          throw new BadRequest('captions_mode must be showing, hidden, or disabled.');
        }
        captionsMode = rawMode as VideoCaptionMode;
      }

      let captionsTrack: string | number | undefined;
      const rawTrack = body['captions_track'];
      if (rawTrack !== undefined && rawTrack !== null && rawTrack !== '') {
        if (typeof rawTrack === 'number') {
          if (!Number.isInteger(rawTrack) || rawTrack < 0 || rawTrack > VIDEO_INDEX_MAX) {
            throw new BadRequest(`captions_track index must be an integer between 0 and ${VIDEO_INDEX_MAX}.`);
          }
          captionsTrack = rawTrack;
        } else if (typeof rawTrack === 'string' && rawTrack.length <= 80) {
          captionsTrack = rawTrack;
        } else {
          throw new BadRequest('captions_track must be a track index (0-31) or short language/label string.');
        }
      }

      if (action === 'seek') {
        if (timeSeconds === undefined && deltaSeconds === undefined) {
          throw new BadRequest('seek requires time_seconds or delta_seconds.');
        }
        if (timeSeconds !== undefined && deltaSeconds !== undefined) {
          throw new BadRequest('seek accepts either time_seconds or delta_seconds, not both.');
        }
      } else if (action === 'set_rate' && rate === undefined) {
        throw new BadRequest(`set_rate requires rate between ${VIDEO_RATE_MIN} and ${VIDEO_RATE_MAX}.`);
      } else if (action === 'set_volume' && volume === undefined) {
        throw new BadRequest(`set_volume requires volume between ${VIDEO_VOLUME_MIN} and ${VIDEO_VOLUME_MAX}.`);
      } else if (action === 'captions' && captionsMode === undefined) {
        throw new BadRequest('captions requires captions_mode (showing, hidden, or disabled).');
      }

      const res = await agent.videoControl(sessionId, {
        ...tab,
        action,
        ...(ref ? { ref } : {}),
        ...(label ? { expectLabel: label } : {}),
        ...(videoIndex !== undefined ? { videoIndex } : {}),
        ...(timeSeconds !== undefined ? { timeSeconds } : {}),
        ...(deltaSeconds !== undefined ? { deltaSeconds } : {}),
        ...(frames !== undefined ? { frames } : {}),
        ...(rate !== undefined ? { rate } : {}),
        ...(volume !== undefined ? { volume } : {}),
        ...(captionsMode !== undefined ? { captionsMode } : {}),
        ...(captionsTrack !== undefined ? { captionsTrack } : {}),
      });
      return {
        tab_id: res.tabId,
        url: res.url,
        title: res.title,
        action: res.action,
        video: res.video,
        refs: res.refs,
        generation: res.generation,
        ...(res.note ? { note: res.note } : {}),
      };
    }
  }
}

async function handleBrowser(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (!authorizeBrokerRequest(request, broker.token, broker.endpoint)) {
    return fail(response, 403, 'forbidden', 'Forbidden.');
  }
  const match = /^\/browser\/([a-z_]+)$/.exec(request.url ?? '');
  const op = match?.[1] as BrowserBrokerOp | undefined;
  if (request.method !== 'POST' || !op || !BROWSER_BROKER_OPS.includes(op)) {
    return fail(response, 404, 'not_found', 'Not found.');
  }
  let enabled = false;
  try {
    enabled = loadConfigSync().workspaceTools.allowBrowserControl === true;
  } catch {
    enabled = false;
  }
  if (!enabled || !controllerFactory) {
    return fail(response, 429, 'browser_disabled', 'Browser control is disabled in Settings → Tools.');
  }
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(await readBodyText(request, BODY_LIMITS[op]));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new BadRequest('Body must be a JSON object.');
    body = parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof BodyTooLargeError) return fail(response, 413, 'too_large', 'Request is too large.');
    return fail(response, 400, 'bad_request', error instanceof BadRequest ? error.message : 'Body must be JSON.');
  }
  const sessionId = body['session_id'];
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    return fail(response, 400, 'bad_request', 'session_id is required.');
  }
  const sessionLoad = perSession.get(sessionId) ?? 0;
  if (inFlight >= MAX_IN_FLIGHT || sessionLoad >= MAX_PER_SESSION) {
    return fail(response, 429, 'busy', 'The browser is busy; try again shortly.');
  }
  inFlight++;
  perSession.set(sessionId, sessionLoad + 1);
  try {
    const result = await run(op, sessionId, body, controllerFactory());
    const text = JSON.stringify(result);
    if (Buffer.byteLength(text) > RESPONSE_LIMITS[op]) return fail(response, 500, 'too_large', 'The result was too large.');
    response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    response.end(text);
  } catch (error) {
    if (error instanceof BadRequest) return fail(response, 400, 'bad_request', error.message);
    if (isBrowserAgentError(error)) {
      const mapped = ERRORS[error.code];
      return fail(response, mapped.status, mapped.code, mapped.message ?? error.message);
    }
    return fail(response, 500, 'browser_error', 'The browser could not complete that action.');
  } finally {
    inFlight--;
    const left = (perSession.get(sessionId) ?? 1) - 1;
    if (left > 0) perSession.set(sessionId, left);
    else perSession.delete(sessionId);
  }
}
