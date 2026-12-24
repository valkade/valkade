import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import type {
  AssistantAgentDetail,
  AssistantApprovalAnswer,
  AssistantLogEntry,
  AssistantMemories,
  AssistantResult,
  AssistantSnapshot,
} from '../../../shared';
import { AssistantHost } from '../../assistant/assistant-host';
import { assertAssistantRenderer } from '../assert-trusted-renderer';
import type { AgentQuestionAnswer } from './chat';

const MAX_MESSAGE_CHARS = 32_000;
const MAX_ID_CHARS = 200;
const MAX_PATH_CHARS = 4096;
const MAX_LOG_PAGE = 200;
const MAX_ANSWERS = 50;
const MAX_ANSWER_CHARS = 8000;
const MAX_MEMORY_CHARS = 600;

const UNTRUSTED: AssistantResult = { ok: false, error: 'Untrusted IPC sender' };
const INVALID: AssistantResult = { ok: false, error: 'Invalid request.' };

function trusted(event: IpcMainInvokeEvent): boolean {
  try {
    assertAssistantRenderer(event);
    return true;
  } catch {
    return false;
  }
}

/** `value` when it is a string with something in it, of at most `max` characters. */
function boundedString(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value : null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
}

function parseQuestionAnswers(raw: unknown): AgentQuestionAnswer[] | null {
  if (!Array.isArray(raw) || raw.length > MAX_ANSWERS) {
    return null;
  }
  const out: AgentQuestionAnswer[] = [];
  for (const item of raw) {
    const row = record(item);
    const questionId = boundedString(row['questionId'], MAX_ID_CHARS);
    const text = row['otherText'];
    if (!questionId || (typeof text === 'string' && text.length > MAX_ANSWER_CHARS)) {
      return null;
    }
    const optionId = boundedString(row['optionId'], MAX_ID_CHARS);
    const ids: unknown[] = Array.isArray(row['optionIds']) ? row['optionIds'].slice(0, MAX_ANSWERS) : [];
    const optionIds = ids.filter((id): id is string => boundedString(id, MAX_ID_CHARS) !== null);
    out.push({
      questionId,
      ...(optionId ? { optionId } : {}),
      ...(optionIds.length ? { optionIds } : {}),
      ...(typeof text === 'string' && text ? { otherText: text } : {}),
    });
  }
  return out;
}

export function parseApprovalAnswer(raw: unknown): AssistantApprovalAnswer | null {
  const row = record(raw);
  const conversationId = boundedString(row['conversationId'], MAX_ID_CHARS);
  const requestId = boundedString(row['requestId'], MAX_ID_CHARS);
  if (!conversationId || !requestId) {
    return null;
  }
  const base = { conversationId, requestId };
  const { kind, action } = row;
  if (kind === 'command') {
    return action === 'confirm' || action === 'confirm_session' || action === 'cancel'
      ? { ...base, kind, action }
      : null;
  }
  if (kind === 'delete' || kind === 'plan') {
    return action === 'confirm' || action === 'cancel' ? { ...base, kind, action } : null;
  }
  if (kind === 'question' && (action === 'submit' || action === 'cancel')) {
    const answers = parseQuestionAnswers(row['answers'] ?? []);
    return answers ? { ...base, kind, action, answers } : null;
  }
  return null;
}

/** The assistant window's channels; the conversation itself runs in {@link AssistantHost}. */
export function registerAssistantIpc(): void {
  const host = new AssistantHost();
  host.start();
  app.on('will-quit', () => host.saveBeforeQuit());

  ipcMain.handle('assistant-snapshot', (event): AssistantSnapshot | null =>
    trusted(event) ? host.currentSnapshot() : null,
  );

  ipcMain.handle('assistant-log', (event, limit: unknown, before: unknown): AssistantLogEntry[] => {
    if (!trusted(event) || typeof limit !== 'number' || !Number.isFinite(limit)) {
      return [];
    }
    return host.log(
      Math.min(MAX_LOG_PAGE, Math.max(1, Math.floor(limit))),
      boundedString(before, MAX_ID_CHARS) ?? undefined,
    );
  });

  ipcMain.handle('assistant-send', async (event, text: unknown, options: unknown): Promise<AssistantResult> => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    if (typeof text !== 'string') {
      return INVALID;
    }
    if (text.length > MAX_MESSAGE_CHARS) {
      return { ok: false, error: 'That message is too long.' };
    }
    return host.send(text, { spoken: record(options)['spoken'] === true });
  });

  ipcMain.handle('assistant-stop', async (event): Promise<AssistantResult> =>
    trusted(event) ? host.stop() : UNTRUSTED,
  );

  ipcMain.handle('assistant-set-project', (event, projectId: unknown): AssistantResult => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    if (projectId === null) {
      return host.setProject(null);
    }
    const id = boundedString(projectId, MAX_ID_CHARS);
    return id ? host.setProject(id) : INVALID;
  });

  ipcMain.handle('assistant-auto-run', async (event, on: unknown): Promise<AssistantResult> => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    return typeof on === 'boolean' ? host.setAutoRun(on) : INVALID;
  });

  ipcMain.handle('assistant-answer', async (event, raw: unknown): Promise<AssistantResult> => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    const answer = parseApprovalAnswer(raw);
    return answer ? host.answer(answer) : INVALID;
  });

  ipcMain.handle('assistant-memories', async (event): Promise<AssistantMemories> =>
    trusted(event) ? host.memory.list() : { ok: false, error: 'Untrusted IPC sender' },
  );

  ipcMain.handle('assistant-memory-edit', async (event, id: unknown, text: unknown): Promise<AssistantResult> => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    const memoryId = boundedString(id, MAX_ID_CHARS);
    const words = boundedString(text, MAX_MEMORY_CHARS);
    return memoryId && words ? host.memory.edit(memoryId, words) : INVALID;
  });

  ipcMain.handle('assistant-memory-remove', async (event, id: unknown): Promise<AssistantResult> => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    const memoryId = boundedString(id, MAX_ID_CHARS);
    return memoryId ? host.memory.remove(memoryId) : INVALID;
  });

  ipcMain.handle('assistant-memory-on', (event, on: unknown): AssistantResult => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    return typeof on === 'boolean' ? host.memory.setOn(on) : INVALID;
  });

  ipcMain.handle('assistant-agent', async (event, agentId: unknown): Promise<AssistantAgentDetail | null> => {
    const id = boundedString(agentId, MAX_ID_CHARS);
    return trusted(event) && id ? host.agent(id) : null;
  });

  ipcMain.handle('assistant-agent-stop', async (event, agentId: unknown): Promise<AssistantResult> => {
    if (!trusted(event)) {
      return UNTRUSTED;
    }
    const id = boundedString(agentId, MAX_ID_CHARS);
    return id ? host.stopAgent(id) : INVALID;
  });

  ipcMain.handle('assistant-agent-diff', async (event, agentId: unknown, relativePath: unknown): Promise<string> => {
    const id = boundedString(agentId, MAX_ID_CHARS);
    const file = boundedString(relativePath, MAX_PATH_CHARS);
    return trusted(event) && id && file ? host.agentDiff(id, file) : '';
  });

  ipcMain.handle('assistant-edit-diff', (event, turnId: unknown, relativePath: unknown): string => {
    const turn = boundedString(turnId, MAX_ID_CHARS);
    const file = boundedString(relativePath, MAX_PATH_CHARS);
    return trusted(event) && turn && file ? host.editDiff(turn, file) : '';
  });
}
