import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElectronService } from '../../../core/electron.service';
import { ThemeEngineService } from '../../../core/theme/theme-engine.service';
import { lucideAppProviders } from '../../../lucide-setup';
import { ANSWER_GUARD_MS } from '../assistant-approval/assistant-approval';
import { commandApproval, edits, fakeElectron, fakeVoice, moment, reply, snapshot } from '../assistant-testing';
import { AssistantVoiceService } from '../assistant-voice.service';
import { AssistantWindow } from './assistant-window';

describe('AssistantWindow', () => {
  let electron: ReturnType<typeof fakeElectron>;
  let voice: ReturnType<typeof fakeVoice>;
  let fixture: ComponentFixture<AssistantWindow>;
  let host: HTMLElement;
  let revision = 1;

  beforeEach(() => {
    electron = fakeElectron();
    voice = fakeVoice();
    TestBed.configureTestingModule({
      imports: [AssistantWindow],
      schemas: [NO_ERRORS_SCHEMA],
      providers: [
        ...lucideAppProviders,
        { provide: ElectronService, useValue: electron },
        { provide: AssistantVoiceService, useValue: voice },
        { provide: ThemeEngineService, useValue: { revision: signal(0), mode: signal('dark'), applied: signal(null) } },
      ],
    });
  });

  afterEach(() => vi.restoreAllMocks());

  async function open(first: Parameters<typeof snapshot>[0] = {}): Promise<void> {
    revision = 1;
    electron.first = snapshot({ revision, ...first });
    fixture = TestBed.createComponent(AssistantWindow);
    host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
    await refresh();
  }

  async function refresh(): Promise<void> {
    fixture.detectChanges();
    // Answers from main arrive a few microtasks later.
    await new Promise((resolve) => setTimeout(resolve));
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function push(over: Parameters<typeof snapshot>[0]): Promise<void> {
    electron.push(snapshot({ revision: ++revision, ...over }));
    await refresh();
  }

  const button = (name: string): HTMLButtonElement => {
    const found = Array.from(host.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === name || b.textContent?.trim() === name,
    );
    if (!found) throw new Error(`No button "${name}" in: ${host.textContent}`);
    return found;
  };
  const line = (): string => host.querySelector('.say__text')?.textContent ?? '';
  const click = async (name: string): Promise<void> => {
    button(name).click();
    await refresh();
  };

  it('rests as one line with the project and three controls', async () => {
    await open({ reply: 'Working on the icons.' });
    expect(line()).toBe('Working on the icons.');
    expect(host.querySelector('.link--project')?.textContent?.trim()).toBe('weather');
    expect(Array.from(host.querySelectorAll('.controls button')).map((b) => b.getAttribute('aria-label'))).toEqual([
      'Auto Run',
      'Turn the mic on',
      'Timeline',
    ]);
    expect(host.querySelector('.shelf')).toBeNull();
    expect(host.querySelector('.content')).toBeNull();
  });

  it('grows to show the changes, opens a diff, and tucks them under itself', async () => {
    await open();
    await push({ phase: 'thinking', turnId: 't1' });
    expect(button('Stop')).toBeTruthy();
    await push({ turnId: 't1', reply: 'Done.', shown: [reply('t1'), edits('t1')] });
    expect(host.querySelectorAll('.file')).toHaveLength(2);
    (host.querySelector('.file') as HTMLButtonElement).click();
    await refresh();
    expect(electron.named('diff')).toEqual([['t1', 'src/a.ts']]);
    expect(host.querySelector('.tool-edit-diff__row--add')?.textContent).toContain('new');
    await click('Read the reply');
    expect(host.querySelector('.assistant-reply h1')?.textContent).toBe('Plan');
    await click('Put away');
    expect(host.querySelector('.shelf')?.textContent?.trim()).toBe('Reply t1');
    expect(host.querySelector('.stage')?.hasAttribute('inert')).toBe(true);
    (host.querySelector('.shelf') as HTMLButtonElement).click();
    await refresh();
    expect(host.querySelector('.shelf')).toBeNull();
  });

  it('does not render HTML from a reply unsanitized', async () => {
    await open({ turnId: 't0', shown: [reply('t0', 'Hi <img src=x onerror="alert(1)"> <script>alert(2)</script>')] });
    (host.querySelector('.shelf') as HTMLButtonElement).click();
    await refresh();
    expect(host.querySelector('.assistant-reply')?.innerHTML).not.toMatch(/onerror|<script|<img/);
  });

  it('turns the line into a field on the first key, sends on Enter and not on Shift+Enter', async () => {
    await open();
    const field = host.querySelector('textarea') as HTMLTextAreaElement;
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' }));
    await refresh();
    expect(document.activeElement).toBe(field);
    expect(host.querySelector('.say')).toBeNull();
    field.value = 'hello';
    field.dispatchEvent(new Event('input'));
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }));
    expect(electron.named('send')).toEqual([]);
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await refresh();
    expect(electron.named('send')).toEqual([['hello', { spoken: false }]]);
    expect(line()).toBe('“hello”');
  });

  it('leaves shortcuts and the space bar alone', async () => {
    await open();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', ctrlKey: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: ' ' }));
    await refresh();
    expect(host.querySelector('.say')).toBeTruthy();
  });

  it('asks before a command runs, with its risk, and takes no early or stray answer', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    await open();
    await push({
      phase: 'waiting',
      turnId: 't1',
      approval: commandApproval({ conversationId: 'other', fromTitle: 'Fix login' }),
      approvalCount: 2,
    });
    const text = host.querySelector('.ask')?.textContent ?? '';
    for (const part of ['Fix login', 'Medium risk', 'Run this command?', 'npm run build', 'Writes to dist.', 'Working directory']) {
      expect(text).toContain(part);
    }
    // Typing goes nowhere, and a press that lands as the question appears is not an answer.
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'y' }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
    await click('Run');
    expect(host.querySelector('.say')).toBeTruthy();
    expect(electron.named('answer')).toEqual([]);
    now += ANSWER_GUARD_MS;
    await click('Run');
    expect(electron.named('answer')).toEqual([
      [{ conversationId: 'other', requestId: 'r1', kind: 'command', action: 'confirm' }],
    ]);
  });

  it('keeps picked options when main pushes again, and Enter in the answer field does not send', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const ask = () =>
      commandApproval({
        kind: 'question',
        payload: {
          version: 1,
          requestId: 'r1',
          title: 'Two things',
          message: '',
          submitLabel: '',
          cancelLabel: '',
          questions: [
            { id: 'q1', prompt: 'Which?', options: [{ id: 'a', label: 'Apples' }, { id: 'b', label: 'Pears' }], allowOther: true, multiSelect: true },
          ],
        },
      });
    await open({ phase: 'waiting', approval: ask(), approvalCount: 1 });
    now += ANSWER_GUARD_MS;
    await click('Apples');
    await click('Pears');
    await push({ phase: 'waiting', approval: ask(), approvalCount: 1 });
    const own = host.querySelector('input.own') as HTMLInputElement;
    own.value = 'and figs';
    own.dispatchEvent(new Event('input'));
    own.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await refresh();
    expect(electron.named('answer')).toEqual([]);
    await click('Send answer');
    expect(electron.named('answer')[0]).toEqual([
      expect.objectContaining({
        action: 'submit',
        answers: [{ questionId: 'q1', optionIds: ['a', 'b'], otherText: 'and figs' }],
      }),
    ]);
  });

  it('moves through the timeline with the keyboard and brings a moment back', async () => {
    electron.log = [
      moment('a', { shown: [reply('t1')], text: 'One line needs your eye.' }),
      moment('b', { who: 'you', text: 'Hi' }),
      moment('c', { who: 'work', text: 'Tests finished.' }),
    ];
    await open();
    await click('Timeline');
    const slider = host.querySelector('[role="slider"]') as HTMLElement;
    expect(slider.getAttribute('aria-valuenow')).toBe('3');
    expect(line()).toBe('Tests finished.');
    slider.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await refresh();
    expect(slider.getAttribute('aria-valuetext')).toContain('One line needs your eye.');
    await click('Bring it back');
    expect(host.querySelector('.assistant-reply')).toBeTruthy();
  });

  it('says so when the timeline is still empty', async () => {
    await open();
    await click('Timeline');
    expect(host.querySelector('.empty')?.textContent).toContain('Nothing here yet');
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    await refresh();
    expect(host.querySelector('.stage')?.classList).not.toContain('stage--open');
  });

  it('opens what it remembers from the timeline, and shelves it again', async () => {
    electron.log = [moment('memory:m1:x', { who: 'work', text: 'Remembered: Likes tea.' })];
    electron.memories = {
      ok: true,
      on: true,
      items: [{ id: 'm1', text: 'Likes tea.', project: null, at: '2026-12-22T09:14:00.000Z', turnId: 't1' }],
    };
    await open();
    expect(host.textContent).not.toContain('What I remember');
    await click('Timeline');
    await click('What I remember');
    expect(host.querySelector('.stage__header h1')?.textContent).toBe('What I remember');
    expect(host.querySelector('app-assistant-memory')?.textContent).toContain('Likes tea.');
    await click('Put away');
    expect(host.querySelector('.stage')?.classList).not.toContain('stage--open');
  });

  it('turns Auto Run on and off, and spells it out while it is on', async () => {
    await open();
    const button = () => host.querySelector<HTMLButtonElement>('[aria-label="Auto Run"]')!;
    expect(button().getAttribute('aria-pressed')).toBe('false');
    expect(button().textContent?.trim()).toBe('');
    await click('Auto Run');
    electron.push(snapshot({ revision: 99, autoRun: true }));
    await refresh();
    expect(button().getAttribute('aria-pressed')).toBe('true');
    expect(button().textContent?.trim()).toBe('Auto Run');
    await click('Auto Run');
    expect(electron.named('autoRun')).toEqual([[true], [false]]);
  });

  it('switches the project and opens the main window from its name', async () => {
    await open();
    await click('weather');
    await click('notes');
    expect(electron.named('project')).toEqual([['p2']]);
    await click('weather');
    await click('Open ValkAde');
    expect(electron.named('openMain')).toHaveLength(1);
  });

  it('asks before quitting stops running agents', async () => {
    await open();
    electron.appCloseConfirmRequest$.next({ runningAgents: 1 });
    await refresh();
    expect(host.querySelector('.closing')?.textContent).toContain('An agent is still working');
    await click('Stop and quit');
    expect(electron.named('answerClose')).toEqual([[true]]);
  });
});
