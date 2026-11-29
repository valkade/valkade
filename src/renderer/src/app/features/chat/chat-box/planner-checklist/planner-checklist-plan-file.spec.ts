import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlanConfirmPayload, PlannerProgress } from '@shared/index';
import { lucideAppProviders } from '../../../../lucide-setup';
import { ElectronService } from '../../../../core/electron.service';
import { PlanConfirmComponent } from '../../../diff/plan-confirm/plan-confirm';
import { PlannerChecklistComponent } from './planner-checklist';

const planFilePath = 'C:\\Users\\me\\.claude\\plans\\add-retries.md';

const planner: PlannerProgress = {
  streamTag: 'planner',
  phase: 'planning',
  planReady: true,
  steps: [
    { id: 'step-1', text: 'Wrap fetch', state: 'pending' },
    { id: 'step-2', text: 'Add tests', state: 'pending' },
  ],
};

function claudePlan(overrides: Partial<PlanConfirmPayload> = {}): PlanConfirmPayload {
  return {
    version: 1,
    requestId: 'req-plan',
    title: 'Add retries',
    message: '',
    markdown: '# Add retries\n\n## Steps\n1. Wrap fetch\n2. Add tests',
    planFilePath,
    confirmLabel: 'Approve plan',
    cancelLabel: 'Keep planning',
    steps: ['Wrap fetch', 'Add tests'],
    filesToChange: [],
    currentImplementation: '',
    risks: [],
    definitionOfDone: [],
    resolvedQuestions: [],
    ...overrides,
  };
}

describe('Claude Code plan file links', () => {
  let electron: { openClaudePlanFile: ReturnType<typeof vi.fn>; notifyAgentContinue: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    electron = { openClaudePlanFile: vi.fn(), notifyAgentContinue: vi.fn(async () => ({ ok: true })) };
    TestBed.configureTestingModule({
      imports: [PlannerChecklistComponent, PlanConfirmComponent],
      providers: [...lucideAppProviders, { provide: ElectronService, useValue: electron }],
    });
  });

  it('opens the plan file from the plan dock', () => {
    const fixture = TestBed.createComponent(PlannerChecklistComponent);
    fixture.componentRef.setInput('planner', planner);
    fixture.componentRef.setInput('live', true);
    fixture.componentRef.setInput('conversationId', 'c1');
    fixture.componentRef.setInput('planConfirm', claudePlan());
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    const link = host.querySelector<HTMLButtonElement>('.plan__open-file');
    expect(link?.textContent?.trim()).toBe('Open full plan');
    link!.click();
    expect(electron.openClaudePlanFile).toHaveBeenCalledWith(planFilePath);
    expect([...host.querySelectorAll('.plan__step-text')].map((s) => s.textContent?.trim())).toEqual([
      'Wrap fetch',
      'Add tests',
    ]);
  });

  it('shows only the Plan label in the header: no stage strip, and no second "Plan" from the title', () => {
    const fixture = TestBed.createComponent(PlannerChecklistComponent);
    fixture.componentRef.setInput('planner', planner);
    fixture.componentRef.setInput('live', true);
    fixture.componentRef.setInput('planConfirm', claudePlan({ title: 'Plan: Rust folder view' }));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;
    expect(host.querySelector('.plan__label')?.textContent?.trim()).toBe('Plan');
    expect(host.querySelector('.plan__title')?.textContent?.trim()).toBe('Rust folder view');
    expect(host.textContent).not.toContain('Discover');
    expect(host.textContent).not.toContain('Review');
  });

  it('has no plan file link for plans without one (ValkAde build plans)', () => {
    const fixture = TestBed.createComponent(PlannerChecklistComponent);
    fixture.componentRef.setInput('planner', planner);
    fixture.componentRef.setInput('planConfirm', claudePlan({ planFilePath: undefined }));
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('.plan__open-file')).toBeNull();
  });

  it('shows steps first in the standalone card, folds the full plan away, and opens the file', () => {
    const fixture = TestBed.createComponent(PlanConfirmComponent);
    fixture.componentRef.setInput('payload', claudePlan());
    fixture.componentRef.setInput('conversationId', 'c1');
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelectorAll('.pc__step')).toHaveLength(2);
    expect(host.querySelector('details.pc__full .pc__markdown')).toBeTruthy();
    host.querySelector<HTMLButtonElement>('.pc__open-file')!.click();
    expect(electron.openClaudePlanFile).toHaveBeenCalledWith(planFilePath);
  });

  it('shows the full plan directly when no steps could be parsed', () => {
    const fixture = TestBed.createComponent(PlanConfirmComponent);
    fixture.componentRef.setInput('payload', claudePlan({ steps: [], planFilePath: undefined }));
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('details.pc__full')).toBeNull();
    expect(host.querySelector('.pc__markdown')?.textContent).toContain('Wrap fetch');
    expect(host.querySelector('.pc__open-file')).toBeNull();
  });

  it('shows an Agent-mode task checklist as "Tasks" with no Plan stages or plan link', () => {
    const fixture = TestBed.createComponent(PlannerChecklistComponent);
    fixture.componentRef.setInput('planner', {
      streamTag: 'planner',
      kind: 'tasks',
      phase: 'executing',
      steps: [
        { id: 'task-1', text: 'Wrap fetch', state: 'complete' },
        { id: 'task-2', text: 'Add tests', state: 'running' },
      ],
    } satisfies PlannerProgress);
    fixture.componentRef.setInput('live', true);
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    expect(host.querySelector('.plan__label')?.textContent?.trim()).toBe('Tasks');
    expect(host.querySelector('.plan__status-text')?.textContent?.trim()).toBe('Working · 1 of 2 done');
    expect(host.querySelector('.plan__open-file')).toBeNull();
    expect(host.querySelectorAll('.plan__step')).toHaveLength(2);
  });

  it('sends the feedback with Keep planning, next to a single approve button', async () => {
    const fixture = TestBed.createComponent(PlannerChecklistComponent);
    fixture.componentRef.setInput('planner', planner);
    fixture.componentRef.setInput('live', true);
    fixture.componentRef.setInput('conversationId', 'c1');
    fixture.componentRef.setInput(
      'planConfirm',
      claudePlan({ feedbackPlaceholder: 'What should change?' }),
    );
    fixture.detectChanges();
    const host = fixture.nativeElement as HTMLElement;

    const buttons = [...host.querySelectorAll<HTMLButtonElement>('.plan__actions button')].map((b) => b.textContent?.trim());
    expect(buttons).toEqual(['Keep planning', 'Approve plan']);
    const box = host.querySelector<HTMLTextAreaElement>('.plan__feedback')!;
    box.value = 'Split step 2';
    box.dispatchEvent(new Event('input'));
    await fixture.componentInstance.onCancel();
    expect(electron.notifyAgentContinue).toHaveBeenCalledWith(
      'c1',
      'Split step 2',
      undefined,
      undefined,
      undefined,
      undefined,
      'cancel',
      'req-plan',
    );
  });

  it('approves from the standalone card with its one approve button', async () => {
    const fixture = TestBed.createComponent(PlanConfirmComponent);
    fixture.componentRef.setInput('payload', claudePlan({ feedbackPlaceholder: 'What should change?' }));
    fixture.componentRef.setInput('conversationId', 'c1');
    fixture.detectChanges();
    const buttons = [...(fixture.nativeElement as HTMLElement).querySelectorAll<HTMLButtonElement>('.pc__actions button')];
    expect(buttons.map((b) => b.textContent?.trim())).toEqual(['Keep planning', 'Approve plan']);
    buttons[1]!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(electron.notifyAgentContinue).toHaveBeenCalledWith(
      'c1',
      '',
      undefined,
      undefined,
      undefined,
      undefined,
      'confirm',
      'req-plan',
    );
  });
});
