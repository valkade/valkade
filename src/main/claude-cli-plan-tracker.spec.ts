import { afterEach, describe, expect, it } from 'vitest';
import type { ParsedAgentStreamPayload, PlannerProgress } from '../shared';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import {
  ClaudeCliPlanTracker,
  clearClaudeCliSessionTasks,
  configureClaudeCliTaskStore,
  describeClaudeTaskCall,
  flushClaudeCliTaskStoreForTests,
} from './claude-cli-plan-tracker';

function lastPlanner(emitted: ParsedAgentStreamPayload[]): PlannerProgress {
  const last = [...emitted].reverse().find((e) => e.type === 'planner_progress');
  if (!last || last.type !== 'planner_progress') {
    throw new Error('no planner_progress emitted');
  }
  return last.planner;
}

describe('ClaudeCliPlanTracker', () => {
  afterEach(() => {
    clearClaudeCliSessionTasks('conv-plan');
    clearClaudeCliSessionTasks('conv-tasks');
  });

  it('walks discovery → planning → executing → complete with the parsed plan steps', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'plan', conversationId: 'conv-plan' });

    tracker.begin();
    expect(lastPlanner(emitted)).toMatchObject({ streamTag: 'planner', phase: 'discovery', steps: [] });

    tracker.planProposed(['Wrap fetch', 'Add tests']);
    expect(lastPlanner(emitted)).toMatchObject({
      phase: 'planning',
      planReady: true,
      steps: [
        { id: 'step-1', text: 'Wrap fetch', state: 'pending' },
        { id: 'step-2', text: 'Add tests', state: 'pending' },
      ],
    });

    tracker.approved();
    expect(lastPlanner(emitted).phase).toBe('executing');
    tracker.finish('completed');
    expect(lastPlanner(emitted)).toMatchObject({
      phase: 'complete',
      steps: [{ state: 'complete' }, { state: 'complete' }],
    });
  });

  it('replaces parsed steps with Claude Code tasks and follows their status', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'plan', conversationId: 'conv-plan' });
    tracker.planProposed(['Parsed step']);
    tracker.approved();

    tracker.onToolUse('tu-1', 'TaskCreate', { subject: 'Wrap fetch', description: 'x' });
    tracker.onToolResult('tu-1', { task: { id: '1', subject: 'Wrap fetch' } }, 'Task #1 created successfully: Wrap fetch', false);
    // Text fallback when the structured result is missing.
    tracker.onToolUse('tu-2', 'TaskCreate', { subject: 'Add tests' });
    tracker.onToolResult('tu-2', undefined, 'Task #2 created successfully: Add tests', false);
    tracker.onToolUse('tu-3', 'TaskUpdate', { taskId: '1', status: 'in_progress' });
    tracker.onToolResult('tu-3', { success: true, taskId: '1', statusChange: { from: 'pending', to: 'in_progress' } }, '', false);

    expect(lastPlanner(emitted)).toMatchObject({
      phase: 'executing',
      activeStepId: 'task-1',
      steps: [
        { id: 'task-1', text: 'Wrap fetch', state: 'running' },
        { id: 'task-2', text: 'Add tests', state: 'pending' },
      ],
    });

    tracker.onToolUse('tu-4', 'TaskUpdate', { taskId: '1', status: 'completed' });
    tracker.onToolResult('tu-4', { taskId: '1', statusChange: { to: 'completed' } }, '', false);
    tracker.onToolUse('tu-5', 'TaskUpdate', { taskId: '2', status: 'deleted' });
    tracker.onToolResult('tu-5', { taskId: '2' }, '', false);
    tracker.finish('completed');
    expect(lastPlanner(emitted)).toMatchObject({
      phase: 'complete',
      steps: [{ id: 'task-1', state: 'complete' }],
    });
  });

  it('ignores failed or unrelated tool results and leaves an unapproved plan in planning at the end', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'plan', conversationId: 'conv-plan' });
    tracker.planProposed(['A', 'B']);
    const count = emitted.length;

    tracker.onToolUse('tu-x', 'TaskCreate', { subject: 'Broken' });
    tracker.onToolResult('tu-x', undefined, 'error', true);
    tracker.onToolResult('tu-unknown', { task: { id: '9' } }, '', false);
    tracker.finish('completed');
    expect(emitted.length).toBe(count);

    tracker.revising();
    expect(lastPlanner(emitted)).toMatchObject({ phase: 'planning', planReady: false });
  });

  it('resyncs from a TaskList result and marks a failed run as error', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'plan', conversationId: 'conv-plan' });
    tracker.approved();
    tracker.onToolUse('tu-l', 'TaskList', {});
    tracker.onToolResult(
      'tu-l',
      { tasks: [{ id: '4', subject: 'Ship', status: 'completed' }, { id: '5', subject: 'Tell users', status: 'pending' }] },
      '',
      false,
    );
    expect(lastPlanner(emitted).steps).toEqual([
      { id: 'task-4', text: 'Ship', state: 'complete' },
      { id: 'task-5', text: 'Tell users', state: 'pending' },
    ]);
    tracker.finish('error');
    expect(lastPlanner(emitted).phase).toBe('error');
  });
});

describe('Claude Code task checklist outside Plan mode', () => {
  afterEach(() => {
    clearClaudeCliSessionTasks('conv-tasks');
  });

  const create = (tracker: ClaudeCliPlanTracker, toolId: string, id: string, subject: string): void => {
    tracker.onToolUse(toolId, 'TaskCreate', { subject });
    tracker.onToolResult(toolId, { task: { id, subject } }, '', false);
  };
  const update = (tracker: ClaudeCliPlanTracker, toolId: string, id: string, status: string): void => {
    tracker.onToolUse(toolId, 'TaskUpdate', { taskId: id, status });
    tracker.onToolResult(toolId, { taskId: id, statusChange: { to: status } }, '', false);
  };

  it('stays hidden until the turn touches tasks, then shows a "tasks" checklist', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'tasks', conversationId: 'conv-tasks' });
    tracker.begin();
    tracker.finish('completed');
    expect(emitted).toEqual([]);

    create(tracker, 'tu-1', '1', 'Wrap fetch');
    create(tracker, 'tu-2', '2', 'Add tests');
    update(tracker, 'tu-3', '1', 'in_progress');
    expect(lastPlanner(emitted)).toMatchObject({
      kind: 'tasks',
      phase: 'executing',
      activeStepId: 'task-1',
      steps: [
        { text: 'Wrap fetch', state: 'running' },
        { text: 'Add tests', state: 'pending' },
      ],
    });
    // Unfinished tasks at the end of a turn leave the checklist as it stands.
    const count = emitted.length;
    tracker.finish('completed');
    expect(emitted.length).toBe(count);
  });

  it('carries the task list into the next turn and names earlier tasks in pill details', () => {
    const first = new ClaudeCliPlanTracker(() => {}, { mode: 'tasks', conversationId: 'conv-tasks' });
    create(first, 'tu-1', '1', 'Wrap fetch');
    create(first, 'tu-2', '2', 'Add tests');

    const emitted: ParsedAgentStreamPayload[] = [];
    const next = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'plan', conversationId: 'conv-tasks' });
    expect(next.subjectOf('2')).toBe('Add tests');
    expect(describeClaudeTaskCall('TaskUpdate', { taskId: '2', status: 'completed' }, (id) => next.subjectOf(id))).toBe(
      'Add tests → done',
    );
    // Plan mode keeps showing the parsed steps until this turn touches the task list.
    next.planProposed(['Parsed step']);
    expect(lastPlanner(emitted).steps).toEqual([{ id: 'step-1', text: 'Parsed step', state: 'pending' }]);
    update(next, 'tu-3', '1', 'completed');
    update(next, 'tu-4', '2', 'completed');
    expect(lastPlanner(emitted).steps.map((s) => s.state)).toEqual(['complete', 'complete']);

    // A finished list is history: the next turn starts with an empty one.
    const after = new ClaudeCliPlanTracker(() => {}, { mode: 'tasks', conversationId: 'conv-tasks' });
    expect(after.subjectOf('1')).toBeUndefined();
  });

  it('marks the checklist done when every task is, and failed when the turn errors', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'tasks', conversationId: 'conv-tasks' });
    create(tracker, 'tu-1', '1', 'Ship');
    update(tracker, 'tu-2', '1', 'completed');
    tracker.finish('completed');
    expect(lastPlanner(emitted)).toMatchObject({ kind: 'tasks', phase: 'complete' });

    const failing = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'tasks', conversationId: 'conv-other' });
    create(failing, 'tu-1', '7', 'Try');
    failing.finish('error');
    expect(lastPlanner(emitted)).toMatchObject({ kind: 'tasks', phase: 'error' });
    clearClaudeCliSessionTasks('conv-other');
  });

  it('describes task tool calls for pills', () => {
    expect(describeClaudeTaskCall('TaskCreate', { subject: 'Wrap fetch', description: 'long text' })).toBe('Wrap fetch');
    expect(describeClaudeTaskCall('TaskUpdate', { taskId: '3', status: 'in_progress' })).toBe('#3 → in progress');
    expect(describeClaudeTaskCall('TaskUpdate', { taskId: '3', status: 'deleted' })).toBe('#3 → removed');
    expect(describeClaudeTaskCall('TaskUpdate', { taskId: '3', subject: 'Renamed' })).toBe('Renamed');
    expect(describeClaudeTaskCall('TaskGet', { taskId: '3' }, () => 'Ship')).toBe('Ship');
    expect(describeClaudeTaskCall('TaskList', {})).toBe('');
    expect(describeClaudeTaskCall('Read', { file_path: 'a.ts' })).toBeNull();
  });
});

describe('Claude Code task lists across restarts and mid-turn plan mode', () => {
  afterEach(() => {
    configureClaudeCliTaskStore(null);
  });

  it('saves task lists to disk and reads them back after a restart', async () => {
    const file = path.join(await fs.mkdtemp(path.join(tmpdir(), 'valkade-tasks-')), 'claude-cli-tasks.json');
    configureClaudeCliTaskStore(file);
    const tracker = new ClaudeCliPlanTracker(() => {}, { mode: 'tasks', conversationId: 'conv-disk' });
    tracker.onToolUse('tu-1', 'TaskCreate', { subject: 'Wrap fetch' });
    tracker.onToolResult('tu-1', { task: { id: '1', subject: 'Wrap fetch' } }, '', false);
    await flushClaudeCliTaskStoreForTests();
    expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({
      'conv-disk': [{ id: '1', subject: 'Wrap fetch', state: 'pending' }],
    });

    // "Restart": a fresh store reads the file.
    configureClaudeCliTaskStore(file);
    const next = new ClaudeCliPlanTracker(() => {}, { mode: 'tasks', conversationId: 'conv-disk' });
    expect(next.subjectOf('1')).toBe('Wrap fetch');

    clearClaudeCliSessionTasks('conv-disk');
    await flushClaudeCliTaskStoreForTests();
    expect(JSON.parse(await fs.readFile(file, 'utf-8'))).toEqual({});
  });

  it('becomes a plan when Claude enters plan mode during an Agent turn', () => {
    const emitted: ParsedAgentStreamPayload[] = [];
    const tracker = new ClaudeCliPlanTracker((p) => emitted.push(p), { mode: 'tasks', conversationId: 'conv-enter' });
    tracker.enterPlanMode();
    expect(lastPlanner(emitted)).toEqual({ streamTag: 'planner', phase: 'discovery', planReady: false, steps: [] });
    tracker.planProposed(['A', 'B']);
    tracker.approved();
    tracker.finish('completed');
    expect(lastPlanner(emitted)).toMatchObject({ phase: 'complete', steps: [{ state: 'complete' }, { state: 'complete' }] });
  });
});
