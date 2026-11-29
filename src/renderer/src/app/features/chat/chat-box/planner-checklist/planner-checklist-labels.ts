import type { PlannerProgress } from '@shared/index';

export interface PlanStatusInput {
  phase: PlannerProgress['phase'];
  /** `tasks`: a Claude Code task checklist (a finished turn is not "stopped"). */
  kind?: PlannerProgress['kind'];
  planReady: boolean;
  /** The turn is still streaming (a finished turn left in a non-terminal phase was stopped). */
  live: boolean;
  questionPending: boolean;
  approvalPending: boolean;
  questionCount?: number;
  completeCount: number;
  totalSteps: number;
}

/** True when a finished turn never reached a terminal phase (stopped, cancelled, or paused to clarify). */
export function planStopped(input: Pick<PlanStatusInput, 'phase' | 'live' | 'kind'>): boolean {
  return input.kind !== 'tasks' && !input.live && input.phase !== 'complete' && input.phase !== 'error';
}

/** One-line "what is happening now" for the panel header. */
export function planStatusText(input: PlanStatusInput): string {
  if (input.kind === 'tasks') {
    return taskChecklistStatusText(input);
  }
  if (planStopped(input)) {
    return 'Stopped';
  }
  if (input.questionPending) {
    const n = input.questionCount ?? 0;
    return n === 1 ? 'Answer 1 question' : n > 1 ? `Answer ${n} questions` : 'Answer the questions';
  }
  if (input.approvalPending) {
    return 'Waiting for your approval';
  }
  switch (input.phase) {
    case 'discovery':
      return 'Exploring the workspace';
    case 'planning':
      return input.planReady ? 'Ready for review' : 'Writing the plan';
    case 'executing':
      return input.totalSteps > 0 ? `Running · ${input.completeCount} of ${input.totalSteps} done` : 'Running';
    case 'complete':
      return input.totalSteps > 0 ? `Done · ${input.totalSteps} of ${input.totalSteps} steps` : 'Done';
    case 'error':
      return input.totalSteps > 0 ? `Failed · ${input.completeCount} of ${input.totalSteps} done` : 'Failed';
    default:
      return '';
  }
}

/** Header for a Claude Code task checklist: how far along the list is, live or after the turn. */
function taskChecklistStatusText(input: PlanStatusInput): string {
  const { completeCount: done, totalSteps: total } = input;
  if (input.phase === 'error') {
    return total > 0 ? `Failed · ${done} of ${total} done` : 'Failed';
  }
  if (total > 0 && done === total) {
    return total === 1 ? 'Done · 1 task' : `Done · ${total} tasks`;
  }
  if (input.live) {
    return total > 0 ? `Working · ${done} of ${total} done` : 'Working';
  }
  return total > 0 ? `${done} of ${total} done` : '';
}
