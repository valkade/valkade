/**
 * The only owner of `session.webRequest` for browser sessions (Electron allows one listener per
 * event, so every concern goes through here): scheme policy, the tracker hook, the agent's DNS
 * rule, and network metadata for recordings.
 */
import type { Session, WebRequestFilter } from 'electron';
import type { BrowserActor } from '../../shared/browser/browser-ipc';
import type { BrowserTabLookup } from './browser-tab-lookup';
import { checkNavigation, checkNavigationSync } from './navigation-policy';
import { redactUrlForRecord, type BrowserRecorder } from './recording/recorder';
import { NOOP_TRACKER_BLOCKER, type TrackerBlocker } from './tracker-blocker';

export interface RequestPipelineDeps {
  tabs: BrowserTabLookup;
  /** Recorder of a tab, when it is recording. */
  recorderFor(tabId: string): BrowserRecorder | null;
  /** A frame/request was refused; the tab shows why. */
  onBlocked(tabId: string, url: string, reason: string, actor: BrowserActor): void;
  tracker?: TrackerBlocker;
  /** Whether completion listeners should record network metadata (checked dynamically). */
  recordNetwork?: () => boolean;
}

export class RequestPipeline {
  private tracker: TrackerBlocker;

  constructor(private readonly deps: RequestPipelineDeps) {
    this.tracker = deps.tracker ?? NOOP_TRACKER_BLOCKER;
  }

  setTracker(tracker: TrackerBlocker, ses: Session): void {
    this.tracker = tracker;
    this.install(ses);
  }

  install(ses: Session): void {
    const filter: WebRequestFilter = this.tracker.inspectsSubresources
      ? { urls: ['<all_urls>'] }
      : { urls: ['<all_urls>'], types: ['mainFrame', 'subFrame'] };
    ses.webRequest.onBeforeRequest(filter, (details, callback) => {
      const frame = details.resourceType === 'mainFrame' || details.resourceType === 'subFrame';
      const tab = this.deps.tabs.tabForWebContents(details.webContents);
      if (frame) {
        const subframe = details.resourceType === 'subFrame';
        const actor: BrowserActor = tab?.actor ?? 'user';
        const sync = checkNavigationSync(details.url, actor, { subframe });
        if (sync.allowed === false) {
          if (tab && !subframe) this.deps.onBlocked(tab.tabId, details.url, sync.reason, actor);
          return callback({ cancel: true });
        }
        if (sync.allowed === 'needs-dns') {
          // Best-effort: Chromium resolves again when connecting, so this is a policy check, not a
          // rebinding-proof sandbox. Loopback/LAN literals are always caught synchronously above.
          void checkNavigation(details.url, actor, { subframe }).then((verdict) => {
            if (!verdict.allowed && tab && !subframe) this.deps.onBlocked(tab.tabId, details.url, verdict.reason, actor);
            callback({ cancel: !verdict.allowed });
          });
          return;
        }
        return callback({});
      }
      const block = this.tracker.shouldBlock({
        url: details.url,
        resourceType: details.resourceType,
        ...(details.initiatorOrigin ? { initiatorOrigin: details.initiatorOrigin } : {}),
      });
      callback({ cancel: block });
    });
    if (this.deps.recordNetwork) {
      const isRecording = this.deps.recordNetwork;
      ses.webRequest.onCompleted({ urls: ['<all_urls>'] }, (details) => {
        if (!isRecording()) return;
        const tab = this.deps.tabs.tabForWebContents(details.webContents);
        const recorder = tab ? this.deps.recorderFor(tab.tabId) : null;
        recorder?.record({
          kind: 'network',
          method: details.method,
          url: redactUrlForRecord(details.url),
          status: details.statusCode,
          resourceType: details.resourceType,
          fromCache: details.fromCache,
        });
      });
      ses.webRequest.onErrorOccurred({ urls: ['<all_urls>'] }, (details) => {
        if (!isRecording()) return;
        const tab = this.deps.tabs.tabForWebContents(details.webContents);
        const recorder = tab ? this.deps.recorderFor(tab.tabId) : null;
        recorder?.record({
          kind: 'network',
          method: details.method,
          url: redactUrlForRecord(details.url),
          status: 0,
          resourceType: details.resourceType,
          fromCache: details.fromCache,
          error: details.error,
        });
      });
    }
  }
}
