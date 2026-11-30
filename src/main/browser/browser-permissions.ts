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

  /** `session.setPermissionRequestHandler` body. */
  handleRequest(
    contents: WebContents,
    permission: string,
    callback: (granted: boolean) => void,
    details: { requestingUrl?: string; mediaTypes?: string[] },
  ): void {
    if (ALWAYS_ALLOWED.has(permission)) return callback(true);
    const tab = this.tabs.tabForWebContents(contents);
    const origin = originOf(details.requestingUrl ?? contents.getURL());
    if (!tab || !origin || !PROMPTED.has(permission) || tab.actor === 'agent') return callback(false);
    const remembered = this.store.get(origin, permission);
    if (remembered !== undefined) return callback(remembered);
    const request: BrowserPermissionRequest = {
      requestId: randomUUID(),
      tabId: tab.tabId,
      origin,
      permission: permission as BrowserPermissionKind,
      ...(details.mediaTypes?.length ? { mediaTypes: details.mediaTypes.slice(0, 4) } : {}),
    };
    const timer = setTimeout(() => this.respond(request.requestId, false, false), PROMPT_TIMEOUT_MS);
    this.pending.set(request.requestId, { request, callback, timer });
    this.onActivityChange?.(tab.tabId);
    this.push(request);
  }

  /** `session.setPermissionCheckHandler` body (synchronous queries such as `navigator.permissions`). */
  handleCheck(contents: WebContents | null, permission: string, origin: string): boolean {
    if (ALWAYS_ALLOWED.has(permission)) return true;
    const tab = this.tabs.tabForWebContents(contents);
    if (!tab || tab.actor === 'agent' || !PROMPTED.has(permission)) return false;
    return this.store.get(originOf(origin) || origin, permission) === true;
  }

  respond(requestId: string, allow: boolean, remember: boolean): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    this.pending.delete(requestId);
    clearTimeout(entry.timer);
    if (remember) this.store.set(entry.request.origin, entry.request.permission, allow);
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
