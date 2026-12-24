import type { AssistantApproval } from '@shared/types/assistant';
import type { QuestionPrompt } from '@shared/types/agent-question';
import { describe, expect, it } from 'vitest';
import {
  approvalAnswer,
  approvalText,
  canSendAnswers,
  collectAnswers,
  detailParts,
  initialDrafts,
  isSingleChoice,
  pickOption,
  riskText,
  writeAnswer,
} from './assistant-approval';

const target = { conversationId: 'c1', requestId: 'r1' };

function command(over: Record<string, unknown> = {}): AssistantApproval {
  return {
    ...target,
    kind: 'command',
    payload: {
      version: 1,
      requestId: 'r1',
      kind: 'deferred_tool',
      title: 'Run terminal command',
      message: '',
      confirmLabel: 'Run',
      cancelLabel: 'Cancel',
      commandText: 'npm test',
      details: [],
      ...over,
    },
  } as AssistantApproval;
}

function prompt(over: Partial<QuestionPrompt> = {}): QuestionPrompt {
  return {
    id: 'q1',
    prompt: 'Which one?',
    options: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ],
    allowOther: false,
    ...over,
  };
}

function question(...questions: QuestionPrompt[]): AssistantApproval {
  return {
    ...target,
    kind: 'question',
    payload: { version: 1, requestId: 'r1', title: '', message: '', submitLabel: '', cancelLabel: '', questions },
  };
}

describe('approvalText', () => {
  it('asks in plain words, with buttons that name the action', () => {
    expect(approvalText(command())).toMatchObject({ question: 'Run this command?', confirm: 'Run', cancel: 'Don’t run' });
    expect(
      approvalText(command({ kind: 'mcp_tool', title: 'Allow search', confirmLabel: 'Allow', confirmSessionLabel: 'Allow all' })),
    ).toMatchObject({ question: 'Allow search?', confirm: 'Allow', confirmSession: 'Allow all', cancel: 'Don’t allow' });
  });

  it('says when a folder goes with everything in it', () => {
    const remove = (payload: object): string =>
      approvalText({ ...target, kind: 'delete', payload: { version: 1, requestId: 'r1', ...payload } }).question;
    expect(remove({ relativePath: 'a.ts', kind: 'file', recursive: false })).toBe('Delete this file?');
    expect(remove({ relativePath: 'src', kind: 'directory', recursive: true })).toBe(
      'Delete this folder and everything in it?',
    );
    const entry = { relativePath: 'a', kind: 'file', recursive: false };
    expect(remove({ entries: [entry, { ...entry, relativePath: 'b' }] })).toBe('Delete these 2 items?');
  });

  it('names the conversation and the sub-agent that ask', () => {
    const asked = command({ subagent: { conversationId: 's', name: 'Reviewer' } });
    expect(approvalText({ ...asked, fromTitle: 'Fix login' }).from).toBe('Reviewer, in Fix login');
    expect(approvalText({ ...asked, fromTitle: 'Reviewer', fromProject: 'notes' }).from).toBe('Reviewer, in notes');
    expect(approvalText({ ...asked, fromTitle: 'Reviewer' }).from).toBe('Reviewer');
    expect(approvalText(command()).from).toBe('');
  });
});

it('keeps the risk assessment, also when it failed', () => {
  const risk = (over: Record<string, unknown>) => {
    const c = command(over);
    return c.kind === 'command' ? riskText(c.payload) : null;
  };
  expect(risk({ riskAssessmentStatus: 'ok', riskLevel: 'high' })).toEqual({ level: 'high', label: 'High risk' });
  expect(risk({ riskAssessmentStatus: 'failed' })).toEqual({ level: 'unknown', label: 'Risk unknown' });
  expect(risk({})).toBeNull();
});

it('splits a detail into its name and value', () => {
  expect(detailParts('Working directory: `C:/work`')).toEqual({ name: 'Working directory', value: 'C:/work' });
  expect(detailParts('Applies to this conversation only')).toEqual({
    name: 'Applies to this conversation only',
    value: '',
  });
});

describe('questions', () => {
  it('answers a single choice with its option', () => {
    const q = prompt();
    expect(isSingleChoice(question(q))).toBe(true);
    expect(isSingleChoice(question(prompt({ multiSelect: true })))).toBe(false);
    const drafts = pickOption({}, q, 'b');
    expect(approvalAnswer(question(q), 'confirm', collectAnswers([q], drafts))).toEqual({
      ...target,
      kind: 'question',
      action: 'submit',
      answers: [{ questionId: 'q1', optionId: 'b', otherText: undefined }],
    });
  });

  it('collects several picks and own words, and lets go of a pick', () => {
    const q = prompt({ multiSelect: true, allowOther: true });
    let drafts = pickOption(initialDrafts([q]), q, 'a');
    drafts = pickOption(drafts, q, 'b');
    drafts = pickOption(drafts, q, 'a');
    drafts = writeAnswer(drafts, q, ' also this ');
    expect(collectAnswers([q], drafts)).toEqual([{ questionId: 'q1', optionIds: ['b'], otherText: 'also this' }]);
  });

  it('own words replace a single pick', () => {
    const q = prompt({ allowOther: true });
    const drafts = writeAnswer(pickOption({}, q, 'a'), q, 'neither');
    expect(collectAnswers([q], drafts)).toEqual([{ questionId: 'q1', optionId: undefined, otherText: 'neither' }]);
  });

  it('needs every answer unless questions may be skipped', () => {
    const qs = [prompt(), prompt({ id: 'q2' })];
    const drafts = pickOption(initialDrafts(qs), qs[0], 'a');
    expect(canSendAnswers(qs, drafts, false)).toBe(false);
    expect(canSendAnswers(qs, drafts, true)).toBe(true);
    expect(canSendAnswers(qs, initialDrafts(qs), true)).toBe(false);
  });

  it('starts a number question at its default', () => {
    const q = prompt({ options: [], inputKind: 'number', defaultValue: 0 });
    expect(collectAnswers([q], initialDrafts([q]))).toEqual([{ questionId: 'q1', optionId: undefined, otherText: '0' }]);
  });
});
