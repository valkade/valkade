import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { describe, expect, it, vi } from 'vitest';
import type { ClaudeTtySessionInfo, ClaudeTtyStateEvent } from '@shared/index';
import { ElectronService } from '../../core/electron.service';
import { ClaudeTtyRevealService } from './claude-tty-reveal.service';

function makeSession(over: Partial<ClaudeTtySessionInfo> = {}): ClaudeTtySessionInfo {
  return {
    sessionId: 'cpty-1',
    conversationId: 'conv-1',
    toolUseId: 'toolu_1',
    command: 'npm test',
    cwd: '/w',
    shellKind: 'bash',
    background: false,
    state: 'running',
    visible: true,
    interacted: false,
    detached: false,
    createdAt: 1,
    ...over,
  };
}

describe('ClaudeTtyRevealService', () => {
  it('does not resurrect a session that exited while the initial claudeTtyList snapshot was in flight', async () => {
    const state$ = new Subject<ClaudeTtyStateEvent>();
    let resolveList!: (sessions: ClaudeTtySessionInfo[]) => void;
    const listPromise = new Promise<ClaudeTtySessionInfo[]>((resolve) => {
      resolveList = resolve;
    });

    TestBed.configureTestingModule({
      providers: [
        ClaudeTtyRevealService,
        {
          provide: ElectronService,
          useValue: {
            claudeTtyState$: state$.asObservable(),
            claudeTtyList: vi.fn(() => listPromise),
          },
        },
      ],
    });

    const service = TestBed.inject(ClaudeTtyRevealService);

    // While claudeTtyList() is still in flight, toolu_1 finishes and toolu_2 transitions to waiting.
    state$.next({ session: makeSession({ sessionId: 'cpty-1', toolUseId: 'toolu_1', state: 'exited', exitCode: 0 }) });
    state$.next({ session: makeSession({ sessionId: 'cpty-2', toolUseId: 'toolu_2', state: 'waiting' }) });

    // Now the stale snapshot arrives with both still marked 'running', plus a third live session.
    resolveList([
      makeSession({ sessionId: 'cpty-1', toolUseId: 'toolu_1', state: 'running' }),
      makeSession({ sessionId: 'cpty-2', toolUseId: 'toolu_2', state: 'running' }),
      makeSession({ sessionId: 'cpty-3', toolUseId: 'toolu_3', state: 'running' }),
      makeSession({ sessionId: 'cpty-done', toolUseId: 'toolu_done', state: 'exited', exitCode: 0 }),
    ]);
    await listPromise;
    await Promise.resolve();

    expect(service.forToolUse('toolu_1')).toBeUndefined();
    expect(service.forToolUse('toolu_2')?.state).toBe('waiting');
    expect(service.forToolUse('toolu_3')?.state).toBe('running');
    expect(service.forToolUse('toolu_done')).toBeUndefined();
  });
});
