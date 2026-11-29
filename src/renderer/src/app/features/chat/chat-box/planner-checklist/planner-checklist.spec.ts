import { describe, expect, it } from 'vitest';
import { planStatusText, type PlanStatusInput } from './planner-checklist-labels';

const base: PlanStatusInput = {
  phase: 'discovery',
  planReady: false,
  live: true,
  questionPending: false,
  approvalPending: false,
  completeCount: 0,
  totalSteps: 0,
};

describe('planStatusText', () => {
  it('describes each phase', () => {
    expect(planStatusText(base)).toBe('Exploring the workspace');
    expect(planStatusText({ ...base, phase: 'planning' })).toBe('Writing the plan');
    expect(planStatusText({ ...base, phase: 'executing', completeCount: 2, totalSteps: 5 })).toBe('Running · 2 of 5 done');
    expect(planStatusText({ ...base, phase: 'complete', totalSteps: 5 })).toBe('Done · 5 of 5 steps');
  });

  it('puts pending decisions first', () => {
    expect(planStatusText({ ...base, phase: 'planning', planReady: true, questionPending: true, questionCount: 3 })).toBe(
      'Answer 3 questions',
    );
    expect(planStatusText({ ...base, phase: 'planning', planReady: true, approvalPending: true })).toBe(
      'Waiting for your approval',
    );
  });

  it('reports a stopped plan on a finished turn', () => {
    expect(planStatusText({ ...base, phase: 'planning', live: false })).toBe('Stopped');
  });
});

describe('Claude Code task checklists', () => {
  const tasks: PlanStatusInput = { ...base, kind: 'tasks', phase: 'executing', totalSteps: 3 };

  it('report progress live and after the turn, never "Stopped"', () => {
    expect(planStatusText({ ...tasks, completeCount: 1 })).toBe('Working · 1 of 3 done');
    expect(planStatusText({ ...tasks, completeCount: 1, live: false })).toBe('1 of 3 done');
    expect(planStatusText({ ...tasks, completeCount: 3, live: false })).toBe('Done · 3 tasks');
    expect(planStatusText({ ...tasks, phase: 'complete', completeCount: 1, totalSteps: 1 })).toBe('Done · 1 task');
    expect(planStatusText({ ...tasks, phase: 'error', completeCount: 2 })).toBe('Failed · 2 of 3 done');
    expect(planStatusText({ ...tasks, totalSteps: 0, completeCount: 0 })).toBe('Working');
  });
});
