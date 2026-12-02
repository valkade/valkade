/**
 * The agent's view of the browser, keyed by the Python chat session that drives it. Adds what the
 * raw tab manager does not: a lock per tab (one action at a time), the agent navigation policy on
 * the page being read or acted on, leases that end after a quiet period, and the agent's own tab.
 */
import type { BrowserModifier, BrowserMouseButton } from '../../../shared/browser/browser-input';
import type { BrowserTabState } from '../../../shared/browser/browser-ipc';
import { BROWSER_BLANK_URL } from '../../../shared/browser/browser-url';
import { BrowserAgentError } from '../browser-errors';
import type { BrowserTabHost } from '../browser-tab-host';
import type { BrowserTabManager } from '../browser-tab-manager';
import type {
  AgentHistoryAction,
  AgentScrollDirection,
  PageResult,
  SnapshotResult,
  WaitResult,
} from '../cdp/cdp-controller';
import type {
  VideoControlOptions,
  VideoControlResult,
  VideoInspectOptions,
  VideoInspectResult,
} from '../cdp/video-hook';
import type {
  VideoOverlayInspectOptions,
  VideoOverlayInspectResult,
} from '../cdp/video-overlays';
import type { ControlLease } from '../input/control-arbiter';
import { checkNavigation } from '../navigation-policy';

export interface AgentTabSummary {
  tabId: string;
  url: string;
  title: string;
  loading: boolean;
  /** `you`: this session drives it; `user`: nobody or the user; `other`: another agent session. */
  controller: 'you' | 'user' | 'other';
  /** The tab this session uses when no `tab_id` is given. */
  current: boolean;
}

export interface AgentPage extends PageResult {
  tabId: string;
}

export interface AgentWait extends WaitResult {
  tabId: string;
}

export interface AgentSnapshot extends SnapshotResult {
  tabId: string;
  url: string;
  title: string;
}

export interface AgentVideoState extends VideoInspectResult {
  tabId: string;
  url: string;
  title: string;
}

export interface AgentVideoOverlays extends VideoOverlayInspectResult {
  tabId: string;
  url: string;
  title: string;
}

export interface AgentVideoControl extends VideoControlResult {
  tabId: string;
  url: string;
  title: string;
}

export interface AgentScreenshot {
  tabId: string;
  url: string;
  title: string;
  width: number;
  height: number;
  fullPage: boolean;
  ref?: string;
  label?: string;
  imageUrl: string;
  mimeType: 'image/jpeg' | 'image/png';
  dataBase64: string;
}

export interface BrowserAgentScreenshotHooks {
  /** Save the captured PNG to the retention-managed asset store and return its `nemo-asset://capture/<hex>.png` URL. */
  saveAsset(png: Buffer): Promise<string>;
  /** Optionally downscale/re-encode the PNG for model vision transfer. */
  encodeForVision?(png: Buffer): { mimeType: 'image/jpeg' | 'image/png'; dataBase64: string };
}

interface AgentSession {
  id: string;
  tabId: string | null;
  idle: Map<string, ReturnType<typeof setTimeout>>;
}

const AGENT_LABEL = 'Agent';
const LEASE_IDLE_MS = 30_000;
const INITIAL_LOAD_WAIT_MS = 15_000;

export class BrowserAgentController {
  private readonly sessions = new Map<string, AgentSession>();
  private readonly locks = new Map<string, Promise<unknown>>();

  constructor(
    private readonly manager: BrowserTabManager,
    private readonly agentViewport: () => { width: number; height: number },
    private readonly screenshotHooks?: BrowserAgentScreenshotHooks,
  ) {
    manager.arbiter.onRevoke((lease) => {
      const session = this.sessions.get(lease.sessionId);
      const timer = session?.idle.get(lease.tabId);
      if (timer) clearTimeout(timer);
      session?.idle.delete(lease.tabId);
    });
  }

  listTabs(sessionId: string): AgentTabSummary[] {
    const session = this.session(sessionId);
    return this.manager.listTabs().map((tab) => ({
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      loading: tab.loading,
      controller: this.controllerOf(tab, sessionId),
      current: tab.tabId === session.tabId,
    }));
  }

  async navigate(sessionId: string, opts: { tabId?: string; url: string }): Promise<AgentPage> {
    const verdict = await checkNavigation(opts.url, 'agent');
    if (!verdict.allowed) throw new BrowserAgentError('POLICY_BLOCKED', verdict.reason);
    const session = this.session(sessionId);
    let tabId = opts.tabId || (session.tabId && this.manager.has(session.tabId) ? session.tabId : null);
    if (!tabId) {
      const viewport = this.agentViewport();
      const opened = this.manager.openTab(BROWSER_BLANK_URL, 'agent', { foreground: false, viewport: { ...viewport, scaleFactor: 1 } });
      if (!opened.ok) throw new BrowserAgentError('UNAVAILABLE', opened.error);
      tabId = opened.value.tabId;
    }
    session.tabId = tabId;
    // Lease before waking a deloaded host: skipping its history restore is only safe once
    // the navigate is certain to run (USER_HAS_CONTROL/NO_CONTROL would leave a blank tab).
    return this.withTab(sessionId, tabId, async (host, lease) => {
      const page = await host.controller.navigate(lease!, verdict.url);
      await this.assertPagePolicy(host);
      return { tabId: tabId!, ...page };
    }, { skipInitialLoad: true, leaseFirst: true });
  }

  async snapshot(sessionId: string, opts: { tabId?: string; maxChars?: number }): Promise<AgentSnapshot> {
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.waitForInitialLoad(host);
      await this.assertPagePolicy(host);
      const snap = await host.controller.snapshot(opts.maxChars ? { maxChars: opts.maxChars } : {});
      return { tabId, url: host.currentUrl(), title: host.title(), ...snap };
    });
  }

  async screenshot(
    sessionId: string,
    opts: { tabId?: string; fullPage?: boolean; ref?: string; expectLabel?: string } = {},
  ): Promise<AgentScreenshot> {
    if (!this.screenshotHooks) {
      throw new BrowserAgentError('UNAVAILABLE', 'Browser screenshots are unavailable.');
    }
    const hooks = this.screenshotHooks;
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.waitForInitialLoad(host);
      await this.assertPagePolicy(host);
      const allowScroll = !this.manager.arbiter.state(tabId).userHold;
      const captured = await host.controller.screenshot({
        fullPage: opts.fullPage === true,
        ...(opts.ref ? { ref: opts.ref } : {}),
        ...(opts.expectLabel ? { expectLabel: opts.expectLabel } : {}),
        allowScroll,
      });
      if (!opts.ref || captured.viewportRect) {
        this.manager.notifyScreenshotCapture?.(tabId, {
          fullPage: captured.fullPage,
          ...(captured.viewportRect ? { rect: captured.viewportRect } : {}),
        });
      }
      const png = Buffer.from(captured.pngBase64, 'base64');
      let imageUrl: string;
      try {
        imageUrl = await hooks.saveAsset(png);
      } catch {
        throw new BrowserAgentError('CDP_ERROR', 'Could not store browser screenshot.');
      }
      const encoded = hooks.encodeForVision
        ? hooks.encodeForVision(png)
        : { mimeType: 'image/png' as const, dataBase64: captured.pngBase64 };
      return {
        tabId,
        url: host.currentUrl(),
        title: host.title(),
        width: captured.width,
        height: captured.height,
        fullPage: captured.fullPage,
        ...(captured.ref ? { ref: captured.ref } : {}),
        ...(captured.label ? { label: captured.label } : {}),
        imageUrl,
        mimeType: encoded.mimeType,
        dataBase64: encoded.dataBase64,
      };
    });
  }

  async click(
    sessionId: string,
    opts: { tabId?: string; ref: string; expectLabel?: string; button?: BrowserMouseButton; clickCount?: 1 | 2 },
  ): Promise<AgentPage> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const page = await host.controller.click(lease, opts.ref, {
        ...(opts.expectLabel ? { expectLabel: opts.expectLabel } : {}),
        ...(opts.button ? { button: opts.button } : {}),
        ...(opts.clickCount ? { clickCount: opts.clickCount } : {}),
      });
      await this.assertPagePolicy(host);
      return { tabId, ...page };
    });
  }

  async hover(sessionId: string, opts: { tabId?: string; ref: string; expectLabel?: string }): Promise<AgentPage> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const page = await host.controller.hover(lease, opts.ref, opts.expectLabel ? { expectLabel: opts.expectLabel } : {});
      return { tabId, ...page };
    });
  }

  async scroll(
    sessionId: string,
    opts: { tabId?: string; direction: AgentScrollDirection; amount: number; ref?: string; expectLabel?: string },
  ): Promise<AgentPage> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const page = await host.controller.scroll(lease, {
        direction: opts.direction,
        amount: opts.amount,
        ...(opts.ref ? { ref: opts.ref } : {}),
        ...(opts.expectLabel ? { expectLabel: opts.expectLabel } : {}),
      });
      return { tabId, ...page };
    });
  }

  async pressKey(
    sessionId: string,
    opts: { tabId?: string; key: string; modifiers?: BrowserModifier[] },
  ): Promise<AgentPage> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const page = await host.controller.pressKey(lease, opts.key, opts.modifiers ?? []);
      await this.assertPagePolicy(host);
      return { tabId, ...page };
    });
  }

  async history(sessionId: string, opts: { tabId?: string; action: AgentHistoryAction }): Promise<AgentPage> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const page = await host.controller.history(lease, opts.action);
      await this.assertPagePolicy(host);
      return { tabId, ...page };
    });
  }

  async waitFor(
    sessionId: string,
    opts: { tabId?: string; text?: string; urlContains?: string; timeoutMs?: number },
  ): Promise<AgentWait> {
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      const result = await host.controller.waitFor(
        {
          ...(opts.text !== undefined ? { text: opts.text } : {}),
          ...(opts.urlContains !== undefined ? { urlContains: opts.urlContains } : {}),
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        },
        () => this.assertPagePolicy(host),
      );
      return { tabId, ...result };
    });
  }

  async videoState(
    sessionId: string,
    opts: VideoInspectOptions & { tabId?: string; expectLabel?: string } = {},
  ): Promise<AgentVideoState> {
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.waitForInitialLoad(host);
      await this.assertPagePolicy(host);
      const state = await host.controller.videoState({
        ...(opts.ref ? { ref: opts.ref } : {}),
        ...(opts.expectLabel ? { expectLabel: opts.expectLabel } : {}),
        ...(opts.videoIndex !== undefined ? { videoIndex: opts.videoIndex } : {}),
        ...(opts.includeCues !== undefined ? { includeCues: opts.includeCues } : {}),
        ...(opts.includeControls !== undefined ? { includeControls: opts.includeControls } : {}),
      });
      return { tabId, url: host.currentUrl(), title: host.title(), ...state };
    });
  }

  async videoOverlays(
    sessionId: string,
    opts: VideoOverlayInspectOptions & { tabId?: string; expectLabel?: string } = {},
  ): Promise<AgentVideoOverlays> {
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.waitForInitialLoad(host);
      await this.assertPagePolicy(host);
      const overlays = await host.controller.videoOverlays({
        ...(opts.ref ? { ref: opts.ref } : {}),
        ...(opts.expectLabel ? { expectLabel: opts.expectLabel } : {}),
        ...(opts.videoIndex !== undefined ? { videoIndex: opts.videoIndex } : {}),
      });
      return { tabId, url: host.currentUrl(), title: host.title(), ...overlays };
    });
  }

  async videoControl(
    sessionId: string,
    opts: VideoControlOptions & { tabId?: string; expectLabel?: string },
  ): Promise<AgentVideoControl> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.waitForInitialLoad(host);
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const result = await host.controller.videoControl(lease, opts);
      await this.assertPagePolicy(host);
      return { tabId, url: host.currentUrl(), title: host.title(), ...result };
    });
  }

  async type(sessionId: string, opts: { tabId?: string; ref: string; text: string; submit?: boolean; expectLabel?: string }): Promise<AgentPage> {
    const session = this.session(sessionId);
    const tabId = this.targetTab(sessionId, opts.tabId);
    return this.withTab(sessionId, tabId, async (host) => {
      await this.assertPagePolicy(host);
      const lease = this.lease(session, tabId);
      const page = await host.controller.type(lease, opts.ref, opts.text, {
        submit: opts.submit === true,
        ...(opts.expectLabel ? { expectLabel: opts.expectLabel } : {}),
      });
      return { tabId, ...page };
    });
  }

  endSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    for (const timer of session.idle.values()) clearTimeout(timer);
    this.sessions.delete(sessionId);
    this.manager.arbiter.endSession(sessionId);
  }

  private session(sessionId: string): AgentSession {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { id: sessionId, tabId: null, idle: new Map() };
      this.sessions.set(sessionId, session);
    }
    return session;
  }

  private controllerOf(tab: BrowserTabState, sessionId: string): AgentTabSummary['controller'] {
    const lease = this.manager.arbiter.lease(tab.tabId);
    if (!lease) return 'user';
    return lease.sessionId === sessionId ? 'you' : 'other';
  }

  private targetTab(sessionId: string, tabId?: string): string {
    if (tabId) {
      if (!this.manager.has(tabId)) throw new BrowserAgentError('TAB_NOT_FOUND', 'No browser tab has that id; list tabs again.');
      return tabId;
    }
    const current = this.session(sessionId).tabId;
    if (current && this.manager.has(current)) return current;
    throw new BrowserAgentError('TAB_NOT_FOUND', 'No agent tab yet; open a page with browser_navigate first.');
  }

  /** The session's lease on a tab, acquired on first use and released after a quiet period. */
  private lease(session: AgentSession, tabId: string): ControlLease {
    const lease = this.manager.arbiter.acquire(tabId, { id: session.id, label: AGENT_LABEL });
    this.armIdle(session, tabId);
    return lease;
  }

  /** (Re)start the quiet period; it never ends a lease while an action holds the tab's lock. */
  private armIdle(session: AgentSession, tabId: string): void {
    const previous = session.idle.get(tabId);
    if (previous) clearTimeout(previous);
    session.idle.set(tabId, setTimeout(() => {
      if (this.locks.has(tabId)) return this.armIdle(session, tabId);
      session.idle.delete(tabId);
      this.manager.arbiter.release(tabId, session.id);
    }, LEASE_IDLE_MS));
  }

  /** One agent action per tab at a time; the lock is held until the action really ends. */
  private async withTab<T>(
    sessionId: string,
    tabId: string,
    action: (host: BrowserTabHost, lease: ControlLease | null) => Promise<T>,
    opts: { skipInitialLoad?: boolean; leaseFirst?: boolean } = {},
  ): Promise<T> {
    const previous = this.locks.get(tabId) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(async () => {
      this.manager.setAgentBusy(tabId, true);
      try {
        if (!this.manager.has(tabId)) throw new BrowserAgentError('TAB_NOT_FOUND', 'That browser tab was closed.');
        const lease = opts.leaseFirst ? this.lease(this.session(sessionId), tabId) : null;
        const host = this.manager.ensureHost(tabId, opts.skipInitialLoad ? { skipInitialLoad: true } : {});
        if (!host) throw new BrowserAgentError('TAB_NOT_FOUND', 'That browser tab was closed.');
        return await action(host, lease);
      } finally {
        // The quiet period counts from when the action ended, not when it started.
        const session = this.sessions.get(sessionId);
        if (session?.idle.has(tabId) && this.manager.arbiter.lease(tabId)?.sessionId === sessionId) {
          this.armIdle(session, tabId);
        }
        this.manager.setAgentBusy(tabId, false);
      }
    });
    const tail = run.catch(() => undefined);
    this.locks.set(tabId, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(tabId) === tail) this.locks.delete(tabId);
    }
  }

  private async assertPagePolicy(host: BrowserTabHost): Promise<void> {
    const url = host.currentUrl();
    if (!url || url === BROWSER_BLANK_URL) return;
    const verdict = await checkNavigation(url, 'agent');
    if (!verdict.allowed) throw new BrowserAgentError('POLICY_BLOCKED', `The agent may not use this page: ${verdict.reason}`);
  }

  private async waitForInitialLoad(host: BrowserTabHost): Promise<void> {
    if (!host.isLoading()) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, INITIAL_LOAD_WAIT_MS);
      const off = host.onStopLoading(done);
      function done(): void {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  }
}
