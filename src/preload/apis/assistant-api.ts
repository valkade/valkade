import type { PreloadIpc } from '../preload-ipc';
import type {
  AssistantAgentDetail,
  AssistantApprovalAnswer,
  AssistantLogEntry,
  AssistantMemories,
  AssistantResult,
  AssistantSendOptions,
  AssistantSnapshot,
} from '../../shared/types/assistant';

/** The durable assistant (its own window; the conversation itself runs in Electron main). */
export const createAssistantApi = (ipcRenderer: PreloadIpc) => ({
  /** Open (or focus) the assistant window. */
  openAssistantWindow: () => ipcRenderer.send('open-assistant-window'),
  /** From the assistant window: show, reveal or reopen the main window. */
  openMainWindow: () => ipcRenderer.send('open-main-window'),
  assistantSnapshot: () => ipcRenderer.invoke('assistant-snapshot') as Promise<AssistantSnapshot | null>,
  /** Newest `limit` entries before entry id `before` (or the newest of all), oldest first. */
  assistantLog: (limit: number, before?: string) =>
    ipcRenderer.invoke('assistant-log', limit, before) as Promise<AssistantLogEntry[]>,
  assistantSend: (text: string, options: AssistantSendOptions) =>
    ipcRenderer.invoke('assistant-send', text, options) as Promise<AssistantResult>,
  assistantStop: () => ipcRenderer.invoke('assistant-stop') as Promise<AssistantResult>,
  assistantSetProject: (projectId: string | null) =>
    ipcRenderer.invoke('assistant-set-project', projectId) as Promise<AssistantResult>,
  /** Also applies to a turn that is running. */
  assistantSetAutoRun: (on: boolean) => ipcRenderer.invoke('assistant-auto-run', on) as Promise<AssistantResult>,
  assistantAnswer: (answer: AssistantApprovalAnswer) =>
    ipcRenderer.invoke('assistant-answer', answer) as Promise<AssistantResult>,
  /** Unified diff of one file a turn changed; empty when it is no longer available. */
  assistantEditDiff: (turnId: string, relativePath: string) =>
    ipcRenderer.invoke('assistant-edit-diff', turnId, relativePath) as Promise<string>,
  /** One agent with every word sent to and by it; null when it is not known (any more). */
  assistantAgent: (agentId: string) =>
    ipcRenderer.invoke('assistant-agent', agentId) as Promise<AssistantAgentDetail | null>,
  /** Stops an agent; a lead's whole team with it. */
  assistantAgentStop: (agentId: string) =>
    ipcRenderer.invoke('assistant-agent-stop', agentId) as Promise<AssistantResult>,
  /** Unified diff of one file an agent changed; empty when it is no longer available. */
  assistantAgentDiff: (agentId: string, relativePath: string) =>
    ipcRenderer.invoke('assistant-agent-diff', agentId, relativePath) as Promise<string>,
  /** What the assistant remembers, and whether memory is on. */
  assistantMemories: () => ipcRenderer.invoke('assistant-memories') as Promise<AssistantMemories>,
  assistantMemoryEdit: (id: string, text: string) =>
    ipcRenderer.invoke('assistant-memory-edit', id, text) as Promise<AssistantResult>,
  assistantMemoryRemove: (id: string) => ipcRenderer.invoke('assistant-memory-remove', id) as Promise<AssistantResult>,
  assistantMemoryOn: (on: boolean) => ipcRenderer.invoke('assistant-memory-on', on) as Promise<AssistantResult>,
  onAssistantChanged: (callback: (event: unknown, snapshot: AssistantSnapshot) => void) =>
    ipcRenderer.on('assistant-changed', callback),
  offAssistantChanged: (callback: (event: unknown, snapshot: AssistantSnapshot) => void) =>
    ipcRenderer.removeListener('assistant-changed', callback),
  onAssistantLogEntry: (callback: (event: unknown, entry: AssistantLogEntry) => void) =>
    ipcRenderer.on('assistant-log-entry', callback),
  offAssistantLogEntry: (callback: (event: unknown, entry: AssistantLogEntry) => void) =>
    ipcRenderer.removeListener('assistant-log-entry', callback),
});
