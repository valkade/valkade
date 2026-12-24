import type { LlmStatus } from '../../shared';
import { isRunCommandStreamTag, isToolLikeStreamTag, normalizeStreamTag, shouldIgnoreWhitespaceOnlyModelChunkDuringTool } from '../../shared';
import { activityLabel } from './activity-label';

const MAX_ERROR_CHARS = 500;

/** What is left of a turn once it ended. */
export interface FinishedReply {
  text: string;
  /** Why it failed, in words for the user; null when it did not. */
  error: string | null;
}

/**
 * Turns the events of one chat turn into its reply text, by the rules the main window's renderer
 * applies (`app-stream-parts.ts`): prose the model wrote before calling a tool is not part of the
 * reply, and the backend's clean `final_text` replaces what streamed.
 */
export class ReplyAccumulator {
  private primary = '';
  private finalText = '';
  /** Prose that made way for a tool call: all a turn cut off mid-tool has to show. */
  private lastProse = '';
  private readonly runningTools = new Map<string, string>();
  private readonly seenTools = new Set<string>();
  private readonly commandLanes = new Set<string>();
  private lastLane = '';
  private lastPrimaryDelta = '';
  private failure: LlmStatus | null = null;
  private streaming = false;
  private backgroundWait = false;

  /** The reply so far. */
  get reply(): string {
    return this.finalText.trim() ? this.finalText : this.primary;
  }

  /** Reply text is what arrives right now (not a tool, not reasoning). */
  get replying(): boolean {
    return this.streaming;
  }

  get activity(): string {
    if (this.backgroundWait) {
      return 'Waiting for background tasks';
    }
    return [...this.runningTools.values()].pop() ?? '';
  }

  /** Apply one `message-*` event of the turn; `args` are those after the conversation id. */
  handle(channel: string, args: readonly unknown[]): void {
    switch (channel) {
      case 'message-chunk':
      case 'message-tool-exec-chunk':
        this.chunk(String(args[0] ?? ''), args[1] as string | undefined);
        return;
      case 'message-background-command-open':
        this.openLane((args[0] as { streamTag?: string }).streamTag ?? '');
        return;
      case 'message-status':
        this.status(args[0] as LlmStatus);
        return;
      case 'message-final-text':
        this.finalText = String(args[0] ?? '');
        this.streaming = !this.failure;
        return;
      case 'message-clear-primary-stream':
        this.clearPrimary();
        return;
      case 'message-promote-primary-to-nudge':
        // The model was sent back to work: this was not the reply, and the real one follows.
        this.primary = '';
        this.finalText = '';
        this.streaming = false;
        return;
      case 'message-background-wait':
        this.backgroundWait = args[0] === true;
        return;
    }
  }

  /** @param outcome `message-done`'s; a turn whose backend reported an error counts as failed anyway. */
  finish(outcome: 'completed' | 'aborted' | 'error'): FinishedReply {
    if (outcome === 'aborted') {
      return { text: (this.reply.trim() ? this.reply : this.lastProse).trim(), error: null };
    }
    let text = this.primary;
    let error: string | null = null;
    if (this.failure) {
      const { label, detail } = this.failure;
      error = label && detail && label !== detail ? `${label}: ${detail}` : detail || label;
    } else if (outcome === 'error') {
      // `Error: …` streamed as the last piece of the reply, with no status of its own.
      const own = /^\s*Error: /.test(this.lastPrimaryDelta) ? this.lastPrimaryDelta : '';
      text = own && text.endsWith(own) ? text.slice(0, -own.length) : text;
      error = own.trim().replace(/^Error: /, '') || 'The reply stopped before it finished.';
    }
    if (error === null) {
      return { text: this.reply.trim(), error };
    }
    return { text: (text.trim() ? text : this.lastProse).trim(), error: error.trim().slice(0, MAX_ERROR_CHARS) };
  }

  private chunk(delta: string, streamTag: string | undefined): void {
    if (shouldIgnoreWhitespaceOnlyModelChunkDuringTool(delta, this.runningTools.size > 0)) {
      return;
    }
    const raw = streamTag?.trim();
    const tag = raw ? normalizeStreamTag(raw) : 'agent';
    if (tag === null) {
      return;
    }
    if (tag !== 'agent') {
      this.openLane(tag);
      return;
    }
    if (this.failure) {
      // The error again, as text: the status already says it.
      return;
    }
    this.lastLane = tag;
    this.lastPrimaryDelta = delta;
    this.primary += delta;
    this.streaming = true;
  }

  /** Another lane (reasoning, command output) took over; new tool output ends the prose before it. */
  private openLane(tag: string): void {
    this.streaming = false;
    const open = isRunCommandStreamTag(tag) ? this.commandLanes.has(tag) : this.lastLane === tag;
    this.lastLane = tag;
    if (isRunCommandStreamTag(tag)) {
      this.commandLanes.add(tag);
    }
    if (!open && isToolLikeStreamTag(tag)) {
      this.clearPrimary();
    }
  }

  private status(status: LlmStatus): void {
    if ((status.source ?? 'agent') !== 'tool') {
      if (status.state === 'error') {
        this.failure = status;
        this.streaming = false;
      }
      return;
    }
    if (!this.seenTools.has(status.id)) {
      this.seenTools.add(status.id);
      this.lastLane = status.id;
      this.clearPrimary();
    }
    if (status.state === 'running') {
      // It carried on after that error.
      this.failure = null;
      const known = this.runningTools.get(status.id);
      // The first detail names the target; later ones report progress in its place.
      if (!known || known === activityLabel({ ...status, detail: '' })) {
        this.runningTools.set(status.id, activityLabel(status));
      }
      this.streaming = false;
    } else {
      this.runningTools.delete(status.id);
    }
  }

  private clearPrimary(): void {
    if (this.primary.trim()) {
      this.lastProse = this.primary;
    }
    this.primary = '';
    this.streaming = false;
  }
}
