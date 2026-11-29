/**
 * Plan dock progress (`planner_progress`) for Claude Code main turns.
 *
 * Plan mode: the dock shows Discover while Claude explores, the plan's steps (parsed from
 * `ExitPlanMode`) while it waits for approval, then live progress during the run. Other modes: the
 * dock is a plain task checklist that appears once a turn touches Claude Code's task list.
 *
 * Claude Code tracks work with `TaskCreate` / `TaskUpdate` / `TaskList`, and its task list lasts for
 * the whole session, so the tasks are remembered per conversation (and saved to disk, so a restart
 * keeps them): a later turn that updates task #2 still knows what #2 is. Tasks a turn touches replace
 * the parsed plan steps, since they are what the model is actually working through.
 */
import { readFileSync, promises as fs } from 'fs';
import path = require('path');
import type { ParsedAgentStreamPayload, PlannerProgress, PlannerStep, PlannerStepState } from '../shared';
import { PLANNER_STREAM_TAG } from '../shared';

interface TrackedTask {
  id: string;
  subject: string;
  state: PlannerStepState;
}

type PendingTaskCall =
  | { kind: 'create'; subject: string }
  | { kind: 'update'; taskId: string; status: string; subject: string }
  | { kind: 'list' };

/** `plan`: a Plan-mode turn (stages + approval). `tasks`: any other main turn (task checklist only). */
export type ClaudeCliPlanTrackerMode = 'plan' | 'tasks';

const TASK_STATE: Readonly<Record<string, PlannerStepState>> = {
  pending: 'pending',
  in_progress: 'running',
  completed: 'complete',
};

const TASK_STATUS_WORD: Readonly<Record<string, string>> = {
  pending: 'to do',
  in_progress: 'in progress',
  completed: 'done',
  deleted: 'removed',
};

/** Each conversation's Claude Code task list, kept across turns (the CLI session keeps it too). */
const sessionTasks = new Map<string, TrackedTask[]>();
/** Conversations whose task lists are kept on disk; the oldest drop off first. */
const MAX_STORED_CONVERSATIONS = 200;
/** JSON file the task lists are saved to (`null`: memory only, e.g. tests). */
let taskStoreFile: string | null = null;
let taskStoreLoaded = false;
let taskStoreWrite: Promise<void> = Promise.resolve();

/** Save task lists to `filePath` so they survive restarts (`null` keeps them in memory only). */
export function configureClaudeCliTaskStore(filePath: string | null): void {
  taskStoreFile = filePath;
  taskStoreLoaded = false;
  sessionTasks.clear();
}

function loadTaskStore(): void {
  if (taskStoreLoaded) {
    return;
  }
  taskStoreLoaded = true;
  if (!taskStoreFile) {
    return;
  }
  try {
    const raw = JSON.parse(readFileSync(taskStoreFile, 'utf-8')) as unknown;
    for (const [conversationId, list] of Object.entries(record(raw) ?? {})) {
      if (!Array.isArray(list)) {
        continue;
      }
      const tasks = list.flatMap((item): TrackedTask[] => {
        const t = record(item);
        const id = text(t?.['id']);
        const state = text(t?.['state']) as PlannerStepState;
        return id && ['pending', 'running', 'complete', 'error'].includes(state)
          ? [{ id, subject: text(t?.['subject']) || `Task ${id}`, state }]
          : [];
      });
      if (tasks.length > 0) {
        sessionTasks.set(conversationId, tasks);
      }
    }
  } catch {
    // No file yet, or an unreadable one: start empty.
  }
}

function saveTaskStore(): void {
  const file = taskStoreFile;
  if (!file) {
    return;
  }
  while (sessionTasks.size > MAX_STORED_CONVERSATIONS) {
    sessionTasks.delete(sessionTasks.keys().next().value!);
  }
  const body = JSON.stringify(Object.fromEntries(sessionTasks));
  taskStoreWrite = taskStoreWrite
    .then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, body, 'utf-8');
    })
    .catch((err) => console.warn('[claude-cli] Saving the task list failed:', err));
}

/** Test hook: wait for pending task-list writes. */
export function flushClaudeCliTaskStoreForTests(): Promise<void> {
  return taskStoreWrite;
}

/** Forget a conversation's remembered tasks (conversation deleted or rewound). */
export function clearClaudeCliSessionTasks(conversationId: string): void {
  loadTaskStore();
  if (sessionTasks.delete(conversationId)) {
    saveTaskStore();
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
}

/**
 * Pill detail for a Claude Code task tool call (`Wrap fetch`, `Wrap fetch → done`, `#3`), or null for
 * other tools. `subjectOf` names tasks created earlier, whose updates only carry the id.
 */
export function describeClaudeTaskCall(
  toolName: string,
  input: unknown,
  subjectOf: (taskId: string) => string | undefined = () => undefined,
): string | null {
  const rec = record(input) ?? {};
  const taskId = text(rec['taskId']);
  const named = text(rec['subject']) || (taskId ? (subjectOf(taskId) ?? `#${taskId}`) : '');
  switch (toolName) {
    case 'TaskCreate':
      return text(rec['subject']).slice(0, 140);
    case 'TaskUpdate': {
      const status = TASK_STATUS_WORD[text(rec['status'])];
      return (status && named ? `${named} → ${status}` : named).slice(0, 140);
    }
    case 'TaskGet':
      return named.slice(0, 140);
    case 'TaskList':
      return '';
    default:
      return null;
  }
}

export class ClaudeCliPlanTracker {
  private phase: PlannerProgress['phase'];
  private planReady = false;
  private planSteps: string[] = [];
  private readonly tasks = new Map<string, TrackedTask>();
  /** This turn created, updated, or listed tasks (only then does the task list show). */
  private touchedTasks = false;
  private readonly pendingCalls = new Map<string, PendingTaskCall>();

  private mode: ClaudeCliPlanTrackerMode;

  constructor(
    private readonly emit: (payload: ParsedAgentStreamPayload) => void,
    private readonly opts: { mode: ClaudeCliPlanTrackerMode; conversationId: string },
  ) {
    this.mode = opts.mode;
    this.phase = opts.mode === 'plan' ? 'discovery' : 'executing';
    loadTaskStore();
    const carried = sessionTasks.get(opts.conversationId) ?? [];
    // A finished list is history: the next piece of work starts a fresh one.
    if (!carried.every((t) => t.state === 'complete')) {
      for (const task of carried) {
        this.tasks.set(task.id, { ...task });
      }
    }
  }

  /** Subject of a task this conversation created (this turn or an earlier one). */
  subjectOf(taskId: string): string | undefined {
    return this.tasks.get(taskId)?.subject;
  }

  /** The turn started. Plan mode: Claude is exploring before it writes a plan. */
  begin(): void {
    if (this.mode === 'plan') {
      this.publish();
    }
  }

  /** Claude switched itself into plan mode (`EnterPlanMode`) mid-turn: the dock becomes a plan. */
  enterPlanMode(): void {
    this.mode = 'plan';
    this.phase = 'discovery';
    this.planReady = false;
    this.planSteps = [];
    this.touchedTasks = false;
    this.publish();
  }

  /** `ExitPlanMode` arrived with a plan awaiting the user's approval. */
  planProposed(steps: readonly string[]): void {
    this.phase = 'planning';
    this.planReady = true;
    this.planSteps = [...steps];
    this.publish();
  }

  /** The user approved the plan: Claude starts running it. */
  approved(): void {
    this.phase = 'executing';
    this.publish();
  }

  /** The user asked for changes: back to planning until the next `ExitPlanMode`. */
  revising(): void {
    this.phase = 'planning';
    this.planReady = false;
    this.publish();
  }

  /** Remember a task tool call so its result can be applied (ids come back in the result). */
  onToolUse(toolUseId: string, name: string, input: unknown): void {
    const rec = record(input) ?? {};
    if (name === 'TaskCreate') {
      this.pendingCalls.set(toolUseId, { kind: 'create', subject: text(rec['subject']) });
    } else if (name === 'TaskUpdate') {
      this.pendingCalls.set(toolUseId, {
        kind: 'update',
        taskId: text(rec['taskId']),
        status: text(rec['status']),
        subject: text(rec['subject']),
      });
    } else if (name === 'TaskList') {
      this.pendingCalls.set(toolUseId, { kind: 'list' });
    }
  }

  /**
   * Apply a finished task tool call. `structured` is the CLI's `tool_use_result` for that message
   * (`{ task: { id, subject } }`, `{ taskId, statusChange }`, `{ tasks: [...] }`); `resultText` is the
   * fallback (`Task #3 created successfully: …`).
   */
  onToolResult(toolUseId: string, structured: unknown, resultText: string, isError: boolean): void {
    const call = this.pendingCalls.get(toolUseId);
    if (!call) {
      return;
    }
    this.pendingCalls.delete(toolUseId);
    if (isError) {
      return;
    }
    const rec = record(structured);
    let changed = false;
    if (call.kind === 'create') {
      const task = record(rec?.['task']);
      const id = text(task?.['id']) || (/Task #(\w+)/.exec(resultText)?.[1] ?? '');
      if (id) {
        this.tasks.set(id, { id, subject: text(task?.['subject']) || call.subject || `Task ${id}`, state: 'pending' });
        changed = true;
      }
    } else if (call.kind === 'update') {
      const id = text(rec?.['taskId']) || call.taskId;
      const task = this.tasks.get(id);
      const status = text(record(rec?.['statusChange'])?.['to']) || call.status;
      if (task && status === 'deleted') {
        this.tasks.delete(id);
        changed = true;
      } else if (task) {
        const state = TASK_STATE[status];
        if (state && state !== task.state) {
          task.state = state;
          changed = true;
        }
        if (call.subject && call.subject !== task.subject) {
          task.subject = call.subject;
          changed = true;
        }
      }
    } else if (Array.isArray(rec?.['tasks'])) {
      this.tasks.clear();
      for (const raw of rec['tasks'] as unknown[]) {
        const t = record(raw);
        const id = text(t?.['id']);
        if (id) {
          this.tasks.set(id, {
            id,
            subject: text(t?.['subject']) || `Task ${id}`,
            state: TASK_STATE[text(t?.['status'])] ?? 'pending',
          });
        }
      }
      changed = true;
    }
    if (changed) {
      this.touchedTasks = true;
      sessionTasks.delete(this.opts.conversationId);
      sessionTasks.set(this.opts.conversationId, [...this.tasks.values()].map((t) => ({ ...t })));
      saveTaskStore();
      this.publish();
    }
  }

  /**
   * The turn ended. Plan mode: a run that started finishes (or fails); an unapproved plan stays in
   * planning. Task checklist: done once every task is, failed on error, otherwise left as it stands.
   */
  finish(outcome: 'completed' | 'aborted' | 'error'): void {
    if (outcome === 'aborted') {
      return;
    }
    if (this.mode === 'tasks') {
      if (!this.touchedTasks) {
        return;
      }
      const allDone = this.tasks.size > 0 && [...this.tasks.values()].every((t) => t.state === 'complete');
      if (outcome === 'error') {
        this.phase = 'error';
      } else if (allDone) {
        this.phase = 'complete';
      } else {
        return;
      }
      this.publish();
      return;
    }
    if (this.phase !== 'executing') {
      return;
    }
    this.phase = outcome === 'completed' ? 'complete' : 'error';
    this.publish();
  }

  private steps(): PlannerStep[] {
    if (this.touchedTasks && this.tasks.size > 0) {
      return [...this.tasks.values()].map((t) => ({ id: `task-${t.id}`, text: t.subject, state: t.state }));
    }
    const done = this.phase === 'complete';
    return this.planSteps.map((text, i) => ({ id: `step-${i + 1}`, text, state: done ? 'complete' : 'pending' }));
  }

  private publish(): void {
    const steps = this.steps();
    const active = steps.find((s) => s.state === 'running');
    this.emit({
      type: 'planner_progress',
      planner: {
        streamTag: PLANNER_STREAM_TAG,
        ...(this.mode === 'tasks' ? { kind: 'tasks' as const } : {}),
        phase: this.phase,
        planReady: this.planReady,
        steps,
        ...(active ? { activeStepId: active.id } : {}),
      },
    });
  }
}
