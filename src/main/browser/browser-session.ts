/**
 * Chromium sessions for browser tabs. One shared persistent profile (user and agent act with the
 * same logins) plus ref-counted in-memory profiles for private tabs. Never `defaultSession`: the
 * app registers `nemo-asset://workspace` there, which serves workspace files.
 */
import { randomUUID } from 'node:crypto';
import { session, type Session } from 'electron';
import type { BrowserPermissionRequest, BrowserDownloadEvent, BrowserNotice, BrowserActor } from '../../shared/browser/browser-ipc';
import type { BrowserTabLookup } from './browser-tab-lookup';
import { DownloadController } from './browser-downloads';
import { MemoryPermissionStore, PermissionBroker, type PermissionStore } from './browser-permissions';
import { RequestPipeline } from './request-pipeline';
import type { BrowserRecorder } from './recording/recorder';

export const BROWSER_PERSISTENT_PARTITION = 'persist:valkade-browser';
const EPHEMERAL_PARTITION_PREFIX = 'valkade-browser-private-';

export interface BrowserSessionDeps {
  tabs: BrowserTabLookup;
  userAgent(): string;
  /** Mirror the tab UA into the app-wide fallback, the only UA workers read (see `user-agent.ts`). */
  applyAppUserAgent?(ua: string): void;
  acceptLanguages?: string;
  recordNetwork(): boolean;
  recorderFor(tabId: string): BrowserRecorder | null;
  pushPermission(request: BrowserPermissionRequest): void;
  pushDownload(event: BrowserDownloadEvent): void;
  notify(notice: BrowserNotice): void;
  onBlocked(tabId: string, url: string, reason: string, actor: BrowserActor): void;
  onTabActivityChange?(tabId: string): void;
}

/** Install every browser-session hook on `ses` (once per session); `store` keeps its permission answers. */
export function configureBrowserSession(
  ses: Session,
  deps: BrowserSessionDeps,
  permissions: PermissionBroker,
  downloads: DownloadController,
  store?: PermissionStore,
): void {
  if (ses === session.defaultSession) throw new Error('Browser tabs must not use the default session.');
  ses.setPermissionRequestHandler((contents, permission, callback, details) => {
    const media = details as { mediaTypes?: string[]; requestingUrl?: string };
    permissions.handleRequest(contents, permission, callback, {
      ...(media.requestingUrl ? { requestingUrl: media.requestingUrl } : {}),
      ...(media.mediaTypes ? { mediaTypes: media.mediaTypes } : {}),
    }, store);
  });
  ses.setPermissionCheckHandler((contents, permission, origin, details) =>
    permissions.handleCheck(contents, permission, origin, {
      ...(details?.mediaType ? { mediaType: details.mediaType } : {}),
      ...(store ? { store } : {}),
    }),
  );
  ses.setDevicePermissionHandler(() => false);
  ses.setDisplayMediaRequestHandler((_request, callback) => callback({}));
  ses.on('select-hid-device', (event, _details, callback) => { event.preventDefault(); callback(); });
  ses.on('select-serial-port', (event, _ports, _contents, callback) => { event.preventDefault(); callback(''); });
  ses.on('select-usb-device', (event, _details, callback) => { event.preventDefault(); callback(); });
  ses.on('will-download', (_event, item, contents) => downloads.handle(item, contents));
  const ua = deps.userAgent();
  deps.applyAppUserAgent?.(ua);
  ses.setUserAgent(ua, deps.acceptLanguages);
  // Defense in depth: navigation policy already refuses file:, but nothing in this profile may read disk.
  ses.protocol.handle('file', () => new Response('Blocked', { status: 403 }));
  new RequestPipeline({
    tabs: deps.tabs,
    recorderFor: deps.recorderFor,
    onBlocked: deps.onBlocked,
    recordNetwork: deps.recordNetwork,
  }).install(ses);
}

/** Owns the persistent profile and private profiles; configures each exactly once. */
export class BrowserSessionRegistry {
  readonly permissions: PermissionBroker;
  readonly downloads: DownloadController;
  private persistentSession: Session | null = null;
  private readonly ephemeral = new Map<string, { ses: Session; refs: number }>();

  constructor(private readonly deps: BrowserSessionDeps) {
    this.permissions = new PermissionBroker(deps.tabs, deps.pushPermission, undefined, deps.onTabActivityChange);
    this.downloads = new DownloadController(deps.tabs, deps.pushDownload, deps.notify, deps.onTabActivityChange);
  }

  persistent(): Session {
    if (!this.persistentSession) {
      const ses = session.fromPartition(BROWSER_PERSISTENT_PARTITION);
      configureBrowserSession(ses, this.deps, this.permissions, this.downloads);
      this.persistentSession = ses;
    }
    return this.persistentSession;
  }

  /** Existing private session for a tab that already holds a ref (e.g. waking after deload). */
  getEphemeral(familyId: string): Session | null {
    return this.ephemeral.get(familyId)?.ses ?? null;
  }

  /** A private profile shared by a tab and the popups it opens (`familyId`). */
  acquireEphemeral(familyId?: string): { familyId: string; ses: Session } {
    const id = familyId && this.ephemeral.has(familyId) ? familyId : randomUUID();
    let entry = this.ephemeral.get(id);
    if (!entry) {
      const ses = session.fromPartition(`${EPHEMERAL_PARTITION_PREFIX}${id}`, { cache: false });
      // Private profiles never share (or leak into) the normal profile's remembered permissions.
      configureBrowserSession(ses, this.deps, this.permissions, this.downloads, new MemoryPermissionStore());
      entry = { ses, refs: 0 };
      this.ephemeral.set(id, entry);
    }
    entry.refs++;
    return { familyId: id, ses: entry.ses };
  }

  releaseEphemeral(familyId: string): void {
    const entry = this.ephemeral.get(familyId);
    if (!entry || --entry.refs > 0) return;
    this.ephemeral.delete(familyId);
    // Electron never frees in-memory partitions; wipe what they hold instead.
    void entry.ses.clearStorageData().catch(() => undefined);
    void entry.ses.clearCache().catch(() => undefined);
    void entry.ses.closeAllConnections().catch(() => undefined);
  }

  /** Apply a changed UA to every live session. */
  refreshUserAgent(): void {
    const ua = this.deps.userAgent();
    this.deps.applyAppUserAgent?.(ua);
    this.persistentSession?.setUserAgent(ua, this.deps.acceptLanguages);
    for (const { ses } of this.ephemeral.values()) ses.setUserAgent(ua, this.deps.acceptLanguages);
  }
}
