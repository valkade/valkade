import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentQuestionPayload } from '@shared/index';
import { lucideAppProviders } from '../../../lucide-setup';
import { ElectronService } from '../../../core/electron.service';
import { AgentQuestionComponent } from './agent-question';

function claudeQuestions(overrides: Partial<AgentQuestionPayload> = {}): AgentQuestionPayload {
  return {
    version: 1,
    requestId: 'req-q',
    title: 'Claude Code has a question',
    message: '',
    submitLabel: 'Submit answers',
    cancelLabel: 'Cancel',
    allowSkip: true,
    questions: [
      {
        id: 'q1',
        prompt: 'Which should this cover?',
        header: 'Scope',
        hint: 'Pick what matters most.',
        multiSelect: true,
        allowOther: true,
        options: [
          { id: 'q1-a', label: 'Reliability' },
          { id: 'q1-b', label: 'Editing' },
          { id: 'q1-c', label: 'Undo' },
        ],
      },
      { id: 'q2', prompt: 'What should it be called?', inputKind: 'text', placeholder: 'e.g. Todo', allowOther: true, options: [] },
      { id: 'q3', prompt: 'How many lists?', inputKind: 'number', min: 1, max: 9, defaultValue: 2, allowOther: true, options: [] },
    ],
    ...overrides,
  };
}

describe('AgentQuestionComponent', () => {
  let electron: { notifyAgentQuestionAnswers: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    electron = { notifyAgentQuestionAnswers: vi.fn(async () => ({ ok: true })) };
    TestBed.configureTestingModule({
      imports: [AgentQuestionComponent],
      providers: [...lucideAppProviders, { provide: ElectronService, useValue: electron }],
    });
  });

  function mount(payload: AgentQuestionPayload = claudeQuestions()) {
    const fixture = TestBed.createComponent(AgentQuestionComponent);
    fixture.componentRef.setInput('payload', payload);
    fixture.componentRef.setInput('conversationId', 'c1');
    fixture.detectChanges();
    return { fixture, host: fixture.nativeElement as HTMLElement, cmp: fixture.componentInstance };
  }

  it('shows the header chip, hint, checkboxes for multi-select, and inputs for open questions', () => {
    const { host } = mount();
    const slides = host.querySelectorAll('.aq__slide');
    expect(slides[0]!.querySelector('.aq__chip')?.textContent?.trim()).toBe('Scope');
    expect(slides[0]!.textContent).toContain('Pick what matters most.');
    expect(slides[0]!.querySelectorAll('[role="checkbox"]').length).toBe(4);
    expect(slides[1]!.querySelector<HTMLInputElement>('.aq__answer-input')?.placeholder).toBe('e.g. Todo');
    const number = slides[2]!.querySelector<HTMLInputElement>('.aq__answer-input');
    expect(number?.type).toBe('number');
    expect(number?.value).toBe('2');
  });

  it('sends every picked option, skips skipped questions, and submits once each is answered or skipped', async () => {
    const { fixture, cmp } = mount();
    cmp.selectOption('q1', 'q1-a');
    cmp.selectOption('q1', 'q1-c');
    cmp.selectOption('q1', 'q1-b');
    cmp.selectOption('q1', 'q1-b'); // toggled back off
    expect(cmp.canSubmit()).toBe(false);
    cmp.toggleSkip('q2');
    fixture.detectChanges();
    expect(cmp.isSkipped('q2')).toBe(true);
    expect(cmp.skippedCount()).toBe(1);
    // q3 is answered by its default value.
    expect(cmp.canSubmit()).toBe(true);

    await cmp.onSubmit();
    expect(electron.notifyAgentQuestionAnswers).toHaveBeenCalledWith('c1', 'submit', 'req-q', [
      { questionId: 'q1', optionIds: ['q1-a', 'q1-c'], otherText: undefined },
      { questionId: 'q3', optionId: undefined, otherText: '2' },
    ]);
  });

  it('cannot skip on cards that do not allow it', () => {
    const { host, cmp } = mount(claudeQuestions({ allowSkip: undefined }));
    expect(host.querySelector('.aq__skip')).toBeNull();
    cmp.selectOption('q1', 'q1-a');
    expect(cmp.canSubmit()).toBe(false);
  });
});
