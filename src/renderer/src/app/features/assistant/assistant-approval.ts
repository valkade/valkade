import type {
  AssistantApproval,
  AssistantApprovalAnswer,
} from '@shared/types/assistant';
import {
  ACCEPT_COMMAND_KIND_DEFERRED_TOOL,
  isAdminElevationKind,
  type AcceptCommandPayload,
} from '@shared/types/accept-command';
import type { QuestionAnswer, QuestionPrompt } from '@shared/types/agent-question';
import type { DeleteConfirmEntry, DeleteConfirmPayload } from '@shared/types/delete-confirm';

/** How a question from an agent reads in the component: plain words, and buttons that name the action. */
export interface ApprovalText {
  question: string;
  /** Who asks, when it is not the assistant itself. */
  from: string;
  confirm: string;
  /** Command cards that can be remembered. */
  confirmSession: string;
  cancel: string;
  danger: boolean;
}

const COMMAND_QUESTIONS: Record<string, string> = {
  'run terminal command': 'Run this command?',
  'web search': 'Search the web for this?',
  'fetch url': 'Open this web page?',
  'grant administrator access': 'Allow administrator access?',
};

function asQuestion(title: string, fallback: string): string {
  const trimmed = title.trim().replace(/[.!:]+$/, '');
  if (!trimmed) return fallback;
  return COMMAND_QUESTIONS[trimmed.toLowerCase()] ?? (trimmed.endsWith('?') ? trimmed : `${trimmed}?`);
}

export function deleteEntries(payload: DeleteConfirmPayload): DeleteConfirmEntry[] {
  if (payload.entries?.length) return payload.entries;
  if (!payload.relativePath || payload.kind === undefined) return [];
  return [{ relativePath: payload.relativePath, kind: payload.kind, recursive: payload.recursive === true }];
}

function deleteQuestion(payload: DeleteConfirmPayload): string {
  const entries = deleteEntries(payload);
  if (entries.length > 1) return `Delete these ${entries.length} items?`;
  if (entries[0]?.kind !== 'directory') return 'Delete this file?';
  return entries[0].recursive ? 'Delete this folder and everything in it?' : 'Delete this empty folder?';
}

export function approvalText(approval: AssistantApproval): ApprovalText {
  const subagent =
    approval.kind === 'command' || approval.kind === 'delete' ? approval.payload.subagent?.name.trim() : '';
  // One of the assistant's agents comes under its own name twice.
  const names = [subagent, approval.fromTitle?.trim(), approval.fromProject?.trim()].filter(Boolean);
  const from = [...new Set(names)].join(', in ');
  const base = { from, confirmSession: '', danger: false };
  switch (approval.kind) {
    case 'command': {
      const p = approval.payload;
      const runs = p.kind === ACCEPT_COMMAND_KIND_DEFERRED_TOOL;
      return {
        ...base,
        question: asQuestion(p.title, 'Run this command?'),
        confirm: isAdminElevationKind(p.kind) ? 'Allow' : p.confirmLabel.trim() || 'Run',
        confirmSession: p.confirmSessionLabel?.trim() ?? '',
        cancel: runs ? 'Don’t run' : 'Don’t allow',
      };
    }
    case 'delete':
      return { ...base, question: deleteQuestion(approval.payload), confirm: 'Delete', cancel: 'Keep', danger: true };
    case 'plan':
      return { ...base, question: 'Start building this?', confirm: 'Start building', cancel: 'Not yet' };
    case 'question':
      return {
        ...base,
        question:
          approval.payload.questions.length === 1
            ? approval.payload.questions[0].prompt
            : approval.payload.title.trim() || 'A few questions',
        confirm: 'Send answers',
        cancel: 'Don’t answer',
      };
  }
}

export interface RiskText {
  level: 'low' | 'medium' | 'high' | 'unknown';
  label: string;
}

export function riskText(payload: AcceptCommandPayload): RiskText | null {
  if (payload.riskAssessmentStatus === 'failed') return { level: 'unknown', label: 'Risk unknown' };
  if (payload.riskAssessmentStatus !== 'ok' || !payload.riskLevel) return null;
  const label = { low: 'Low risk', medium: 'Medium risk', high: 'High risk' }[payload.riskLevel];
  return label ? { level: payload.riskLevel, label } : null;
}

/** "Working directory: `src`" → name and value; anything else is all name. */
export function detailParts(detail: string): { name: string; value: string } {
  const match = detail.trim().match(/^([^:`]+):\s*(.+)$/);
  if (!match) return { name: detail.trim(), value: '' };
  return { name: match[1].trim(), value: match[2].trim().replace(/^`|`$/g, '') };
}

/* ---- Questions with options --------------------------------------------- */

/** What the user has picked or written for one question. */
export interface QuestionDraft {
  optionIds: string[];
  text: string;
}

export type QuestionDrafts = Readonly<Record<string, QuestionDraft>>;

const EMPTY_DRAFT: QuestionDraft = { optionIds: [], text: '' };

export function initialDrafts(questions: readonly QuestionPrompt[]): QuestionDrafts {
  return Object.fromEntries(
    questions.map((q) => [
      q.id,
      q.inputKind === 'number' && q.defaultValue !== undefined
        ? { optionIds: [], text: String(q.defaultValue) }
        : EMPTY_DRAFT,
    ]),
  );
}

export function pickOption(drafts: QuestionDrafts, question: QuestionPrompt, optionId: string): QuestionDrafts {
  const current = drafts[question.id] ?? EMPTY_DRAFT;
  const picked = current.optionIds.includes(optionId);
  const next: QuestionDraft = question.multiSelect
    ? {
        ...current,
        optionIds: picked ? current.optionIds.filter((id) => id !== optionId) : [...current.optionIds, optionId],
      }
    : // One answer: an option replaces what was written, and the other way round.
      { optionIds: [optionId], text: '' };
  return { ...drafts, [question.id]: next };
}

export function writeAnswer(drafts: QuestionDrafts, question: QuestionPrompt, text: string): QuestionDrafts {
  const current = drafts[question.id] ?? EMPTY_DRAFT;
  const optionIds = question.multiSelect || !text.trim() ? current.optionIds : [];
  return { ...drafts, [question.id]: { optionIds, text } };
}

export function isAnswered(draft: QuestionDraft | undefined): boolean {
  return !!draft && (draft.optionIds.length > 0 || !!draft.text.trim());
}

/** One plain choice: its options are the buttons, and a press is the answer. */
export function isSingleChoice(approval: AssistantApproval): boolean {
  if (approval.kind !== 'question' || approval.payload.questions.length !== 1) return false;
  const [q] = approval.payload.questions;
  return !q.multiSelect && !q.inputKind && q.options.length > 0;
}

export function canSendAnswers(questions: readonly QuestionPrompt[], drafts: QuestionDrafts, allowSkip: boolean): boolean {
  const answered = questions.filter((q) => isAnswered(drafts[q.id])).length;
  return allowSkip ? answered > 0 : questions.length > 0 && answered === questions.length;
}

/** Answers in the shape the agent expects; questions left open are not sent. */
export function collectAnswers(questions: readonly QuestionPrompt[], drafts: QuestionDrafts): QuestionAnswer[] {
  return questions
    .filter((q) => isAnswered(drafts[q.id]))
    .map((q) => {
      const draft = drafts[q.id];
      const otherText = draft.text.trim() || undefined;
      if (q.multiSelect) return { questionId: q.id, optionIds: [...draft.optionIds], otherText };
      return { questionId: q.id, optionId: draft.optionIds[0], otherText };
    });
}

export function approvalAnswer(
  approval: AssistantApproval,
  action: 'confirm' | 'confirm_session' | 'cancel',
  answers: QuestionAnswer[] = [],
): AssistantApprovalAnswer {
  const target = { conversationId: approval.conversationId, requestId: approval.requestId };
  if (approval.kind === 'question') {
    return { ...target, kind: 'question', action: action === 'cancel' ? 'cancel' : 'submit', answers };
  }
  if (approval.kind === 'command') return { ...target, kind: 'command', action };
  return { ...target, kind: approval.kind, action: action === 'cancel' ? 'cancel' : 'confirm' };
}
