import { Injectable, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';
import type { ClaudeTtySessionInfo, StreamPart } from '@shared/index';
import { toolTrailStatusIdFromStreamTag } from '@shared/index';
import { ElectronService } from '../../core/electron.service';

/**
 * Whether a chat row should point at a Claude terminal: while the command runs, waits for the user or
 * was left running, or once it has a tab. Quick commands that finished out of sight are not worth it.
 */
export function claudeTerminalWorthShowing(info: ClaudeTtySessionInfo | undefined): info is ClaudeTtySessionInfo {
  if (!info) {
    return false;
  }
  const live = info.state === 'running' || info.state === 'waiting' || info.state === 'detached';
  return live || info.visible || info.interacted;
}

/** The chat row's words for a Claude terminal. */
export function claudeTerminalRowLabel(info: ClaudeTtySessionInfo): string {
  switch (info.state) {
    case 'waiting':
      return 'Waiting for your input in the terminal';
    case 'running':
      return 'Running in a terminal';
    case 'detached':
      return 'Still running in a terminal (Claude stopped waiting)';
    default:
      return 'Ran in a terminal';
  }
}

/**
 * Claude terminals as the chat sees them: the latest state of the terminal each Claude Code shell call
 * runs in (by `tool_use` id), and requests to open one in the terminal dock.
 */
@Injectable({ providedIn: 'root' })
export class ClaudeTtyRevealService {
  private readonly electron = inject(ElectronService);
  private readonly requests = new Subject<string>();

  /** Session ids the dock should show (and select). */
  readonly requests$ = this.requests.asObservable();

  /** Latest terminal state per Claude Code `tool_use` id. */
  readonly byToolUseId = signal<ReadonlyMap<string, ClaudeTtySessionInfo>>(new Map());

  constructor() {
    // Optional: partial service stand-ins (tests, older preload builds) have no such stream.
    this.electron.claudeTtyState$?.subscribe((ev) => this.remember([ev.session]));
    // After a reload, terminals that are still running (or finished recently) are only known to main.
    void this.electron.claudeTtyList?.().then((sessions) => {
      const known = this.byToolUseId();
      this.remember(sessions.filter((s) => !known.has(s.toolUseId)));
    });
  }

  private remember(sessions: readonly ClaudeTtySessionInfo[]): void {
    const usable = sessions.filter((s) => s.toolUseId);
    if (usable.length === 0) {
      return;
    }
    this.byToolUseId.update((prev) => {
      const next = new Map(prev);
      for (const info of usable) {
        // Most commands finish out of sight and no row points at them again: do not keep those.
        next.delete(info.toolUseId);
        if (claudeTerminalWorthShowing(info)) {
          next.set(info.toolUseId, info);
        }
      }
      return next;
    });
  }

  /** The terminal a Claude Code shell call runs in, if it runs in one. */
  forToolUse(toolUseId: string | null | undefined): ClaudeTtySessionInfo | undefined {
    return toolUseId ? this.byToolUseId().get(toolUseId) : undefined;
  }

  /** The terminal behind a chat tool row (its `tool-trail:<tool_use id>` tag), when worth pointing at. */
  forToolRow(part: Pick<StreamPart, 'streamTag'> | null | undefined): ClaudeTtySessionInfo | null {
    const info = part ? this.forToolUse(toolTrailStatusIdFromStreamTag(part.streamTag)) : undefined;
    return claudeTerminalWorthShowing(info) ? info : null;
  }

  /** Open the terminal dock on this session's tab. */
  reveal(sessionId: string): void {
    this.requests.next(sessionId);
  }
}
