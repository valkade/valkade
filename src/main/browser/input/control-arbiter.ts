/**
 * Who drives each tab. The agent acts only under a lease; the user can take over at any time,
 * which aborts the lease (its `AbortSignal` stops mid-type) and holds the tab until the user
 * hands it back.
 */
import { randomUUID } from 'node:crypto';
import type { BrowserControlState } from '../../../shared/browser/browser-ipc';
import { BrowserAgentError } from '../browser-errors';

export interface ControlLease {
  readonly id: string;
  readonly tabId: string;
  readonly sessionId: string;
  readonly label: string;
  readonly signal: AbortSignal;
}

export type ControlRevokeReason = 'user-input' | 'user-button' | 'stop-requested' | 'tab-closed' | 'session-ended';

interface TabControl {
  state: BrowserControlState;
  lease: (ControlLease & { abort: AbortController }) | null;
}

export class ControlArbiter {
  private readonly tabs = new Map<string, TabControl>();
  private readonly changeListeners = new Set<(tabId: string, state: BrowserControlState) => void>();
  private readonly revokeListeners = new Set<(lease: ControlLease, reason: ControlRevokeReason) => void>();

  state(tabId: string): BrowserControlState {
    return { ...this.entry(tabId).state };
  }

  lease(tabId: string): ControlLease | null {
    return this.tabs.get(tabId)?.lease ?? null;
  }

  /** Grant the agent session control of a tab (idempotent for the same session). */
  acquire(tabId: string, session: { id: string; label: string }): ControlLease {
    const entry = this.entry(tabId);
    if (entry.state.userHold) {
      throw new BrowserAgentError('USER_HAS_CONTROL', 'The user has taken over this tab.');
    }
    if (entry.lease) {
      if (entry.lease.sessionId === session.id) return entry.lease;
      throw new BrowserAgentError('NO_CONTROL', 'Another agent session is driving this tab.');
    }
    const abort = new AbortController();
    entry.lease = { id: randomUUID(), tabId, sessionId: session.id, label: session.label, signal: abort.signal, abort };
    this.set(tabId, entry, { mode: 'agent', agentLabel: session.label, userHold: false, since: Date.now() });
    return entry.lease;
  }

  /** Throws unless `leaseId` is the live lease of `tabId`. */
  assertLease(tabId: string, leaseId: string): ControlLease {
    const lease = this.tabs.get(tabId)?.lease;
    if (lease && lease.id === leaseId && !lease.signal.aborted) return lease;
    if (this.tabs.get(tabId)?.state.userHold) {
      throw new BrowserAgentError('USER_TOOK_OVER', 'The user has taken over this tab.');
    }
    throw new BrowserAgentError('NO_CONTROL', 'The agent no longer controls this tab.');
  }

  release(tabId: string, sessionId: string): void {
    const entry = this.tabs.get(tabId);
    if (!entry?.lease || entry.lease.sessionId !== sessionId) return;
    this.revoke(tabId, entry, 'session-ended', false);
  }

  endSession(sessionId: string): void {
    for (const [tabId, entry] of this.tabs) {
      if (entry.lease?.sessionId === sessionId) this.revoke(tabId, entry, 'session-ended', false);
    }
  }

  /** The user acts or presses Take over / Stop agent: abort the lease and hold the tab. */
  takeOver(tabId: string, reason: 'user-input' | 'user-button' | 'stop-requested'): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry?.lease) return false;
    this.revoke(tabId, entry, reason, true);
    return true;
  }

  /** The user hands the tab back; the agent may acquire it again. */
  releaseToAgent(tabId: string): void {
    const entry = this.tabs.get(tabId);
    if (!entry?.state.userHold) return;
    this.set(tabId, entry, { mode: 'user', userHold: false, since: Date.now() });
  }

  forget(tabId: string): void {
    const entry = this.tabs.get(tabId);
    if (entry?.lease) this.revoke(tabId, entry, 'tab-closed', false);
    this.tabs.delete(tabId);
  }

  onChange(listener: (tabId: string, state: BrowserControlState) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  onRevoke(listener: (lease: ControlLease, reason: ControlRevokeReason) => void): () => void {
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  private entry(tabId: string): TabControl {
    let entry = this.tabs.get(tabId);
    if (!entry) {
      entry = { state: { mode: 'user', userHold: false, since: Date.now() }, lease: null };
      this.tabs.set(tabId, entry);
    }
    return entry;
  }

  private revoke(tabId: string, entry: TabControl, reason: ControlRevokeReason, hold: boolean): void {
    const lease = entry.lease;
    entry.lease = null;
    if (lease) {
      lease.abort.abort(new BrowserAgentError(hold ? 'USER_TOOK_OVER' : 'NO_CONTROL', 'Agent control ended.'));
      for (const listener of this.revokeListeners) listener(lease, reason);
    }
    this.set(tabId, entry, { mode: 'user', userHold: hold, since: Date.now() });
  }

  private set(tabId: string, entry: TabControl, state: BrowserControlState): void {
    entry.state = state;
    for (const listener of this.changeListeners) listener(tabId, { ...state });
  }
}
