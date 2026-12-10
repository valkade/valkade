import { Injectable, inject, signal } from '@angular/core';
import { Subject } from 'rxjs';
import type { ClaudeTtySessionInfo, StreamPart } from '@shared/index';
import { toolTrailStatusIdFromStreamTag } from '@shared/index';
import { ElectronService } from '../../core/electron.service';

/**
 * Whether a chat row should point at a Claude terminal: only while the command is still live
 * (running, waiting for input, or detached). Completed runs auto-close their terminal tab.
 */
export function claudeTerminalWorthShowing(info: ClaudeTtySessionInfo | undefined): info is ClaudeTtySessionInfo {
  if (!info) {
    return false;
  }
  return info.state === 'running' || info.state === 'waiting' || info.state === 'detached';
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
    const seenFromStream = new Set<string>();
    let initialLoadDone = false;
    // Optional: partial service stand-ins (tests, older preload builds) have no such stream.
    this.electron.claudeTtyState$?.subscribe((ev) => {
      if (!initialLoadDone && ev.session.toolUseId) {
        seenFromStream.add(ev.session.toolUseId);
      }
      this.remember([ev.session]);
    });
    // After a reload, live terminals are only known to main. Ignore any session whose state already
    // arrived on the stream while `claudeTtyList()` was in flight (including one that just exited).
    void this.electron.claudeTtyList?.()
      .then((sessions) => {
        initialLoadDone = true;
        this.remember(sessions.filter((s) => !seenFromStream.has(s.toolUseId)));
      })
      .catch(() => {
        initialLoadDone = true;
      })
      .finally(() => {
        seenFromStream.clear();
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
        // Completed runs auto-close their terminal tab and no row points at them: drop them.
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
