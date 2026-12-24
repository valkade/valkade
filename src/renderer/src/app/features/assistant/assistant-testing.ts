/** Fakes shared by the assistant window's specs. */
import { signal } from '@angular/core';
import {
  ASSISTANT_AGENT_ID,
  ASSISTANT_CONVERSATION_ID,
  type AssistantAgent,
  type AssistantAgentDetail,
  type AssistantAgentExchange,
  type AssistantLogEntry,
  type AssistantMemories,
  type AssistantResult,
  type AssistantShown,
  type AssistantSnapshot,
} from '@shared/types/assistant';
import { Subject } from 'rxjs';
import type { AssistantVoiceState } from './assistant-voice.service';

export function snapshot(over: Partial<AssistantSnapshot> = {}): AssistantSnapshot {
  return {
    revision: 1,
    phase: 'idle',
    activity: '',
    turnId: null,
    lastYou: '',
    reply: '',
    error: null,
    shown: [],
    project: { id: 'p1', name: 'weather' },
    projects: [
      { id: 'p1', name: 'weather' },
      { id: 'p2', name: 'notes' },
    ],
    approval: null,
    approvalCount: 0,
    autoRun: false,
    agents: [],
    exchanges: [],
    otherAgents: 0,
    mainWindow: 'open',
    ...over,
  };
}

export function reply(turnId: string, markdown = '# Plan\n\nLong text'): AssistantShown {
  return { kind: 'reply', id: `${turnId}:reply`, title: `Reply ${turnId}`, turnId, markdown };
}

export function edits(turnId: string, paths = ['src/a.ts', 'src/b.ts']): Extract<AssistantShown, { kind: 'edits' }> {
  return {
    kind: 'edits',
    id: `${turnId}:edits`,
    title: `Changed ${turnId}`,
    turnId,
    files: paths.map((relativePath) => ({ relativePath, additions: 2, deletions: 1 })),
  };
}

export function agent(id: string, over: Partial<AssistantAgent> = {}): AssistantAgent {
  return {
    id,
    name: `Agent ${id}`,
    kind: 'solo',
    leadId: null,
    state: 'working',
    activity: '',
    project: { id: 'p1', name: 'weather' },
    startedAt: '2026-12-22T09:14:00.000Z',
    endedAt: null,
    version: 1,
    ...over,
  };
}

/** A lead `l` with the members `m1` and `m2`. */
export function team(over: Partial<AssistantAgent> = {}): AssistantAgent[] {
  return [
    agent('l', { kind: 'lead', ...over }),
    agent('m1', { kind: 'member', leadId: 'l', ...over }),
    agent('m2', { kind: 'member', leadId: 'l', ...over }),
  ];
}

export function exchange(id: string, over: Partial<AssistantAgentExchange> = {}): AssistantAgentExchange {
  return { id, at: '2026-12-22T09:14:00.000Z', from: ASSISTANT_AGENT_ID, to: 'a', kind: 'task', ...over };
}

export function agentDetail(of: AssistantAgent, over: Partial<AssistantAgentDetail> = {}): AssistantAgentDetail {
  const task = { ...exchange(`${of.id}:task`, { to: of.id }), text: `Task of ${of.id}` };
  return { agent: of, exchanges: [task], writing: '', files: [], ...over };
}

export function moment(id: string, over: Partial<AssistantLogEntry> = {}): AssistantLogEntry {
  return { id, at: '2026-12-22T09:14:00.000Z', who: 'assistant', text: `Text of ${id}`, turnId: '', ...over };
}

export function commandApproval(over: Record<string, unknown> = {}): NonNullable<AssistantSnapshot['approval']> {
  return {
    conversationId: ASSISTANT_CONVERSATION_ID,
    requestId: 'r1',
    kind: 'command',
    payload: {
      version: 1,
      requestId: 'r1',
      kind: 'deferred_tool',
      title: 'Run terminal command',
      message: 'Run a shell command in the workspace.',
      confirmLabel: 'Run',
      cancelLabel: 'Cancel',
      commandText: 'npm run build',
      details: ['Working directory: `.`'],
      riskAssessmentStatus: 'ok',
      riskLevel: 'medium',
      riskDescription: 'Writes to dist.',
    },
    ...over,
  } as NonNullable<AssistantSnapshot['approval']>;
}

export interface Call {
  name: string;
  args: unknown[];
}

/** Stands in for ElectronService: records calls and lets a spec push from main. */
export function fakeElectron() {
  const calls: Call[] = [];
  let push: (s: AssistantSnapshot) => void = () => {};
  let entry: (e: AssistantLogEntry) => void = () => {};
  const record =
    <T>(name: string, result: () => T) =>
    (...args: unknown[]): T => {
      calls.push({ name, args });
      return result();
    };
  const fake = {
    calls,
    named: (name: string) => calls.filter((c) => c.name === name).map((c) => c.args),
    push: (s: AssistantSnapshot) => push(s),
    entry: (e: AssistantLogEntry) => entry(e),
    result: { ok: true } as { ok: true } | { ok: false; error: string },
    first: null as AssistantSnapshot | null,
    log: [] as AssistantLogEntry[],
    diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-old\n+new\n',
    config$: new Subject<never>(),
    themes$: new Subject<never>(),
    themeLibrary$: new Subject<never>(),
    themePreview$: new Subject<never>(),
    appCloseConfirmRequest$: new Subject<{ runningAgents: number }>(),
    loadConfig: () => Promise.resolve({}),
    voiceClaimedElsewhere$: new Subject<void>(),
    claimVoice: record('claimVoice', () => undefined),
    windowIsMaximized: () => Promise.resolve(false),
    windowMinimize: record('minimize', () => undefined),
    windowToggleMaximize: record('maximize', () => undefined),
    windowClose: record('close', () => undefined),
    openMainWindow: record('openMain', () => undefined),
    answerAppCloseConfirm: record('answerClose', () => undefined),
    assistantSnapshot: (): Promise<AssistantSnapshot | null> => Promise.resolve(fake.first),
    assistantLog: record('log', (): Promise<AssistantLogEntry[]> => Promise.resolve(fake.log)),
    assistantSend: record('send', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantStop: record('stop', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantSetProject: record('project', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantSetAutoRun: record('autoRun', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantAnswer: record('answer', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantEditDiff: record('diff', (): Promise<string> => Promise.resolve(fake.diff)),
    details: {} as Record<string, AssistantAgentDetail>,
    assistantAgent: (id: string): Promise<AssistantAgentDetail | null> => Promise.resolve(fake.details[id] ?? null),
    assistantAgentStop: record('agentStop', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantAgentDiff: record('agentDiff', (): Promise<string> => Promise.resolve(fake.diff)),
    memories: { ok: true, on: true, items: [] } as AssistantMemories,
    assistantMemories: record('memories', (): Promise<AssistantMemories> => Promise.resolve(fake.memories)),
    assistantMemoryEdit: record('memoryEdit', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantMemoryRemove: record('memoryRemove', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    assistantMemoryOn: record('memoryOn', (): Promise<AssistantResult> => Promise.resolve(fake.result)),
    onAssistantChanged: (callback: (s: AssistantSnapshot) => void) => {
      push = callback;
      return () => (push = () => {});
    },
    onAssistantLogEntry: (callback: (e: AssistantLogEntry) => void) => {
      entry = callback;
      return () => (entry = () => {});
    },
  };
  return fake;
}

/** Stands in for AssistantVoiceService. */
export function fakeVoice() {
  const calls: Call[] = [];
  const voice = {
    calls,
    named: (name: string) => calls.filter((c) => c.name === name).map((c) => c.args),
    state: signal<AssistantVoiceState>('off'),
    problem: signal<string | null>(null),
    onUtterance: null as ((text: string) => void) | null,
    onInterrupt: null as (() => void) | null,
    start: async () => voice.state.set('listening'),
    stop: () => voice.state.set('off'),
    followReply: (...args: unknown[]) => void calls.push({ name: 'follow', args }),
    stopSpeaking: () => void calls.push({ name: 'silence', args: [] }),
    level: () => 0,
    speaker: () => null as 'you' | 'assistant' | null,
  };
  return voice;
}
