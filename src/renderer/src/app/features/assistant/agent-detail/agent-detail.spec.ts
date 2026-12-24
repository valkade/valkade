import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { AssistantAgent, AssistantAgentDetail } from '@shared/types/assistant';
import { beforeEach, describe, expect, it } from 'vitest';
import { ElectronService } from '../../../core/electron.service';
import { lucideAppProviders } from '../../../lucide-setup';
import { agent, agentDetail, exchange, fakeElectron } from '../assistant-testing';
import { AgentDetailComponent } from './agent-detail';

describe('AgentDetailComponent', () => {
  let electron: ReturnType<typeof fakeElectron>;
  let fixture: ComponentFixture<AgentDetailComponent>;
  let host: HTMLElement;
  /** Requests in the order they were made, each answered by hand. */
  let asked: { id: string; answer: (detail: AssistantAgentDetail | null) => Promise<void> }[];

  beforeEach(() => {
    asked = [];
    electron = fakeElectron();
    electron.assistantAgent = (id) =>
      new Promise((resolve) => {
        const answer = async (detail: AssistantAgentDetail | null): Promise<void> => {
          resolve(detail);
          await refresh();
        };
        asked.push({ id, answer });
      });
    TestBed.configureTestingModule({
      imports: [AgentDetailComponent],
      providers: [...lucideAppProviders, { provide: ElectronService, useValue: electron }],
    });
    fixture = TestBed.createComponent(AgentDetailComponent);
    host = fixture.nativeElement as HTMLElement;
    document.body.append(host);
  });

  async function refresh(): Promise<void> {
    fixture.detectChanges();
    await new Promise((resolve) => setTimeout(resolve));
    fixture.detectChanges();
  }

  async function show(id: string, ...agents: AssistantAgent[]): Promise<void> {
    fixture.componentRef.setInput('agentId', id);
    fixture.componentRef.setInput('agents', agents);
    await refresh();
  }

  const writing = (of: AssistantAgent, text: string): AssistantAgentDetail => agentDetail(of, { writing: text });

  it('shows the task exactly as it was sent, and what came after', async () => {
    const a = agent('a', { activity: 'Reading a.ts' });
    await show('a', a);
    const task = 'Fix *this*:\n  <b>now</b>\n\nThe user said: “go”';
    await asked[0].answer(
      agentDetail(a, {
        exchanges: [
          { ...exchange('1', { to: 'a' }), text: task },
          { ...exchange('2', { from: 'a', to: 'assistant', kind: 'report' }), text: 'All **done**' },
        ],
        writing: 'One more',
      }),
    );
    expect(host.querySelector('.exact')?.textContent).toBe(task);
    expect(Array.from(host.querySelectorAll('h2')).map((h) => h.textContent)).toEqual([
      'What I sent',
      'Its report to me',
      'Writing now',
    ]);
    expect(host.querySelector('strong')?.textContent).toBe('done');
    expect(host.querySelector('.status')?.textContent).toContain('Reading a.ts');
  });

  it('asks again when the version grew, one at a time, without taking away what is there', async () => {
    await show('a', agent('a'));
    await asked[0].answer(writing(agent('a'), 'first'));
    const task = host.querySelector('.exact');
    for (const version of [2, 3, 4]) await show('a', agent('a', { version }));
    expect(asked).toHaveLength(2);
    expect(host.textContent).toContain('first');
    await asked[1].answer(writing(agent('a', { version: 2 }), 'second'));
    expect(asked).toHaveLength(3);
    await asked[2].answer(writing(agent('a', { version: 4 }), 'fourth'));
    expect(asked).toHaveLength(3);
    expect(host.textContent).toContain('fourth');
    expect(host.querySelector('.exact')).toBe(task);
  });

  it('drops an older answer, and one for an agent that is no longer open', async () => {
    const [a, b] = [agent('a', { version: 5 }), agent('b')];
    await show('a', a, b);
    await asked[0].answer(writing(a, 'words of now'));
    await show('a', { ...a, version: 6 }, b);
    await asked[1].answer(writing({ ...a, version: 3 }, 'stale'));
    expect(host.textContent).toContain('words of now');
    await show('a', { ...a, version: 7 }, b);
    await show('b', a, b);
    expect(host.textContent).not.toContain('words of now');
    await asked[3].answer(writing(b, 'from b'));
    await asked[2].answer(writing({ ...a, version: 7 }, 'too late'));
    expect(host.textContent).toContain('from b');
    expect(host.textContent).not.toContain('too late');
  });

  it('says so when an agent is not known any more, but keeps what it already shows', async () => {
    await show('a', agent('a'));
    await asked[0].answer(null);
    expect(host.querySelector('.quiet')?.textContent).toContain('I don’t have');
    await show('a', agent('a', { version: 2 }));
    await asked[1].answer(writing(agent('a', { version: 2 }), 'back'));
    expect(host.querySelector('.quiet')).toBeNull();
    await show('a', agent('a', { version: 3 }));
    await asked[2].answer(null);
    expect(host.textContent).toContain('back');
  });

  it('opens a file’s diff, and renews it when the agent goes on changing the file', async () => {
    const at = (version: number, additions: number): AssistantAgentDetail =>
      agentDetail(agent('a', { version }), { files: [{ relativePath: 'src/a.ts', additions, deletions: 0 }] });
    await show('a', agent('a'));
    await asked[0].answer(at(1, 1));
    expect(electron.named('agentDiff')).toEqual([]);
    host.querySelector<HTMLButtonElement>('.file')!.click();
    await refresh();
    expect(electron.named('agentDiff')).toEqual([['a', 'src/a.ts']]);
    const shown = host.querySelector('app-tool-edit-diff');
    await show('a', agent('a', { version: 2 }));
    await asked[1].answer(at(2, 1));
    expect(electron.named('agentDiff')).toHaveLength(1);
    electron.diff = electron.diff.replace('+new', '+newer');
    await show('a', agent('a', { version: 3 }));
    await asked[2].answer(at(3, 9));
    await refresh();
    expect(electron.named('agentDiff')).toHaveLength(2);
    expect(host.querySelector('app-tool-edit-diff')).toBe(shown);
    expect(shown?.textContent).toContain('newer');
  });
});
