/** Payload for SSE `agent_question` / plan-mode clarifying-questions HITL card. */

export interface QuestionOption {
  id: string;
  label: string;
  description?: string;
}

export interface QuestionPrompt {
  id: string;
  prompt: string;
  options: QuestionOption[];
  /** When true (default) the UI appends an "Other" free-text choice as the last option. */
  allowOther: boolean;
  /** Very short chip label shown above the question (Claude Code `header`, e.g. "Scope"). */
  header?: string;
  /** One helper line under the question. */
  hint?: string;
  /** Several options may be picked (checkboxes instead of radio buttons). */
  multiSelect?: boolean;
  /** Open questions with no options: a free-text box or a number field instead of choices. */
  inputKind?: 'text' | 'number';
  /** Placeholder for the answer box. */
  placeholder?: string;
  /** `number` questions: bounds, step, and the value the field starts at. */
  min?: number;
  max?: number;
  step?: number;
  defaultValue?: number;
}

export interface AgentQuestionPayload {
  version: 1;
  requestId: string;
  title: string;
  message: string;
  submitLabel: string;
  cancelLabel: string;
  questions: QuestionPrompt[];
  /** Build plan id linked to the preview tab. */
  planId?: string;
  /** Workspace-relative path to the build plan markdown file (preview tab). */
  buildPlanPath?: string;
  /** Questions may be skipped (left unanswered) and the rest still submitted. */
  allowSkip?: boolean;
}

/** One answer in the resolved question-card response: an option, several options, and/or own text. */
export interface QuestionAnswer {
  questionId: string;
  optionId?: string;
  /** Multi-select questions: every picked option. */
  optionIds?: string[];
  otherText?: string;
}
