import { TestBed } from '@angular/core/testing';
import { describe, expect, it, vi } from 'vitest';
import { toolTrailStatusStreamTag, type StreamPart } from '@shared/index';
import { ToolPillExpansion } from '../tool-pill-expansion';
import { AuxStreamToolPartComponent } from './aux-stream-tool-part';
import {
  ClaudeTtyRevealService,
  claudeTerminalWorthShowing,
} from '../../../workspace-terminal/claude-tty-reveal.service';

function edit(extra: Partial<StreamPart> = {}): StreamPart {
  return {
    streamTag: toolTrailStatusStreamTag('e1'),
    label: 'replace_workspace_lines',
    text: 'Updated `m.py` (line-range; 2 → 3 lines). --- Post-edit checks: no issues',
    toolChainState: 'complete',
    ...extra,
  };
}

function renderExpanded(part: StreamPart): HTMLElement {
  const fixture = TestBed.createComponent(AuxStreamToolPartComponent);
  fixture.componentRef.setInput('part', part);
  fixture.detectChanges();
  const el = fixture.nativeElement as HTMLElement;
  el.querySelector<HTMLButtonElement>('.stream-tool-pill')!.click();
  fixture.detectChanges();
  return el;
}

describe('AuxStreamToolPartComponent edit diff', () => {
  it('shows the call diff with line numbers when an edit pill opens', () => {
    const el = renderExpanded(edit({ toolDiff: ['@@ -1,2 +1,3 @@', ' a', '-b', '+B', '+c'].join('\n') }));
    expect(el.querySelector('.stream-tool-pill__meta')?.textContent).toContain('+2 −1');
    const added = [...el.querySelectorAll('.tool-edit-diff__row--add .tool-edit-diff__text')].map((n) => n.textContent);
    const removed = [...el.querySelectorAll('.tool-edit-diff__row--del .tool-edit-diff__text')].map((n) => n.textContent);
    expect(added).toEqual(['B', 'c']);
    expect(removed).toEqual(['b']);
    expect(el.querySelector('.tool-edit-diff__result')?.textContent).toContain('Post-edit checks');
    expect(el.querySelector('.aux-stream-tool-part__detail')).toBeNull();
  });

  it('falls back to the result text for edits saved before diffs existed', () => {
    const el = renderExpanded(edit());
    expect(el.querySelector('app-tool-edit-diff')).toBeNull();
    expect(el.querySelector('.aux-stream-tool-part__detail')?.textContent).toContain('Updated `m.py`');
  });
});

describe('AuxStreamToolPartComponent duration', () => {
  function render(part: StreamPart): HTMLElement {
    const fixture = TestBed.createComponent(AuxStreamToolPartComponent);
    fixture.componentRef.setInput('part', part);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('shows a fast call muted and a slow one at full strength', () => {
    const fast = render(edit({ toolDurationMs: 35 })).querySelector('.stream-tool-pill__duration');
    expect(fast?.textContent?.trim()).toBe('35ms');
    expect(fast?.getAttribute('title')).toBe('Ran for 0.035 s');
    expect(fast?.classList.contains('stream-tool-pill__duration--slow')).toBe(false);

    const slow = render(edit({ toolDurationMs: 4200 })).querySelector('.stream-tool-pill__duration');
    expect(slow?.textContent?.trim()).toBe('4.2s');
    expect(slow?.classList.contains('stream-tool-pill__duration--slow')).toBe(true);
  });

  it('shows no time for running calls or rows saved before timing', () => {
    expect(render(edit()).querySelector('.stream-tool-pill__duration')).toBeNull();
    expect(render(edit({ toolChainState: 'running' })).querySelector('.stream-tool-pill__duration')).toBeNull();
  });
});

describe('AuxStreamToolPartComponent expansion', () => {
  it('keeps its open state in the feed store, so a replacement pill opens too', () => {
    TestBed.configureTestingModule({ providers: [ToolPillExpansion] });
    const part = edit({ toolDiff: ['@@ -1 +1 @@', '-b', '+B'].join('\n') });
    renderExpanded(part);
    expect(TestBed.inject(ToolPillExpansion).isOpen(part.streamTag)).toBe(true);

    const again = TestBed.createComponent(AuxStreamToolPartComponent);
    again.componentRef.setInput('part', part);
    again.detectChanges();
    expect((again.nativeElement as HTMLElement).querySelector('app-tool-edit-diff')).not.toBeNull();
  });
});

describe('AuxStreamToolPartComponent Claude terminal link', () => {
  const bashRow = (): StreamPart => ({
    streamTag: toolTrailStatusStreamTag('toolu_x'),
    label: 'Bash',
    text: '',
    toolChainState: 'running',
  });

  function renderWith(info: Partial<import('@shared/index').ClaudeTtySessionInfo> | null) {
    const reveal = vi.fn();
    const map = new Map(
      info
        ? [
            [
              'toolu_x',
              {
                sessionId: 'cpty-1',
                conversationId: 'c',
                toolUseId: 'toolu_x',
                command: 'npm init',
                cwd: '/w',
                shellKind: 'bash' as const,
                background: false,
                state: 'running' as const,
                visible: false,
                interacted: false,
                detached: false,
                createdAt: 1,
                ...info,
              },
            ],
          ]
        : [],
    );
    TestBed.configureTestingModule({
      providers: [
        {
          provide: ClaudeTtyRevealService,
          useValue: {
            forToolRow: (part: StreamPart) => {
              const found = map.get(part.streamTag.replace('tool-trail:', ''));
              return claudeTerminalWorthShowing(found) ? found : null;
            },
            reveal,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(AuxStreamToolPartComponent);
    fixture.componentRef.setInput('part', bashRow());
    fixture.detectChanges();
    return { el: fixture.nativeElement as HTMLElement, reveal };
  }

  it('points at a command waiting for input and opens its terminal', () => {
    const { el, reveal } = renderWith({ state: 'waiting', visible: true });
    const line = el.querySelector('.aux-stream-tool-part__claude-terminal');
    expect(line?.textContent).toContain('Waiting for your input');
    expect(line?.classList.contains('aux-stream-tool-part__claude-terminal--waiting')).toBe(true);
    el.querySelector<HTMLButtonElement>('.aux-stream-tool-part__claude-terminal-open')!.click();
    expect(reveal).toHaveBeenCalledWith('cpty-1');
  });

  it('says nothing about a completed command (its terminal auto-closed)', () => {
    const { el } = renderWith({ state: 'exited', exitCode: 0, visible: true, interacted: true });
    expect(el.querySelector('.aux-stream-tool-part__claude-terminal')).toBeNull();
  });

  it('says nothing for calls that did not run in a terminal', () => {
    const { el } = renderWith(null);
    expect(el.querySelector('.aux-stream-tool-part__claude-terminal')).toBeNull();
  });
});
