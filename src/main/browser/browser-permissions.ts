/**
 * Permission decisions for browser sessions. Nothing reaches the OS prompt: risky capabilities
 * are always denied, a few are asked through the renderer's permission bar, and an
 * agent-controlled tab is never granted anything that needs a person.
 */
import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type { BrowserPermissionKind, BrowserPermissionRequest } from '../../shared/browser/browser-ipc';
import type { BrowserTabLookup } from './browser-tab-lookup';

const PROMPTED: ReadonlySet<string> = new Set<BrowserPermissionKind>(['media', 'geolocation', 'clipboard-read']);
const ALWAYS_ALLOWED: ReadonlySet<string> = new Set(['clipboard-sanitized-write']);
const PROMPT_TIMEOUT_MS = 60_000;

/** Remembered per-origin answers. PR1 keeps them for the app session only. */
export interface PermissionStore {
  get(origin: string, permission: string): boolean | undefined;
  set(origin: string, permission: string, allow: boolean): void;
}

export class MemoryPermissionStore implements PermissionStore {
  private readonly decisions = new Map<string, boolean>();
  get(origin: string, permission: string): boolean | undefined {
    return this.decisions.get(`${origin}\n${permission}`);
  }
  set(origin: string, permission: string, allow: boolean): void {
    this.decisions.set(`${origin}\n${permission}`, allow);
  }
}

interface PendingPrompt {
  request: BrowserPermissionRequest;
  callback: (granted: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
  store: PermissionStore;
}

/** Remembered-decision keys: media is per device type, so allowing the mic never grants the camera. */
function decisionKeys(permission: string, mediaTypes: readonly string[] = []): string[] {
  if (permission !== 'media') return [permission];
  const types = mediaTypes.filter((t) => t === 'audio' || t === 'video');
  return [...new Set(types.length ? types : ['audio', 'video'])].map((t) => `media:${t}`);
}

/** A remembered denial of any key denies; only all keys remembered as allowed grants. */
function recall(store: PermissionStore, origin: string, keys: readonly string[]): boolean | undefined {
  const answers = keys.map((key) => store.get(origin, key));
  if (answers.includes(false)) return false;
  return answers.every((a) => a === true) ? true : undefined;
}

function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

export class PermissionBroker {
  private readonly pending = new Map<string, PendingPrompt>();

  constructor(
    private readonly tabs: BrowserTabLookup,
    private readonly push: (request: BrowserPermissionRequest) => void,
    private readonly store: PermissionStore = new MemoryPermissionStore(),
    private readonly onActivityChange?: (tabId: string) => void,
  ) {}

  /** True while `tabId` has a pending user permission prompt. */
  hasPendingForTab(tabId: string): boolean {
    for (const entry of this.pending.values()) {
      if (entry.request.tabId === tabId) return true;
    }
    return false;
  }

  /** `session.setPermissionRequestHandler` body; `store` is the requesting profile's memory. */
  handleRequest(
    contents: WebContents,
    permission: string,
    callback: (granted: boolean) => void,
    details: { requestingUrl?: string; mediaTypes?: string[] },
    store: PermissionStore = this.store,
  ): void {
    if (ALWAYS_ALLOWED.has(permission)) return callback(true);
    const tab = this.tabs.tabForWebContents(contents);
    const origin = originOf(details.requestingUrl ?? contents.getURL());
    if (!tab || !origin || !PROMPTED.has(permission) || tab.actor === 'agent') return callback(false);
    const remembered = recall(store, origin, decisionKeys(permission, details.mediaTypes));
    if (remembered !== undefined) return callback(remembered);
    const request: BrowserPermissionRequest = {
      requestId: randomUUID(),
      tabId: tab.tabId,
      origin,
      permission: permission as BrowserPermissionKind,
      ...(details.mediaTypes?.length ? { mediaTypes: details.mediaTypes.slice(0, 4) } : {}),
    };
    const timer = setTimeout(() => this.respond(request.requestId, false, false), PROMPT_TIMEOUT_MS);
    this.pending.set(request.requestId, { request, callback, timer, store });
    this.onActivityChange?.(tab.tabId);
    this.push(request);
  }

  /** `session.setPermissionCheckHandler` body (synchronous queries such as `navigator.permissions`). */
  handleCheck(
    contents: WebContents | null,
    permission: string,
    origin: string,
    opts: { mediaType?: string; store?: PermissionStore } = {},
  ): boolean {
    if (ALWAYS_ALLOWED.has(permission)) return true;
    const tab = this.tabs.tabForWebContents(contents);
    if (!tab || tab.actor === 'agent' || !PROMPTED.has(permission)) return false;
    const keys = decisionKeys(permission, opts.mediaType ? [opts.mediaType] : []);
    return recall(opts.store ?? this.store, originOf(origin) || origin, keys) === true;
  }

  respond(requestId: string, allow: boolean, remember: boolean): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (remember) {
      for (const key of decisionKeys(entry.request.permission, entry.request.mediaTypes)) {
        entry.store.set(entry.request.origin, key, allow);
      }
    }
    entry.callback(allow);
    this.onActivityChange?.(entry.request.tabId);
    return true;
  }

  /** Deny every open prompt of a tab (closed, or the agent took control). */
  denyForTab(tabId: string): void {
    for (const [id, entry] of [...this.pending]) {
      if (entry.request.tabId === tabId) this.respond(id, false, false);
    }
  }

  denyAll(): void {
    for (const id of [...this.pending.keys()]) this.respond(id, false, false);
  }
}
