/**
 * Bridges Angular to `window.electronAPI`: IPC invokes, and RxJS streams for push events from main.
 * Runs listener setup once in the constructor; all methods no-op or resolve empty when not in Electron.
 */
import type { BrowserApi } from '../../../../preload/apis/browser-api';
import { Injectable, NgZone } from '@angular/core';
import type { ScreenshotAssetStatus, ScreenshotStorageStats } from '@shared/screenshot-retention';
import type { ClaudeTtySessionInfo, ClaudeTtyStateEvent } from '@shared/claude-tty-ipc';
import type {
  LspEditorFeature,
  LspEditorFeatureResponse,
  LspFileRenameIpc,
  LspWireLocation,
  LspWireTextEdit,
} from '@shared/lsp-editor-features';
import {
  createDefaultTutorialProgress,
  type TutorialClaimResult,
  type TutorialSnapshot,
  type TutorialTransition,
  type TutorialTransitionResult,
  type TutorialWindow,
} from '@shared/types/tutorial';
import { Observable, Subject, BehaviorSubject } from 'rxjs';
import { mergeStreamBatchQueue, type StreamBatchItem } from './stream-batch';
import type {
  AcceptCommandPayload,
  AppConfig,
  ChatStructuredContentPart,
  Conversation,
  ConversationComposerState,
  ConversationMeta,
  ConversationTurnSettings,
  DeleteConfirmPayload,
  FileEntry,
  HealthLogRecord,
  HealthMetricsSnapshot,
  HealthMonitorConfig,
  RuntimeHealthSnapshot,
  CudaGpuDevice,
  LspDashboardStatus,
  LlamaServerLifecycleEvent,
  LlamaServerOutputEvent,
  LlamaServerProcessExitEvent,
  LlamaServerStartResult,
  LlamaServerConsoleSnapshot,
  LlamaServerStatusResult,
  EmbeddingsStatusResult,
  GgufProfile,
  GpuVramCardUsage,
  LlamaFlagCatalog,
  LlamacppManagedListModelsResult,
  OpenRouterListModelsResult,
  AnthropicListModelsResult,
  AnthropicSetModelResult,
  AnthropicStatus,
  ClaudeCliMutationResult,
  ClaudeCliSettings,
  ClaudeCliStatus,
  ClaudeCliStatusResult,
  ClaudeCliUpdateState,
  ChatTemplateReasoningCaps,
  LlmSourcePingResult,
  LmStudioListModelsResult,
  LmStudioLoadOptions,
  OpenAiCompatEndpoint,
  OpenAiCompatListResult,
  OpenAiCompatTestResult,
  LmStudioMutationResult,
  LlmStatus,
  MenuFileCommand,
  McpHostStatus,
  ModelManagerHfDetailsResult,
  ModelManagerHfFilesResult,
  ModelManagerHfSearchResult,
  ModelManagerListModelsResult,
  ModelManagerMutationResult,
  ModelManagerDownloadHfResult,
  SecretStorageMode,
  HfDownloadId,
  HfDownloadProgressEvent,
  HfDownloadSnapshot,
  MaybeAutoTitleResult,
  PlanConfirmPayload,
  AgentQuestionPayload,
  ThemeProposalPayload,
  PlannerProgress,
  BuildPlanChunkPayload,
  BuildPlanOpenPayload,
  BuildPlanStreamEndPayload,
  PythonInterpreterListItem,
  SubagentResultsReadyEvent,
  SubagentStartedEvent,
  SystemFontInfo,
  TtsProvider,
  TtsStreamPacket,
  Workspace,
  WorkspaceContextSyncExtras,
  AppendConversationFileJournalRequest,
  ConversationFileJournalEntry,
  RestoreConversationTimelineRequest,
  RestoreConversationTimelineResult,
  ResetTurnFilesRequest,
  ResetTurnFilesResult,
  TurnEditedFile,
  TurnEditedFileRow,
  TurnFileDiffResult,
  WorkspaceFileWriteOptions,
  WorkspaceFilesChangedMessage,
  WorkspaceOpenTabsState,
  EnsureWorkspaceChecksResult,
  EnsureWorkspaceSystemPromptResult,
} from '@shared/index';
import { getDefaultContextCompression, isThemeProposalPayload, SecretValue } from '@shared/index';
import {
  DEFAULT_THEME_ID,
  type ValkAdeThemeDocument,
  type ThemeAssetPickResult,
  type ThemeExportResult,
  type ThemeImportResult,
  type ThemeMode,
  type ThemeMutationResult,
  type ThemeSaveResult,
} from '@shared/theme';

/** Shape returned when `window.electronAPI` is unavailable (e.g. browser preview outside Electron). */
const FALLBACK_APP_CONFIG: AppConfig = {
  currentWorkspaceId: null,
  defaultHomePageOnStart: false,
  workspaces: [],
  themeId: DEFAULT_THEME_ID,
  activeLlmModelId: 'default-lmstudio',
  llmProviders: [],
  audioTranscription: {
    provider: 'whisper',
    baseUrl: '',
    model: 'small',
    apiKey: SecretValue.of(''),
  },
  workspaceTools: {
    editToolsMode: 'standard',
    maxFileReadLines: 400,
    maxSearchResults: 40,
    enforceToolLimits: false,
    defaultWorkspaceEncoding: 'utf-8',
    defaultWorkspaceNewline: 'lf',
    allowStagingOverlayCommands: false,
    exposeAllWorkspaceFiles: false,
    allowWebAccess: false,
    allowBrowserControl: false,
    searxngBaseUrl: '',
    webSearchProvider: 'auto',
    extraUserPath: '',
    enableAgentFormatters: false,
  },
  mcpServers: [],
  contextCompression: getDefaultContextCompression(),
  healthMonitor: {
    logLevel: 'info',
    metricsEnabled: false,
  },
  modelManager: {
    customModelsDir: '',
    huggingFaceToken: SecretValue.of(''),
  },
  chatSidebarWidthPercent: 1 / 3,
  chatSidebarCollapsed: false,
  chatExpandedToMainPanel: false,
};

export interface ChunkMessage {
  conversationId: string;
  delta: string;
  streamTag?: string;
}

/** Read-tool output mirrored from the backend (not part of the saved assistant reply). */
export interface ToolReadChunkMessage {
  conversationId: string;
  delta: string;
  /** Tool status row the read body belongs to; absent from older backends. */
  statusId?: string;
}

export interface ToolExecChunkMessage {
  conversationId: string;
  delta: string;
  streamTag?: string;
  label?: string;
}

export interface ToolExecCompleteMessage {
  conversationId: string;
  streamTag?: string;
  label?: string;
  exitCode?: number | null;
  outputExcerpt?: string;
  outcome?: 'passed' | 'failed';
}

export interface BackgroundCommandOpenMessage {
  conversationId: string;
  commandId: string;
  commandText: string;
  cwdLabel: string;
  label: string;
  streamTag: string;
}

export type ChatStreamOutcome = 'completed' | 'aborted' | 'error';

export interface DoneMessage {
  conversationId: string;
  /** Aligns with Python history commit (COMPLETED-only); default completed when omitted. */
  outcome: ChatStreamOutcome;
  /** Files the turn wrote, snapshotted by main at stream end (empty when none). */
  editedFiles: TurnEditedFile[];
  /** The finished turn's user message id; empty when main did not know it. */
  userMessageId: string;
}

export interface LlmStatusMessage {
  conversationId: string;
  status: LlmStatus;
}

/** OpenAI-compatible usage from the backend (LangChain ``usage_metadata`` / SDK ``usage``). */
export interface LlmTokenUsageMessage {
  conversationId: string;
  inputTokens: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Decode time of this request in ms (first streamed token -> model end), when measured. */
  generationMs?: number;
}

export interface ContextCompressedMessage {
  conversationId: string;
  tokensBefore: number;
  tokensAfter: number;
  toolMessagesCompacted: number;
  toolRoundsDropped: number;
}

/** The workspace and conversation the app's main window has open. */
export interface MainWindowView {
  workspaceId: string | null;
  conversationId: string | null;
  /** Bumped when the main window creates, saves, renames or deletes a conversation. */
  conversationsRevision: number;
  /**
   * Its composer mode, Auto Run and Admin (model and effort are config, which tabs already get).
   * `admin` belongs to the composer's own `conversationId`, which can trail the view's.
   */
  composer: { mode: string; autoApply: boolean; admin: boolean; conversationId: string | null } | null;
}

export interface AcceptCommandMessage {
  conversationId: string;
  payload: AcceptCommandPayload;
}

export interface DeleteConfirmMessage {
  conversationId: string;
  payload: DeleteConfirmPayload;
}

export interface PlanConfirmMessage {
  conversationId: string;
  payload: PlanConfirmPayload;
}

export interface AgentQuestionMessage {
  conversationId: string;
  payload: AgentQuestionPayload;
}

export interface ThemeProposalMessage {
  conversationId: string;
  payload: ThemeProposalPayload;
}

export interface PlannerProgressMessage {
  conversationId: string;
  planner: PlannerProgress;
}

export interface BuildPlanOpenMessage {
  conversationId: string;
  payload: BuildPlanOpenPayload;
}

export interface BuildPlanChunkMessage {
  conversationId: string;
  payload: BuildPlanChunkPayload;
}

export interface BuildPlanStreamEndMessage {
  conversationId: string;
  payload: BuildPlanStreamEndPayload;
}

export interface ScriptOutputMessage {
  processId: string;
  type: 'stdout' | 'stderr' | 'error';
  data: string;
}

export interface ScriptCompleteMessage {
  processId: string;
  exitCode: number | null;
}

export interface WorkspacePtyDataMessage {
  sessionId: string;
  data: string;
}

export interface WorkspacePtyExitMessage {
  sessionId: string;
  exitCode: number;
  signal: number | null;
}

export interface WorkspacePtyCwdMessage {
  sessionId: string;
  cwd: string;
}

export interface ConversationWorkspaceChangedMessage {
  id: string;
  workspacePath: string;
}

export interface LspEditorIRangePayload {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface LspEditorLocationPayload {
  relativePath: string;
  range: LspEditorIRangePayload;
}

export interface LspEditorDocumentSymbolPayload {
  name: string;
  kind?: number;
  detail?: string;
  range: LspEditorIRangePayload;
  selectionRange: LspEditorIRangePayload;
  children?: LspEditorDocumentSymbolPayload[];
}

export interface LspEditorFlatSymbolPayload {
  name: string;
  kind?: number;
  containerName?: string;
  relativePath: string;
  range: LspEditorIRangePayload;
}

export interface LspEditorTextEditPayload {
  range: LspEditorIRangePayload;
  newText: string;
}

export interface LspEditorDiagnosticPayload {
  relative_path: string;
  message: string;
  severity: string;
  severity_value: number;
  code: string;
  source: string;
  line: number;
  character: number;
  end_line: number;
  end_character: number;
}

export interface LspEditorCompletionItemPayload {
  label: string;
  kind?: number;
  detail?: string;
  documentation?: string | { value: string; isTrusted?: boolean };
  filterText?: string;
  sortText?: string;
  insertText?: string;
  insertTextFormat?: number;
  textEdit?: LspEditorTextEditPayload;
  additionalTextEdits?: LspEditorTextEditPayload[];
  data?: unknown;
}

export interface LspWorkspaceEditPayload {
  changes: Record<string, LspEditorTextEditPayload[]>;
}

export interface LspSemanticTokensLegendPayload {
  tokenTypes: string[];
  tokenModifiers: string[];
  supported: boolean;
}

export interface LspSemanticTokensFullPayload {
  legend: { tokenTypes: string[]; tokenModifiers: string[] };
  data: number[];
  resultId: string | null;
}

const ANTHROPIC_API_UNAVAILABLE: AnthropicListModelsResult = {
  ok: false,
  error: 'API not available',
  status: { configured: false, storage: 'none', keyHint: '', models: [] } satisfies AnthropicStatus,
};

/** `action` is the button's: `cancel`, or one that accepts. */
export interface HitlAnsweredElsewhere {
  conversationId: string;
  requestId: string;
  action: string;
}

@Injectable({ providedIn: 'root' })
export class ElectronService {
  private static ttsPacketListenerWired = false;

  private readonly chunkSubject = new Subject<ChunkMessage>();
  private readonly toolReadChunkSubject = new Subject<ToolReadChunkMessage>();
  private readonly toolExecChunkSubject = new Subject<ToolExecChunkMessage>();
  private readonly toolExecCompleteSubject = new Subject<ToolExecCompleteMessage>();
  private readonly backgroundCommandOpenSubject = new Subject<BackgroundCommandOpenMessage>();
  private readonly doneSubject = new Subject<DoneMessage>();
  private readonly llmStatusSubject = new Subject<LlmStatusMessage>();
  private readonly finalTextSubject = new Subject<{ conversationId: string; text: string }>();
  private readonly clearPrimaryStreamSubject = new Subject<{ conversationId: string }>();
  private readonly promotePrimaryToNudgeSubject = new Subject<{ conversationId: string }>();
  private readonly llmTokenUsageSubject = new Subject<LlmTokenUsageMessage>();
  private readonly contextCompressedSubject = new Subject<ContextCompressedMessage>();
  private readonly acceptCommandSubject = new Subject<AcceptCommandMessage>();
  private readonly deleteConfirmSubject = new Subject<DeleteConfirmMessage>();
  private readonly plannerProgressSubject = new Subject<PlannerProgressMessage>();
  private readonly buildPlanOpenSubject = new Subject<BuildPlanOpenMessage>();
  private readonly buildPlanChunkSubject = new Subject<BuildPlanChunkMessage>();
  private readonly buildPlanStreamEndSubject = new Subject<BuildPlanStreamEndMessage>();
  private readonly planConfirmSubject = new Subject<PlanConfirmMessage>();
  private readonly claudePlanFileOpenSubject = new Subject<string>();
  private readonly backgroundWaitSubject = new Subject<{ conversationId: string; waiting: boolean }>();
  private readonly agentQuestionSubject = new Subject<AgentQuestionMessage>();
  private readonly themeProposalSubject = new Subject<ThemeProposalMessage>();
  private readonly subagentStartedSubject = new Subject<SubagentStartedEvent>();
  private readonly voiceClaimedElsewhereSubject = new Subject<void>();
  private readonly hitlAnsweredElsewhereSubject = new Subject<HitlAnsweredElsewhere>();
  private readonly subagentResultsReadySubject = new Subject<SubagentResultsReadyEvent>();
  private readonly configSubject = new Subject<AppConfig>();
  private readonly themeLibrarySubject = new Subject<ValkAdeThemeDocument[]>();
  private readonly themePreviewSubject = new Subject<ValkAdeThemeDocument | null>();
  private readonly settingsWindowVisibilitySubject = new Subject<boolean>();
  private readonly settingsSelectTabSubject = new Subject<string>();
  private readonly activeConversationChangedSubject = new Subject<string | null>();
  private readonly mainWindowViewSubject = new Subject<MainWindowView>();
  private readonly conversationWorkspaceChangedSubject = new Subject<ConversationWorkspaceChangedMessage>();
  private readonly workspaceChangedSubject = new Subject<string | null>();
  private readonly workspaceFilesChangedSubject = new Subject<WorkspaceFilesChangedMessage>();
  private readonly openWorkspaceSubject = new Subject<string>();
  private readonly openConversationSubject = new Subject<string>();
  private readonly appCloseConfirmRequestSubject = new Subject<{ runningAgents: number }>();
  private readonly scriptOutputSubject = new Subject<ScriptOutputMessage>();
  private readonly scriptCompleteSubject = new Subject<ScriptCompleteMessage>();
  private readonly workspacePtyDataSubject = new Subject<WorkspacePtyDataMessage>();
  private readonly workspacePtyExitSubject = new Subject<WorkspacePtyExitMessage>();
  private readonly claudeTtyStateSubject = new Subject<ClaudeTtyStateEvent>();
  private readonly workspacePtyCwdSubject = new Subject<WorkspacePtyCwdMessage>();
  private readonly llamaServerOutputSubject = new Subject<LlamaServerOutputEvent>();
  private readonly llamaServerProcessExitSubject = new Subject<LlamaServerProcessExitEvent>();
  private readonly llamaServerLifecycleSubject = new Subject<LlamaServerLifecycleEvent>();
  private readonly chatTemplateReasoningSubject = new BehaviorSubject<
    Readonly<Record<string, ChatTemplateReasoningCaps>>
  >({});
  private readonly llamaServerNctxSubject = new BehaviorSubject<Readonly<Record<string, number>>>({});
  private readonly hfDownloadProgressSubject = new Subject<HfDownloadProgressEvent>();
  private readonly ttsStreamSubject = new Subject<TtsStreamPacket>();
  private readonly healthLogRecordSubject = new Subject<HealthLogRecord>();
  private readonly windowMaximizedSubject = new Subject<boolean>();
  private readonly editorFindRequestedSubject = new Subject<void>();
  private readonly menuFileCommandSubject = new Subject<MenuFileCommand>();
  /** Emits when the main BrowserWindow is maximized or restored (frameless chrome). */
  readonly windowMaximized$ = this.windowMaximizedSubject.asObservable();
  /** Main intercepted Ctrl/Cmd+F; open Monaco find when a file editor is active. */
  readonly editorFindRequested$ = this.editorFindRequestedSubject.asObservable();
  /** Native File menu (Alt / accelerators) forwarded from the main process. */
  readonly menuFileCommand$ = this.menuFileCommandSubject.asObservable();
  readonly chunk$ = this.chunkSubject.asObservable();
  readonly toolReadChunk$ = this.toolReadChunkSubject.asObservable();
  readonly toolExecChunk$ = this.toolExecChunkSubject.asObservable();
  readonly toolExecComplete$ = this.toolExecCompleteSubject.asObservable();
  readonly backgroundCommandOpen$ = this.backgroundCommandOpenSubject.asObservable();
  readonly done$ = this.doneSubject.asObservable();
  readonly llmStatus$ = this.llmStatusSubject.asObservable();
  /** Final assistant text (clean, without intermediate briefs) sent by the backend at stream end. */
  readonly finalText$ = this.finalTextSubject.asObservable();
  /** Drop live primary agent prose when a model step ends with tool calls. */
  readonly clearPrimaryStream$ = this.clearPrimaryStreamSubject.asObservable();
  /** Retag live primary agent prose as a nudge preview when the graph jumps back to the model. */
  readonly promotePrimaryToNudge$ = this.promotePrimaryToNudgeSubject.asObservable();
  /** Per chat-model completion: measured prompt/completion/total tokens from the OpenAI-compatible API. */
  readonly llmTokenUsage$ = this.llmTokenUsageSubject.asObservable();
  readonly contextCompressed$ = this.contextCompressedSubject.asObservable();
  readonly acceptCommand$ = this.acceptCommandSubject.asObservable();
  readonly deleteConfirm$ = this.deleteConfirmSubject.asObservable();
  readonly plannerProgress$ = this.plannerProgressSubject.asObservable();
  readonly buildPlanOpen$ = this.buildPlanOpenSubject.asObservable();
  readonly buildPlanChunk$ = this.buildPlanChunkSubject.asObservable();
  readonly buildPlanStreamEnd$ = this.buildPlanStreamEndSubject.asObservable();
  readonly planConfirm$ = this.planConfirmSubject.asObservable();
  /** Absolute Claude Code plan paths to show in a read-only preview tab ("Open full plan"). */
  readonly claudePlanFileOpen$ = this.claudePlanFileOpenSubject.asObservable();
  /** Claude Code is waiting on background tasks or has resumed work. */
  readonly backgroundWait$ = this.backgroundWaitSubject.asObservable();
  readonly agentQuestion$ = this.agentQuestionSubject.asObservable();
  /** Agent-authored theme proposals (`propose_theme` tool) for the Preview / Save card. */
  readonly themeProposal$ = this.themeProposalSubject.asObservable();
  /** The main agent spawned a sub-agent; main has already created its conversation row. */
  readonly subagentStarted$ = this.subagentStartedSubject.asObservable();
  /** Sub-agent reports wait for a parent conversation with no turn running (start one to deliver them). */
  /** Another window turned its microphone on: this one must turn its own off. */
  readonly voiceClaimedElsewhere$ = this.voiceClaimedElsewhereSubject.asObservable();
  /** The assistant window answered a card while this window was hidden. */
  readonly hitlAnsweredElsewhere$ = this.hitlAnsweredElsewhereSubject.asObservable();
  readonly subagentResultsReady$ = this.subagentResultsReadySubject.asObservable();
  readonly config$ = this.configSubject.asObservable();
  /** Full theme library (built-ins + user themes) after any mutation in main. */
  readonly themeLibrary$ = this.themeLibrarySubject.asObservable();
  /** Draft theme to paint instead of the persisted one; `null` clears the preview. */
  readonly themePreview$ = this.themePreviewSubject.asObservable();
  readonly settingsWindowVisibility$ = this.settingsWindowVisibilitySubject.asObservable();
  readonly settingsSelectTab$ = this.settingsSelectTabSubject.asObservable();
  readonly activeConversationChanged$ = this.activeConversationChangedSubject.asObservable();
  /** The app's main window opened another workspace or conversation (see {@link getMainWindowView}). */
  readonly mainWindowView$ = this.mainWindowViewSubject.asObservable();
  readonly conversationWorkspaceChanged$ = this.conversationWorkspaceChangedSubject.asObservable();
  readonly workspaceChanged$ = this.workspaceChangedSubject.asObservable();
  readonly workspaceFilesChanged$ = this.workspaceFilesChangedSubject.asObservable();
  readonly openWorkspace$ = this.openWorkspaceSubject.asObservable();
  readonly openConversation$ = this.openConversationSubject.asObservable();
  /** The main process held a close because agents are running; answer with {@link answerAppCloseConfirm}. */
  readonly appCloseConfirmRequest$ = this.appCloseConfirmRequestSubject.asObservable();
  readonly scriptOutput$ = this.scriptOutputSubject.asObservable();
  readonly scriptComplete$ = this.scriptCompleteSubject.asObservable();
  readonly workspacePtyData$ = this.workspacePtyDataSubject.asObservable();
  readonly workspacePtyExit$ = this.workspacePtyExitSubject.asObservable();
  /** Claude Code commands running in terminal tabs: opened, waiting for input, exited, detached… */
  readonly claudeTtyState$ = this.claudeTtyStateSubject.asObservable();
  readonly workspacePtyCwd$ = this.workspacePtyCwdSubject.asObservable();
  readonly llamaServerOutput$ = this.llamaServerOutputSubject.asObservable();
  readonly llamaServerProcessExit$ = this.llamaServerProcessExitSubject.asObservable();
  readonly llamaServerLifecycle$ = this.llamaServerLifecycleSubject.asObservable();
  /** Live Jinja reasoning caps keyed by model preset id (from ``GET /props``). */
  readonly chatTemplateReasoning$ = this.chatTemplateReasoningSubject.asObservable();
  /** Loaded llama-server ``n_ctx`` keyed by model preset id (from ``GET /props``). */
  readonly llamaServerNctx$ = this.llamaServerNctxSubject.asObservable();
  /** Hugging Face GGUF download progress events (queued/progress/done/error/cancelled). */
  readonly hfDownloadProgress$ = this.hfDownloadProgressSubject.asObservable();
  /** TTS MP3 packets from the main process (filter by `seq` in the app). */
  readonly ttsStream$: Observable<TtsStreamPacket> = this.ttsStreamSubject.asObservable();
  readonly healthLogRecord$ = this.healthLogRecordSubject.asObservable();

  /** Coalesce high-frequency chat/tool stream IPC within one animation frame (ordering preserved). */
  private streamBatchQueue: StreamBatchItem[] = [];
  private streamBatchRaf: number | null = null;

  private enqueueStreamBatchItem(item: StreamBatchItem): void {
    this.streamBatchQueue.push(item);
    if (this.streamBatchRaf != null) {
      return;
    }
    this.streamBatchRaf = requestAnimationFrame(() => this.flushStreamBatch());
  }

  /**
   * Deliver queued chunks now instead of on the next frame. Events that settle or reshape a turn
   * (done, final text, clear / promote primary, sub-agent start) are not batched, so they flush
   * first: otherwise a turn's last chunks would land after it ended. Tool status rows and HITL
   * prompts flush too: a row that overtook text sent before it would split a sentence around
   * the tool card (`I` | card | `’ll read it`, or a lone `.` after the card).
   */
  flushPendingStreamBatch(): void {
    if (this.streamBatchRaf == null) {
      return;
    }
    cancelAnimationFrame(this.streamBatchRaf);
    this.flushStreamBatch();
  }

  private flushStreamBatch(): void {
    this.streamBatchRaf = null;
    const raw = this.streamBatchQueue;
    this.streamBatchQueue = [];
    const merged = mergeStreamBatchQueue(raw);
    this.zone.run(() => {
      for (const item of merged) {
        if (item.kind === 'chunk') {
          this.chunkSubject.next(item.msg);
        } else if (item.kind === 'toolRead') {
          this.toolReadChunkSubject.next(item.msg);
        } else if (item.kind === 'toolExec') {
          this.toolExecChunkSubject.next(item.msg);
        } else {
          this.toolExecCompleteSubject.next(item.msg);
        }
      }
    });
  }

  private get api(): ElectronAPI | undefined {
    return window.electronAPI;
  }

  get isElectron(): boolean {
    return !!this.api;
  }

  /** Integrated browser IPC (see `features/browser/browser-tab-store.ts`); undefined outside Electron. */
  get browser(): BrowserApi | undefined {
    return this.api;
  }

  constructor(private zone: NgZone) {
    this.api?.onMessageChunk((_event, conversationId, delta, streamTag) => {
      this.enqueueStreamBatchItem({ kind: 'chunk', msg: { conversationId, delta, streamTag } });
    });
    this.api?.onMessageToolReadChunk((_event, conversationId, delta, statusId) => {
      this.enqueueStreamBatchItem({ kind: 'toolRead', msg: { conversationId, delta, statusId } });
    });
    this.api?.onMessageToolExecChunk?.((_event, conversationId, delta, streamTag, label) => {
      this.enqueueStreamBatchItem({
        kind: 'toolExec',
        msg: { conversationId, delta, streamTag, label },
      });
    });
    this.api?.onMessageToolExecComplete?.(
      (_event, conversationId, streamTag, label, exitCode, outputExcerpt, outcome) => {
        this.enqueueStreamBatchItem({
          kind: 'toolExecComplete',
          msg: {
            conversationId,
            streamTag,
            label,
            exitCode,
            outputExcerpt,
            outcome,
          },
        });
      },
    );
    this.api?.onMessageBackgroundCommandOpen?.((_event, conversationId, payload) => {
      const p = payload && typeof payload === 'object' ? payload : {};
      const commandId = typeof (p as { commandId?: unknown }).commandId === 'string'
        ? (p as { commandId: string }).commandId
        : '';
      if (!commandId.trim()) {
        return;
      }
      this.zone.run(() =>
        this.backgroundCommandOpenSubject.next({
          conversationId,
          commandId: commandId.trim(),
          commandText: typeof (p as { commandText?: unknown }).commandText === 'string'
            ? (p as { commandText: string }).commandText
            : '',
          cwdLabel: typeof (p as { cwdLabel?: unknown }).cwdLabel === 'string'
            ? (p as { cwdLabel: string }).cwdLabel
            : '',
          label: typeof (p as { label?: unknown }).label === 'string'
            ? (p as { label: string }).label
            : commandId.trim(),
          streamTag: typeof (p as { streamTag?: unknown }).streamTag === 'string'
            ? (p as { streamTag: string }).streamTag
            : '',
        }),
      );
    });
    this.api?.onMessageDone((_event, conversationId, outcome, editedFiles, userMessageId) => {
      const resolved: ChatStreamOutcome =
        outcome === 'aborted' || outcome === 'error' || outcome === 'completed' ? outcome : 'completed';
      const files = Array.isArray(editedFiles) ? editedFiles : [];
      const turnId = typeof userMessageId === 'string' ? userMessageId : '';
      this.flushPendingStreamBatch();
      this.zone.run(() =>
        this.doneSubject.next({ conversationId, outcome: resolved, editedFiles: files, userMessageId: turnId }),
      );
    });
    this.api?.onSubagentStarted?.((_event, payload) => {
      if (!payload || typeof payload !== 'object' || !payload.meta?.id) {
        return;
      }
      this.flushPendingStreamBatch();
      this.zone.run(() => this.subagentStartedSubject.next(payload));
    });
    this.api?.onVoiceClaimedElsewhere?.(() => this.zone.run(() => this.voiceClaimedElsewhereSubject.next()));
    this.api?.onHitlAnsweredElsewhere?.((_event, conversationId, requestId, action) =>
      this.zone.run(() => this.hitlAnsweredElsewhereSubject.next({ conversationId, requestId, action })),
    );
    this.api?.onSubagentResultsReady?.((_event, payload) => {
      if (!payload || typeof payload !== 'object' || !payload.parentConversationId) {
        return;
      }
      this.zone.run(() =>
        this.subagentResultsReadySubject.next({
          parentConversationId: payload.parentConversationId,
          names: Array.isArray(payload.names) ? payload.names : [],
        }),
      );
    });
    this.api?.onMessageTokenUsage?.((_event, conversationId, usage) => {
      const u = usage && typeof usage === 'object' ? usage : {};
      const inputRaw = (u as { inputTokens?: unknown }).inputTokens;
      const inputTokens = typeof inputRaw === 'number' && Number.isFinite(inputRaw) ? inputRaw : 0;
      const outRaw = (u as { outputTokens?: unknown }).outputTokens;
      const totRaw = (u as { totalTokens?: unknown }).totalTokens;
      const genRaw = (u as { generationMs?: unknown }).generationMs;
      this.zone.run(() =>
        this.llmTokenUsageSubject.next({
          conversationId,
          inputTokens,
          ...(typeof outRaw === 'number' && Number.isFinite(outRaw) ? { outputTokens: outRaw } : {}),
          ...(typeof totRaw === 'number' && Number.isFinite(totRaw) ? { totalTokens: totRaw } : {}),
          ...(typeof genRaw === 'number' && Number.isFinite(genRaw) && genRaw > 0 ? { generationMs: genRaw } : {}),
        }),
      );
    });
    this.api?.onMessageContextCompressed?.((_event, conversationId, payload) => {
      const p = payload && typeof payload === 'object' ? payload : {};
      const beforeRaw = (p as { tokensBefore?: unknown }).tokensBefore;
      const afterRaw = (p as { tokensAfter?: unknown }).tokensAfter;
      const compactedRaw = (p as { toolMessagesCompacted?: unknown }).toolMessagesCompacted;
      const droppedRaw = (p as { toolRoundsDropped?: unknown }).toolRoundsDropped;
      const tokensBefore = typeof beforeRaw === 'number' && Number.isFinite(beforeRaw) ? beforeRaw : 0;
      const tokensAfter = typeof afterRaw === 'number' && Number.isFinite(afterRaw) ? afterRaw : 0;
      const toolMessagesCompacted =
        typeof compactedRaw === 'number' && Number.isFinite(compactedRaw) ? compactedRaw : 0;
      const toolRoundsDropped =
        typeof droppedRaw === 'number' && Number.isFinite(droppedRaw) ? droppedRaw : 0;
      this.zone.run(() =>
        this.contextCompressedSubject.next({
          conversationId,
          tokensBefore,
          tokensAfter,
          toolMessagesCompacted,
          toolRoundsDropped,
        }),
      );
    });
    this.api?.onMessageStatus((_event, conversationId, status) => {
      this.flushPendingStreamBatch();
      this.zone.run(() => this.llmStatusSubject.next({ conversationId, status }));
    });
    this.api?.onMessageFinalText?.((_event, conversationId, text) => {
      this.flushPendingStreamBatch();
      this.zone.run(() => this.finalTextSubject.next({ conversationId, text }));
    });
    this.api?.onMessageClearPrimaryStream?.((_event, conversationId) => {
      this.flushPendingStreamBatch();
      this.zone.run(() => this.clearPrimaryStreamSubject.next({ conversationId }));
    });
    this.api?.onMessagePromotePrimaryToNudge?.((_event, conversationId) => {
      this.flushPendingStreamBatch();
      this.zone.run(() => this.promotePrimaryToNudgeSubject.next({ conversationId }));
    });
    this.api?.onMessageAcceptCommand?.((_event, conversationId, payload) => {
      this.flushPendingStreamBatch();
      this.zone.run(() => this.acceptCommandSubject.next({ conversationId, payload }));
    });
    this.api?.onMessageDeleteConfirm?.((_event, conversationId, payload) => {
      this.flushPendingStreamBatch();
      this.zone.run(() => this.deleteConfirmSubject.next({ conversationId, payload }));
    });
    this.api?.onMessagePlannerProgress?.((_event, conversationId, planner) => {
      this.zone.run(() =>
        this.plannerProgressSubject.next({ conversationId, planner: planner as PlannerProgress }),
      );
    });
    this.api?.onMessageBuildPlanOpen?.((_event, conversationId, payload) => {
      this.zone.run(() =>
        this.buildPlanOpenSubject.next({
          conversationId,
          payload: payload as BuildPlanOpenPayload,
        }),
      );
    });
    this.api?.onMessageBuildPlanChunk?.((_event, conversationId, payload) => {
      this.zone.run(() =>
        this.buildPlanChunkSubject.next({
          conversationId,
          payload: payload as BuildPlanChunkPayload,
        }),
      );
    });
    this.api?.onMessageBuildPlanStreamEnd?.((_event, conversationId, payload) => {
      this.zone.run(() =>
        this.buildPlanStreamEndSubject.next({
          conversationId,
          payload: payload as BuildPlanStreamEndPayload,
        }),
      );
    });
    this.api?.onMessagePlanConfirm?.((_event, conversationId, payload) => {
      this.flushPendingStreamBatch();
      this.zone.run(() =>
        this.planConfirmSubject.next({ conversationId, payload: payload as PlanConfirmPayload }),
      );
    });
    this.api?.onMessageBackgroundWait?.((_event, conversationId, waiting) => {
      this.zone.run(() => this.backgroundWaitSubject.next({ conversationId, waiting: waiting === true }));
    });
    this.api?.onMessageAgentQuestion?.((_event, conversationId, payload) => {
      this.flushPendingStreamBatch();
      this.zone.run(() =>
        this.agentQuestionSubject.next({ conversationId, payload: payload as AgentQuestionPayload }),
      );
    });
    this.api?.onMessageThemeProposal?.((_event, conversationId, payload) => {
      if (!isThemeProposalPayload(payload)) {
        return;
      }
      this.flushPendingStreamBatch();
      this.zone.run(() => this.themeProposalSubject.next({ conversationId, payload }));
    });
    this.api?.onConfigUpdated((_event, config) => {
      this.zone.run(() => this.configSubject.next(config));
    });
    this.api?.onThemeLibraryUpdated?.((_event, themes) => {
      this.zone.run(() => this.themeLibrarySubject.next(Array.isArray(themes) ? themes : []));
    });
    this.api?.onThemePreview?.((_event, theme) => {
      this.zone.run(() => this.themePreviewSubject.next(theme ?? null));
    });
    this.api?.onSettingsWindowVisibilityChanged((_event, isOpen) => {
      this.zone.run(() => this.settingsWindowVisibilitySubject.next(isOpen));
    });
    this.api?.onSettingsSelectTab?.((_event, tab) => {
      if (typeof tab === 'string' && tab.trim()) {
        this.zone.run(() => this.settingsSelectTabSubject.next(tab));
      }
    });
    this.api?.onActiveConversationChanged((_event, conversationId) => {
      this.zone.run(() => this.activeConversationChangedSubject.next(conversationId));
    });
    this.api?.onMainWindowViewChanged?.((_event, view) => {
      this.zone.run(() => this.mainWindowViewSubject.next(view));
    });
    this.api?.onConversationWorkspaceChanged((_event, data) => {
      this.zone.run(() => this.conversationWorkspaceChangedSubject.next(data));
    });
    this.api?.onWorkspaceChanged((_event, workspaceId) => {
      this.zone.run(() => this.workspaceChangedSubject.next(workspaceId));
    });
    this.api?.onWorkspaceFilesChanged((_event, data) => {
      this.zone.run(() => this.workspaceFilesChangedSubject.next(data));
    });
    this.api?.onOpenWorkspace((_event, workspacePath) => {
      this.zone.run(() => this.openWorkspaceSubject.next(workspacePath));
    });
    this.api?.onOpenConversation((_event, conversationId) => {
      this.zone.run(() => this.openConversationSubject.next(conversationId));
    });
    this.api?.onAppCloseConfirmRequest?.((_event, request) => {
      this.zone.run(() => this.appCloseConfirmRequestSubject.next(request));
    });
    this.api?.onScriptOutput((_event, data) => {
      this.zone.run(() => this.scriptOutputSubject.next(data));
    });
    this.api?.onScriptComplete((_event, data) => {
      this.zone.run(() => this.scriptCompleteSubject.next(data));
    });
    this.api?.onWorkspacePtyData?.((_event, data) => {
      this.zone.run(() => this.workspacePtyDataSubject.next(data));
    });
    this.api?.onWorkspacePtyExit?.((_event, data) => {
      this.zone.run(() => this.workspacePtyExitSubject.next(data));
    });
    this.api?.onWorkspacePtyCwd?.((_event, data) => {
      this.zone.run(() => this.workspacePtyCwdSubject.next(data));
    });
    this.api?.onClaudeTtyState?.((_event, data) => {
      this.zone.run(() => this.claudeTtyStateSubject.next(data));
    });
    this.api?.onLlamaServerOutput?.((_event, data) => {
      this.zone.run(() => this.llamaServerOutputSubject.next(data as LlamaServerOutputEvent));
    });
    this.api?.onLlamaServerProcessExit?.((_event, data) => {
      this.zone.run(() => this.llamaServerProcessExitSubject.next(data as LlamaServerProcessExitEvent));
    });
    this.api?.onLlamaServerLifecycle?.((_event, data) => {
      this.zone.run(() => {
        const ev = data as LlamaServerLifecycleEvent;
        if (ev.phase === 'running') {
          if (ev.chatTemplateReasoning) {
            this.patchChatTemplateReasoning(ev.modelId, ev.chatTemplateReasoning);
          }
          this.patchLlamaServerNctx(ev.modelId, ev.nCtx);
        } else if (ev.phase === 'stopped') {
          this.patchChatTemplateReasoning(ev.modelId, undefined);
          this.patchLlamaServerNctx(ev.modelId, undefined);
        }
        this.llamaServerLifecycleSubject.next(ev);
      });
    });
    this.api?.onModelManagerHfDownloadProgress?.((_event, data) => {
      this.zone.run(() => this.hfDownloadProgressSubject.next(data as HfDownloadProgressEvent));
    });
    if (!ElectronService.ttsPacketListenerWired && this.api?.onTtsStreamPacket) {
      ElectronService.ttsPacketListenerWired = true;
      this.api.onTtsStreamPacket((packet) => {
        this.zone.run(() => this.ttsStreamSubject.next(packet));
      });
    }
    this.api?.onHealthLogRecord?.((_event, record) => {
      this.zone.run(() => this.healthLogRecordSubject.next(record));
    });
    this.api?.onWindowMaximizedChanged?.((maximized) => {
      this.zone.run(() => this.windowMaximizedSubject.next(maximized));
    });
    this.api?.onEditorFindRequested?.(() => {
      this.zone.run(() => this.editorFindRequestedSubject.next());
    });
    this.api?.onMenuFileCommand?.((command) => {
      this.zone.run(() => this.menuFileCommandSubject.next(command));
    });
    this.api?.onReady();
  }

  sendMessage(
    conversationId: string,
    msg: string,
    applyMode = true,
    autoApplyMode = false,
    structuredContent?: readonly ChatStructuredContentPart[],
    workspaceId?: string | null,
    composerMode: 'agent' | 'plan' = 'agent',
    speechEnabled = false,
    ttsProvider: TtsProvider = 'kokoro',
    userMessageId?: string,
    adminElevationGranted = false,
    workspaceNotes: readonly string[] = [],
    /** The turn hands the main agent its waiting sub-agent reports (see `subagentResultsReady$`). */
    continueWithSubagentResults = false,
    /** The conversation's own model and thinking; absent fields use the app's (active model, Settings). */
    turnSettings: ConversationTurnSettings = {},
  ): void {
    this.api?.sendMessage(
      conversationId,
      msg,
      applyMode,
      autoApplyMode,
      structuredContent ? [...structuredContent] : undefined,
      workspaceId ?? null,
      composerMode,
      speechEnabled,
      ttsProvider,
      userMessageId,
      adminElevationGranted,
      [...workspaceNotes],
      continueWithSubagentResults,
      { ...turnSettings },
    );
  }

  abortMessage(conversationId: string): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.abortMessage(conversationId) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  cancelBuildPlan(conversationId: string, planId: string): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.cancelBuildPlan(conversationId, planId) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** `conversationId`'s running turn in main (a reloaded renderer rejoins it), or null. */
  async getLiveTurn(conversationId: string): ReturnType<ElectronAPI['getLiveTurn']> {
    return (await this.api?.getLiveTurn?.(conversationId)) ?? null;
  }

  /** Deliver an approval card a rejoined turn still waits on, as if it had just streamed in. */
  replayWaitingCard(conversationId: string, card: { channel: string; payload: unknown }): void {
    this.zone.run(() => {
      switch (card.channel) {
        case 'message-accept-command':
          this.acceptCommandSubject.next({ conversationId, payload: card.payload as AcceptCommandPayload });
          return;
        case 'message-delete-confirm':
          this.deleteConfirmSubject.next({ conversationId, payload: card.payload as DeleteConfirmPayload });
          return;
        case 'message-plan-confirm':
          this.planConfirmSubject.next({ conversationId, payload: card.payload as PlanConfirmPayload });
          return;
        case 'message-agent-question':
          this.agentQuestionSubject.next({ conversationId, payload: card.payload as AgentQuestionPayload });
          return;
      }
    });
  }

  getPendingStreamIdsForWorkspace(workspaceId: string | null): Promise<string[]> {
    return this.api?.getPendingStreamIdsForWorkspace(workspaceId) ?? Promise.resolve([]);
  }

  abortPendingStreamsForWorkspace(workspaceId: string | null): Promise<{ aborted: string[] }> {
    return (
      this.api?.abortPendingStreamsForWorkspace(workspaceId) ??
      Promise.resolve({ aborted: [] })
    );
  }

  notifyBackgroundCommandTerminalClosed(
    conversationId: string,
    commandId: string,
  ): Promise<{ ok: boolean; error?: string; detail?: string }> {
    return (
      this.api?.backgroundCommandTerminalClosed(conversationId, commandId) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Resume the in-flight LangChain stream after a delete, command, or plan confirmation. */
  notifyAgentContinue(
    conversationId: string,
    note: string,
    deleteAction?: 'confirm' | 'cancel',
    deleteRequestId?: string,
    acceptCommandAction?: 'confirm' | 'confirm_session' | 'cancel' | 'deny',
    acceptCommandRequestId?: string,
    planConfirmAction?: 'confirm' | 'cancel',
    planConfirmRequestId?: string,
  ): Promise<{ ok: boolean; error?: string; batchComplete?: boolean }> {
    return (
      this.api?.agentContinue(
        conversationId,
        note,
        deleteAction,
        deleteRequestId,
        acceptCommandAction,
        acceptCommandRequestId,
        planConfirmAction,
        planConfirmRequestId,
      ) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Submit (or cancel) answers to a plan-mode clarifying-questions HITL card. */
  notifyAgentQuestionAnswers(
    conversationId: string,
    action: 'submit' | 'cancel',
    requestId: string,
    answers: { questionId: string; optionId?: string; optionIds?: string[]; otherText?: string }[] = [],
  ): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.agentQuestionAnswers(conversationId, action, requestId, answers) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Push toolbar auto-apply to Python so mid-stream toggles affect the next tool call. */
  syncAutoApplyMode(conversationId: string, autoApplyMode: boolean): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.syncAutoApplyMode(conversationId, autoApplyMode) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Grant or revoke session admin ``run_command`` (composer Admin chip). */
  syncAdminElevation(conversationId: string, granted: boolean): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.syncAdminElevation(conversationId, granted) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  writeWorkspaceFile(
    workspaceRoot: string,
    relativePath: string,
    content: string,
    options?: WorkspaceFileWriteOptions,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.writeWorkspaceFile?.(workspaceRoot, relativePath, content, options) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  createWorkspaceFile(
    workspaceRoot: string,
    absoluteParentDir: string,
    fileName: string,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.createWorkspaceFile?.(workspaceRoot, absoluteParentDir, fileName) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  createWorkspaceFolder(
    workspaceRoot: string,
    absoluteParentDir: string,
    folderName: string,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.createWorkspaceFolder?.(workspaceRoot, absoluteParentDir, folderName) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  deleteWorkspaceEntry(
    workspaceRoot: string,
    absolutePath: string,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.deleteWorkspaceEntry?.(workspaceRoot, absolutePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  renameWorkspaceEntry(
    workspaceRoot: string,
    absolutePath: string,
    newName: string,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.renameWorkspaceEntry?.(workspaceRoot, absolutePath, newName) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  moveWorkspaceEntry(
    workspaceRoot: string,
    sourceAbsolutePath: string,
    destParentAbsolutePath: string,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.moveWorkspaceEntry?.(workspaceRoot, sourceAbsolutePath, destParentAbsolutePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  importPathsIntoWorkspace(
    workspaceRoot: string,
    destParentAbsolutePath: string,
    sourceAbsolutePaths: string[],
  ): Promise<{ ok: boolean; paths?: string[]; error?: string }> {
    return (
      this.api?.importPathsIntoWorkspace?.(workspaceRoot, destParentAbsolutePath, sourceAbsolutePaths) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  readWorkspaceFile(
    workspaceRoot: string,
    relativePath: string,
  ): Promise<{ ok: boolean; content?: string; path?: string; error?: string }> {
    return (
      this.api?.readWorkspaceFile?.(workspaceRoot, relativePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  readWorkspaceImageBase64(
    workspaceRoot: string,
    relativePath: string,
  ): Promise<{ ok: boolean; dataUrl?: string; mime?: string; path?: string; error?: string }> {
    return (
      this.api?.readWorkspaceImageBase64?.(workspaceRoot, relativePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  workspaceFileExists(
    workspaceRoot: string,
    relativePath: string,
  ): Promise<{ ok: boolean; exists?: boolean; isFile?: boolean; error?: string }> {
    return (
      this.api?.workspaceFileExists?.(workspaceRoot, relativePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  writeEditorDetachedSnapshot(content: string): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.writeEditorDetachedSnapshot?.(content) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  deleteEditorDetachedSnapshot(absolutePath: string): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.deleteEditorDetachedSnapshot?.(absolutePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  promptSaveEditorFile(
    workspaceRoot: string,
    defaultRelativePath: string,
    content: string,
  ): Promise<{
    ok: boolean;
    cancelled?: boolean;
    absolutePath?: string;
    relativePath?: string;
    outsideWorkspace?: boolean;
    error?: string;
  }> {
    return (
      this.api?.promptSaveEditorFile?.(workspaceRoot, defaultRelativePath, content) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  writeAbsoluteFile(
    absolutePath: string,
    content: string,
  ): Promise<{ ok: boolean; path?: string; error?: string }> {
    return (
      this.api?.writeAbsoluteFile?.(absolutePath, content) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Ask the shell to show a Claude Code plan file (`~/.claude/plans/…`) in a read-only preview tab. */
  openClaudePlanFile(absolutePath: string): void {
    const trimmed = absolutePath.trim();
    if (trimmed) {
      this.claudePlanFileOpenSubject.next(trimmed);
    }
  }

  readAbsoluteFile(
    absolutePath: string,
  ): Promise<{ ok: boolean; content?: string; path?: string; error?: string; readOnly?: boolean }> {
    return (
      this.api?.readAbsoluteFile?.(absolutePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  setAlwaysOnTop(pinned: boolean): void {
    this.api?.setAlwaysOnTop(pinned);
  }

  getConversations(workspaceId?: string | null): Promise<ConversationMeta[]> {
    return this.api?.getConversations(workspaceId) ?? Promise.resolve([]);
  }

  readConversationFromDisk(id: string, workspaceId?: string | null): Promise<Conversation> {
    return this.api!.readConversationFromDisk(id, workspaceId);
  }

  loadConversation(
    id: string,
    workspaceId?: string | null,
    options?: { skipPythonResync?: boolean },
  ): Promise<Conversation> {
    return this.api!.loadConversation(id, workspaceId, options);
  }

  saveConversation(conv: Conversation): Promise<void> {
    return this.api?.saveConversation(conv) ?? Promise.resolve();
  }

  listConversationFileJournal(conversationId: string): Promise<ConversationFileJournalEntry[]> {
    return this.api?.listConversationFileJournal?.(conversationId) ?? Promise.resolve([]);
  }

  appendConversationFileJournal(
    entry: AppendConversationFileJournalRequest,
  ): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.appendConversationFileJournal?.(entry) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  restoreConversationTimeline(
    request: RestoreConversationTimelineRequest,
  ): Promise<RestoreConversationTimelineResult> {
    return (
      this.api?.restoreConversationTimeline?.(request) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Per-turn edited files with a live "changed since this turn" check. */
  listTurnFiles(conversationId: string, userMessageId: string): Promise<TurnEditedFileRow[]> {
    return this.api?.listTurnFiles?.(conversationId, userMessageId) ?? Promise.resolve([]);
  }

  /** Before / after text for one file a turn edited. */
  getTurnFileDiff(conversationId: string, userMessageId: string, relativePath: string): Promise<TurnFileDiffResult> {
    return (
      this.api?.getTurnFileDiff?.(conversationId, userMessageId, relativePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Revert a turn's files to their pre-edit state; returns `conflicts` unless `force`. */
  resetTurnFiles(request: ResetTurnFilesRequest): Promise<ResetTurnFilesResult> {
    return (
      this.api?.resetTurnFiles?.(request) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  deleteConversation(id: string, workspaceId?: string | null): Promise<void> {
    return this.api?.deleteConversation(id, workspaceId) ?? Promise.resolve();
  }

  renameConversation(id: string, title: string, workspaceId?: string | null): Promise<void> {
    return this.api?.renameConversation(id, title, workspaceId) ?? Promise.resolve();
  }

  maybeAutoTitleConversation(id: string): Promise<MaybeAutoTitleResult> {
    return (
      this.api?.maybeAutoTitleConversation?.(id) ??
      Promise.resolve({ ok: false, reason: 'fetch_failed' } as const)
    );
  }

  /** `composer`: what the new conversation's composer starts as. */
  newConversation(workspaceId: string | null, composer?: ConversationComposerState): Promise<Conversation> {
    return this.api!.newConversation(workspaceId, composer);
  }

  /** Store the composer as this conversation left it (draft, mode, Auto Run, Admin, thinking). */
  updateConversationComposer(id: string, composer: ConversationComposerState): Promise<boolean> {
    return this.api?.updateConversationComposer?.(id, composer) ?? Promise.resolve(false);
  }

  getWorkspaces(): Promise<Workspace[]> {
    return this.api?.getWorkspaces() ?? Promise.resolve([]);
  }

  /** ``trusted`` is the user's answer to the trust prompt; left out, the workspace is untrusted. */
  addWorkspace(name: string, path: string, options?: { trusted?: boolean }): Promise<Workspace> {
    return this.api!.addWorkspace(name, path, options);
  }

  setWorkspaceTrusted(id: string, trusted: boolean): Promise<AppConfig | null> {
    return this.api?.setWorkspaceTrusted?.(id, trusted) ?? Promise.resolve(null);
  }

  removeWorkspace(id: string): Promise<void> {
    return this.api?.removeWorkspace(id) ?? Promise.resolve();
  }

  setCurrentWorkspace(id: string | null): Promise<void> {
    return this.api?.setCurrentWorkspace(id) ?? Promise.resolve();
  }

  setWorkspaceFavorite(id: string, favorite: boolean): Promise<AppConfig | null> {
    return this.api?.setWorkspaceFavorite?.(id, favorite) ?? Promise.resolve(null);
  }

  reorderWorkspaceFavorites(orderedIds: string[]): Promise<AppConfig | null> {
    return this.api?.reorderWorkspaceFavorites?.(orderedIds) ?? Promise.resolve(null);
  }

  getWorkspaceMonacoUnsavedPaths(): Promise<string[]> {
    return this.api?.getWorkspaceMonacoUnsavedPaths?.() ?? Promise.resolve([]);
  }

  reportWorkspaceMonacoUnsavedPaths(paths: readonly string[]): void {
    this.api?.reportWorkspaceMonacoUnsavedPaths?.([...paths]);
  }

  getCurrentWorkspace(): Promise<Workspace | null> {
    return this.api?.getCurrentWorkspace() ?? Promise.resolve(null);
  }

  async startTtsStreamRequest(
    text: string,
    voice: string,
    speed: number,
    seq: number,
    instructions?: string,
  ): Promise<void> {
    await (
      this.api?.startTtsStream(text, voice, speed, seq, instructions) ?? Promise.resolve({ ok: true })
    );
  }

  registerTtsStreamUrl(
    text: string,
    voice: string,
    speed: number,
    instructions?: string,
  ): Promise<{ url: string }> {
    return this.api?.registerTtsStreamUrl(text, voice, speed, instructions) ?? Promise.resolve({ url: '' });
  }

  abortTtsStream(): Promise<{ ok: boolean }> {
    return this.api?.abortTtsStream() ?? Promise.resolve({ ok: true });
  }

  /** Call when the microphone is turned on: turns off the other window's and preloads the engines. */
  claimVoice(): void {
    this.api?.claimVoice?.();
  }

  transcribe(audio: ArrayBuffer): Promise<string> {
    return this.api!.transcribe(audio);
  }

  openDirectoryDialog(): Promise<string | null> {
    return this.api?.openDirectoryDialog() ?? Promise.resolve(null);
  }

  openFileDialog(options?: { filters?: { name: string; extensions: string[] }[] }): Promise<string | null> {
    return this.api?.openFileDialog(options) ?? Promise.resolve(null);
  }

  readDirectory(dirPath: string): Promise<FileEntry[]> {
    return this.api?.readDirectory(dirPath) ?? Promise.resolve([]);
  }

  readDirectoryRecursive(dirPath: string): Promise<string> {
    return this.api?.readDirectoryRecursive(dirPath) ?? Promise.resolve('');
  }

  workspacePathIsDirectory(absolutePath: string): Promise<boolean> {
    return this.api?.workspacePathIsDirectory(absolutePath) ?? Promise.resolve(false);
  }

  showWorkspacePathInFileManager(absolutePath: string): Promise<{ ok: boolean; error?: string }> {
    return (
      this.api?.showWorkspacePathInFileManager?.(absolutePath) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerPickCustomDir(): Promise<string | null> {
    return this.api?.modelManagerPickCustomDir() ?? Promise.resolve(null);
  }

  /** How the Hugging Face token (and other config secrets) are stored on disk; null outside Electron. */
  modelManagerSecretStorage(): Promise<SecretStorageMode | null> {
    return this.api?.modelManagerSecretStorage() ?? Promise.resolve(null);
  }

  modelManagerListCustomModels(payload: { customDir: string }): Promise<ModelManagerListModelsResult> {
    return (
      this.api?.modelManagerListCustomModels(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }


  modelManagerRenameModel(payload: {
    customDir: string;
    modelPath: string;
    newFileName: string;
  }): Promise<ModelManagerMutationResult> {
    return (
      this.api?.modelManagerRenameModel(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerDeleteModel(payload: { customDir: string; modelPath: string }): Promise<ModelManagerMutationResult> {
    return (
      this.api?.modelManagerDeleteModel(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerSearchHf(payload: {
    query: string;
    token?: string;
    limit?: number;
    skip?: number;
    fileType?: string;
  }): Promise<ModelManagerHfSearchResult> {
    return (
      this.api?.modelManagerSearchHf(payload) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerHfModelDetails(payload: { id: string; token?: string }): Promise<ModelManagerHfDetailsResult> {
    return (
      this.api?.modelManagerHfModelDetails(payload) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerListHfFiles(payload: { id: string; token?: string }): Promise<ModelManagerHfFilesResult> {
    return (
      this.api?.modelManagerListHfFiles(payload) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerDownloadHfFile(payload: {
    repoId: string;
    fileName: string;
    customDir: string;
    token?: string;
  }): Promise<ModelManagerDownloadHfResult> {
    return (
      this.api?.modelManagerDownloadHfFile(payload) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  modelManagerCancelHfDownload(payload: { downloadId: HfDownloadId }): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.modelManagerCancelHfDownload(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Stops a running download and keeps its partial file for a later resume. */
  modelManagerPauseHfDownload(payload: { downloadId: HfDownloadId }): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.modelManagerPauseHfDownload?.(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Downloads main is running or holding a partial file for, whichever window started them. */
  modelManagerListHfDownloads(): Promise<HfDownloadSnapshot[]> {
    return this.api?.modelManagerListHfDownloads?.() ?? Promise.resolve([]);
  }

  async setWorkspaceContext(
    sessionId: string,
    workspacePath: string,
    workspaceContext: string,
    extras?: WorkspaceContextSyncExtras,
  ): Promise<void> {
    await (this.api?.setWorkspaceContext?.(sessionId, workspacePath, workspaceContext, extras) ?? Promise.resolve());
  }

  listPythonInterpreters(
    sessionId: string,
  ): Promise<
    | { ok: true; interpreters: PythonInterpreterListItem[]; activeInterpreterId: string | null }
    | {
        ok: false;
        error: string;
        interpreters: PythonInterpreterListItem[];
        activeInterpreterId: string | null;
      }
  > {
    return (
      this.api?.listPythonInterpreters?.(sessionId) ??
      Promise.resolve({
        ok: false as const,
        error: 'API not available',
        interpreters: [],
        activeInterpreterId: null,
      })
    );
  }

  applyWorkspacePythonInterpreter(payload: {
    workspaceId: string;
    sessionId: string;
    interpreterId: string;
  }): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.applyWorkspacePythonInterpreter?.(payload) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  ensureWorkspaceSystemPrompt(
    workspaceId: string,
    sessionId?: string | null,
  ): Promise<EnsureWorkspaceSystemPromptResult> {
    return (
      this.api?.ensureWorkspaceSystemPrompt?.(workspaceId, sessionId) ??
      Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Create the workspace's `.valkade/checks.json` when missing (seeded with disabled suggestions). */
  ensureWorkspaceChecks(workspaceId: string): Promise<EnsureWorkspaceChecksResult> {
    return (
      this.api?.ensureWorkspaceChecks?.(workspaceId) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  setConversationTheme(id: string, themeId: string): Promise<void> {
    return this.api?.setConversationTheme(id, themeId) ?? Promise.resolve();
  }

  /** App-wide UI theme (single `AppConfig.themeId`, no per-workspace override). */
  setTheme(themeId: string): Promise<AppConfig> {
    return this.api?.setTheme(themeId) ?? Promise.resolve(structuredClone(FALLBACK_APP_CONFIG));
  }

  // ── Theme library (see src/main/ipc/handlers/themes.ts) ──

  listThemes(): Promise<ValkAdeThemeDocument[]> {
    return this.api?.listThemes?.() ?? Promise.resolve([]);
  }

  saveTheme(theme: ValkAdeThemeDocument): Promise<ThemeSaveResult> {
    return this.api?.saveTheme?.(theme) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  createTheme(payload: { name: string; mode: ThemeMode; fromThemeId?: string }): Promise<ThemeSaveResult> {
    return this.api?.createTheme?.(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  duplicateTheme(themeId: string, name: string): Promise<ThemeSaveResult> {
    return this.api?.duplicateTheme?.(themeId, name) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  deleteTheme(themeId: string): Promise<ThemeMutationResult> {
    return this.api?.deleteTheme?.(themeId) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  importThemeFile(): Promise<ThemeImportResult> {
    return this.api?.importThemeFile?.() ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  exportTheme(themeId: string): Promise<ThemeExportResult> {
    return this.api?.exportTheme?.(themeId) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  pickThemeAsset(themeId: string): Promise<ThemeAssetPickResult> {
    return this.api?.pickThemeAsset?.(themeId) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  /** Paint `theme` in every window without persisting; `null` returns to the saved theme. */
  previewTheme(theme: ValkAdeThemeDocument | null): Promise<void> {
    if (this.api?.previewTheme) {
      return this.api.previewTheme(theme);
    }
    // Browser dev fallback: preview locally only.
    this.themePreviewSubject.next(theme);
    return Promise.resolve();
  }

  getActiveConversationId(): Promise<string | null> {
    return this.api?.getActiveConversationId() ?? Promise.resolve(null);
  }

  /** Report the composer mode, Auto Run and Admin; main keeps the app window's for bridge tabs. */
  noteMainWindowComposer(composer: { mode: string; autoApply: boolean; admin: boolean; conversationId: string | null }): void {
    this.api?.noteMainWindowComposer?.(composer);
  }

  /** What the app's own main window has open; a dev bridge tab acting as it does not change this. */
  async getMainWindowView(): Promise<MainWindowView | null> {
    return (await this.api?.getMainWindowView?.()) ?? null;
  }

  loadConfig(): Promise<AppConfig> {
    return this.api?.loadConfig() ?? Promise.resolve(structuredClone(FALLBACK_APP_CONFIG));
  }

  saveConfig(config: AppConfig): Promise<AppConfig> {
    return this.api?.saveConfig(config) ?? Promise.resolve(structuredClone(config));
  }

  /** Tutorial events are separate from config-updated so they never replace dirty Settings drafts. */
  getTutorialSnapshot(): Promise<TutorialSnapshot> {
    return this.api?.getTutorialSnapshot?.() ?? Promise.resolve({
      progress: createDefaultTutorialProgress(), ownerId: null, requestedWindow: null,
    });
  }

  transitionTutorial(transition: TutorialTransition): Promise<TutorialTransitionResult> {
    return this.api?.transitionTutorial?.(transition) ?? this.getTutorialSnapshot().then((snapshot) => ({ applied: false, snapshot }));
  }

  claimTutorial(window: TutorialWindow): Promise<TutorialClaimResult> {
    return this.api?.claimTutorial?.(window) ?? this.getTutorialSnapshot().then((snapshot) => ({ acquired: false, snapshot }));
  }

  releaseTutorial(requestedWindow?: TutorialWindow): Promise<TutorialSnapshot> {
    return this.api?.releaseTutorial?.(requestedWindow) ?? this.getTutorialSnapshot();
  }

  setTutorialEnabled(enabled: boolean): Promise<TutorialTransitionResult> {
    return this.api?.setTutorialEnabled?.(enabled) ?? this.getTutorialSnapshot().then((snapshot) => ({ applied: false, snapshot }));
  }

  onTutorialUpdated(callback: (snapshot: TutorialSnapshot) => void): () => void {
    return this.api?.onTutorialUpdated?.((snapshot) => this.zone.run(() => callback(snapshot))) ?? (() => {});
  }

  getScreenshotStorageStats(): Promise<{ ok: true; stats: ScreenshotStorageStats } | { ok: false; error: string }> {
    return this.api?.getScreenshotStorageStats?.() ?? Promise.resolve({ ok: false, error: 'Screenshot storage is unavailable outside the desktop app.' });
  }

  runScreenshotCleanup(): Promise<{ ok: true; stats: ScreenshotStorageStats } | { ok: false; error: string }> {
    return this.api?.runScreenshotCleanup?.() ?? Promise.resolve({ ok: false, error: 'Screenshot cleanup is unavailable outside the desktop app.' });
  }

  clearScreenshots(): Promise<{ ok: true; stats: ScreenshotStorageStats } | { ok: false; error: string }> {
    return this.api?.clearScreenshots?.() ?? Promise.resolve({ ok: false, error: 'Screenshot storage is unavailable outside the desktop app.' });
  }

  getScreenshotAssetStatus(url: string): Promise<ScreenshotAssetStatus> {
    return this.api?.getScreenshotAssetStatus?.(url) ?? Promise.resolve({ state: 'missing' });
  }

  onScreenshotAssetsChanged(callback: () => void): () => void {
    return this.api?.onScreenshotAssetsChanged?.(() => this.zone.run(callback)) ?? (() => {});
  }

  setLastActiveConversation(workspaceKey: string, conversationId: string): Promise<AppConfig> {
    return (
      this.api?.setLastActiveConversation(workspaceKey, conversationId) ??
      Promise.resolve(structuredClone(FALLBACK_APP_CONFIG))
    );
  }

  patchWorkspaceMonacoScroll(
    workspaceId: string,
    relativePath: string,
    scroll: { scrollTop: number; scrollLeft: number } | null,
  ): Promise<void> {
    return this.api?.patchWorkspaceMonacoScroll(workspaceId, relativePath, scroll) ?? Promise.resolve();
  }

  patchWorkspaceOpenTabs(workspaceId: string, state: WorkspaceOpenTabsState | null): Promise<void> {
    return this.api?.patchWorkspaceOpenTabs(workspaceId, state) ?? Promise.resolve();
  }

  setActiveLlmModel(modelId: string): Promise<AppConfig> {
    return (
      this.api?.setActiveLlmModel(modelId) ??
      Promise.resolve({ ...structuredClone(FALLBACK_APP_CONFIG), activeLlmModelId: modelId })
    );
  }

  selectLlmSourceModel(payload: {
    providerId: string;
    model: string;
    name?: string;
    contextWindowTokens?: number;
  }): Promise<AppConfig | null> {
    return this.api?.selectLlmSourceModel(payload) ?? Promise.resolve(null);
  }

  patchHealthMonitor(patch: Partial<HealthMonitorConfig>): Promise<AppConfig> {
    return (
      this.api?.patchHealthMonitor(patch) ??
      Promise.resolve({
        ...structuredClone(FALLBACK_APP_CONFIG),
        healthMonitor: { ...FALLBACK_APP_CONFIG.healthMonitor, ...patch },
      })
    );
  }

  setConfirmMove(enabled: boolean): Promise<AppConfig> {
    return (
      this.api?.setConfirmMove(enabled) ??
      Promise.resolve({ ...structuredClone(FALLBACK_APP_CONFIG), confirmMove: enabled !== false })
    );
  }

  llamaServerStart(payload: { modelId: string; config: AppConfig }): Promise<LlamaServerStartResult> {
    return this.api?.llamaServerStart(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  llamaServerStop(payload: { modelId: string; config: AppConfig }): Promise<{ ok: true }> {
    return this.api?.llamaServerStop(payload) ?? Promise.resolve({ ok: true });
  }

  async llamaServerStatus(payload: { modelId: string; config: AppConfig }): Promise<LlamaServerStatusResult> {
    const result =
      (await this.api?.llamaServerStatus(payload)) ?? ({ ok: false, error: 'API not available' } as const);
    if (result.ok) {
      this.ingestStatusReasoning(result);
    }
    return result;
  }

  async embeddingsStatus(): Promise<EmbeddingsStatusResult | { ok: false; error: string }> {
    return (
      this.api?.embeddingsStatus() ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  mcpStatus(): Promise<{ ok: true; status: McpHostStatus } | { ok: false; error: string }> {
    return this.api?.mcpStatus() ?? Promise.resolve({ ok: false as const, error: 'API not available' });
  }

  mcpOauthStart(serverId: string): Promise<{ ok: true; config: AppConfig } | { ok: false; error: string }> {
    return this.api?.mcpOauthStart(serverId) ?? Promise.resolve({ ok: false as const, error: 'API not available' });
  }

  mcpRememberDecision(payload: {
    serverId: string;
    decision: 'allow' | 'deny' | 'allow-all';
    toolName?: string;
  }): Promise<{ ok: true; config: AppConfig } | { ok: false; error: string }> {
    return this.api?.mcpRememberDecision(payload) ?? Promise.resolve({ ok: false as const, error: 'API not available' });
  }

  async refreshChatTemplateReasoning(modelId: string): Promise<ChatTemplateReasoningCaps | null> {
    const id = modelId.trim();
    if (!id) {
      return null;
    }
    const result = await this.api?.llamaServerChatTemplateReasoning({ modelId: id });
    if (!result || !result.ok) {
      return this.chatTemplateReasoningSubject.value[id] ?? null;
    }
    this.patchChatTemplateReasoning(id, result.chatTemplateReasoning ?? undefined);
    this.patchLlamaServerNctx(id, result.nCtx ?? undefined);
    return result.chatTemplateReasoning;
  }

  private ingestStatusReasoning(result: Extract<LlamaServerStatusResult, { ok: true }>): void {
    if (result.chatTemplateReasoning) {
      this.patchChatTemplateReasoning(result.modelId, result.chatTemplateReasoning);
    } else if (!result.starting && (result.chat.health === 'stopped' || result.chat.health === 'error')) {
      this.patchChatTemplateReasoning(result.modelId, undefined);
    }
    if (result.nCtx != null && result.nCtx > 0) {
      this.patchLlamaServerNctx(result.modelId, result.nCtx);
    } else if (!result.starting && (result.chat.health === 'stopped' || result.chat.health === 'error')) {
      this.patchLlamaServerNctx(result.modelId, undefined);
    }
  }

  private patchChatTemplateReasoning(modelId: string, caps: ChatTemplateReasoningCaps | undefined): void {
    const prev = this.chatTemplateReasoningSubject.value;
    if (!caps) {
      if (!(modelId in prev)) {
        return;
      }
      const next = { ...prev };
      delete next[modelId];
      this.chatTemplateReasoningSubject.next(next);
      return;
    }
    this.chatTemplateReasoningSubject.next({ ...prev, [modelId]: caps });
  }

  private patchLlamaServerNctx(modelId: string, nCtx: number | undefined): void {
    const prev = this.llamaServerNctxSubject.value;
    if (nCtx == null || nCtx < 1) {
      if (!(modelId in prev)) {
        return;
      }
      const next = { ...prev };
      delete next[modelId];
      this.llamaServerNctxSubject.next(next);
      return;
    }
    if (prev[modelId] === nCtx) {
      return;
    }
    this.llamaServerNctxSubject.next({ ...prev, [modelId]: nCtx });
  }

  /** Overlay a live context window (llama.cpp ``n_ctx`` or LM Studio loaded context) for the context meter. */
  applyLiveContextWindow(modelId: string, nCtx: number | null | undefined): void {
    this.patchLlamaServerNctx(modelId, nCtx != null && nCtx > 0 ? nCtx : undefined);
  }

  llamaServerFlagCatalog(): Promise<{ ok: true; catalog: LlamaFlagCatalog } | { ok: false; error: string }> {
    return this.api?.llamaServerFlagCatalog() ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  /** Per-card VRAM, leaving out what ``modelId``'s own chat server holds: its next start replaces it. */
  llamaServerVramUsage(payload: { modelId?: string } = {}): Promise<GpuVramCardUsage[]> {
    return this.api?.llamaServerVramUsage?.(payload) ?? Promise.resolve([]);
  }

  llamaServerGgufSize(payload: { path: string }): Promise<number | null> {
    return this.api?.llamaServerGgufSize?.(payload) ?? Promise.resolve(null);
  }

  llamaServerGgufProfile(payload: { path: string }): Promise<GgufProfile | null> {
    return this.api?.llamaServerGgufProfile?.(payload) ?? Promise.resolve(null);
  }

  llamaServerTotalRam(): Promise<number | null> {
    return this.api?.llamaServerTotalRam?.() ?? Promise.resolve(null);
  }

  /** Every managed llama-server main knows, with its state and the console text it has kept. */
  llamaServerConsoles(): Promise<LlamaServerConsoleSnapshot[]> {
    return this.api?.llamaServerConsoles?.() ?? Promise.resolve([]);
  }

  llamaServerLaunchedCommand(payload: {
    modelId: string;
  }): Promise<{ ok: true; command: string | null } | { ok: false; error: string }> {
    return this.api?.llamaServerLaunchedCommand(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  llamacppManagedListModels(payload: {
    modelId: string;
    config: AppConfig;
  }): Promise<LlamacppManagedListModelsResult> {
    return (
      this.api?.llamacppManagedListModels(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  /** Can the selected (non-managed) chat source take a request right now? */
  llmSourcePing(payload: { modelId: string; config: AppConfig }): Promise<LlmSourcePingResult> {
    return this.api?.llmSourcePing(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  llamacppOpenAiListModels(payload: { baseUrl: string; apiKey: string }): Promise<LlamacppManagedListModelsResult> {
    return (
      this.api?.llamacppOpenAiListModels(payload) ?? Promise.resolve({ ok: false, error: 'API not available' })
    );
  }

  openRouterListModels(payload: { baseUrl: string; apiKey: string }): Promise<OpenRouterListModelsResult> {
    return this.api?.openRouterListModels(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  anthropicStatus(payload?: { refresh?: boolean }): Promise<AnthropicListModelsResult> {
    return this.api?.anthropicStatus(payload) ?? Promise.resolve(ANTHROPIC_API_UNAVAILABLE);
  }

  /** Hands the key to main, which checks it, encrypts it, and keeps it; it is not returned. */
  anthropicSetApiKey(payload: { apiKey: string }): Promise<AnthropicListModelsResult> {
    return this.api?.anthropicSetApiKey(payload) ?? Promise.resolve(ANTHROPIC_API_UNAVAILABLE);
  }

  anthropicClearApiKey(): Promise<AnthropicListModelsResult> {
    return this.api?.anthropicClearApiKey() ?? Promise.resolve(ANTHROPIC_API_UNAVAILABLE);
  }

  anthropicSetModel(payload: { modelId: string }): Promise<AnthropicSetModelResult> {
    return this.api?.anthropicSetModel(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  claudeCliStatus(payload?: { refresh?: boolean }): Promise<ClaudeCliStatusResult> {
    const fallbackStatus: ClaudeCliStatus = {
      installed: false,
      cliPath: '',
      cliVersion: '',
      loggedIn: false,
      authMethod: '',
      email: '',
      orgName: '',
      subscriptionType: '',
      configDir: '~/.claude',
      models: [],
      billingGuardActive: true,
      usage: {
        fiveHour: { status: 'unknown' },
        sevenDay: { status: 'unknown' },
        window5hTurns: 0,
        window5hTokens: 0,
        window5hCacheReadTokens: 0,
        weeklyTurns: 0,
        weeklyTokens: 0,
        weeklyCacheReadTokens: 0,
        updatedAt: 0,
      },
    };
    return (
      this.api?.claudeCliStatus(payload) ??
      Promise.resolve({ ok: false, error: 'API not available', status: fallbackStatus })
    );
  }

  claudeCliSetModel(payload: { modelId: string }): Promise<ClaudeCliMutationResult> {
    return this.api?.claudeCliSetModel(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  claudeCliSetEffort(payload: { effort: string }): Promise<ClaudeCliMutationResult> {
    return this.api?.claudeCliSetEffort(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  claudeCliUpdateSettings(payload: { settings: Partial<ClaudeCliSettings> }): Promise<ClaudeCliMutationResult> {
    return this.api?.claudeCliUpdateSettings(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  claudeCliLogin(): Promise<ClaudeCliMutationResult> {
    return this.api?.claudeCliLogin() ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  claudeCliCheckUpdate(payload?: { refresh?: boolean }): Promise<ClaudeCliUpdateState | null> {
    return this.api?.claudeCliCheckUpdate(payload) ?? Promise.resolve(null);
  }

  claudeCliRunUpdate(): Promise<ClaudeCliUpdateState | null> {
    return this.api?.claudeCliRunUpdate() ?? Promise.resolve(null);
  }

  /** Update progress and results from main; subscribed once, for the life of the window. */
  onClaudeCliUpdateState(callback: (state: ClaudeCliUpdateState) => void): void {
    this.api?.onClaudeCliUpdateState?.((_event, state) => this.zone.run(() => callback(state)));
  }

  lmStudioListModels(payload: { baseUrl: string; apiKey?: string }): Promise<LmStudioListModelsResult> {
    return this.api?.lmStudioListModels(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  lmStudioLoadModel(payload: {
    baseUrl: string;
    model: string;
    apiKey?: string;
    options?: LmStudioLoadOptions;
  }): Promise<LmStudioMutationResult> {
    return this.api?.lmStudioLoadModel(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  lmStudioUnloadModel(payload: {
    baseUrl: string;
    instanceId: string;
    apiKey?: string;
  }): Promise<LmStudioMutationResult> {
    return this.api?.lmStudioUnloadModel(payload) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  openAiCompatListModels(endpoint: OpenAiCompatEndpoint): Promise<OpenAiCompatListResult> {
    return this.api?.openAiCompatListModels({ endpoint }) ?? Promise.resolve({ ok: false, error: 'API not available' });
  }

  openAiCompatTest(endpoint: OpenAiCompatEndpoint, model: string): Promise<OpenAiCompatTestResult | null> {
    return this.api?.openAiCompatTest({ endpoint, model }) ?? Promise.resolve(null);
  }

  openSettingsWindow(tab?: string): void {
    this.api?.openSettingsWindow(tab);
  }

  closeSettingsWindow(): void {
    this.api?.closeSettingsWindow();
  }

  notifySettingsWindowReady(): void {
    this.api?.notifySettingsWindowReady?.();
  }

  openHealthWindow(): void {
    this.api?.openHealthWindow();
  }

  openDocumentation(): void {
    this.api?.openDocumentation();
  }

  runScript(script: string, language: string, workspacePath: string): Promise<{ stdout: string; stderr: string; exitCode?: number }> {
    return this.api?.runScript(script, language, workspacePath) ?? Promise.resolve({ stdout: '', stderr: 'API not available' });
  }

  runScriptInteractive(script: string, language: string, workspacePath: string): Promise<{ processId: string | null; success: boolean; error?: string }> {
    return this.api?.runScriptInteractive(script, language, workspacePath) ?? Promise.resolve({ processId: null, success: false, error: 'API not available' });
  }

  sendScriptInput(processId: string, input: string): Promise<{ success: boolean; error?: string }> {
    return this.api?.sendScriptInput(processId, input) ?? Promise.resolve({ success: false, error: 'API not available' });
  }

  endScript(processId: string): Promise<{ success: boolean; error?: string }> {
    return this.api?.endScript(processId) ?? Promise.resolve({ success: false, error: 'API not available' });
  }

  workspacePtySpawn(
    workspaceRoot: string,
    cwd: string,
    cols: number,
    rows: number,
  ): Promise<{ success: true; sessionId: string } | { success: false; error: string }> {
    return (
      this.api?.workspacePtySpawn(workspaceRoot, cwd, cols, rows) ??
      Promise.resolve({ success: false as const, error: 'API not available' })
    );
  }

  workspacePtyWrite(sessionId: string, data: string): void {
    this.api?.workspacePtyWrite(sessionId, data);
  }

  workspacePtyResize(sessionId: string, cols: number, rows: number): Promise<{ success: boolean; error?: string }> {
    return (
      this.api?.workspacePtyResize(sessionId, cols, rows) ??
      Promise.resolve({ success: false, error: 'API not available' })
    );
  }

  workspacePtyKill(sessionId: string): Promise<{ success: boolean; error?: string }> {
    return this.api?.workspacePtyKill(sessionId) ?? Promise.resolve({ success: false, error: 'API not available' });
  }

  workspacePtyKillAll(): Promise<{ success: boolean }> {
    return this.api?.workspacePtyKillAll() ?? Promise.resolve({ success: false });
  }

  /** Claude terminals that are running, detached, or finished recently (for a dock that just mounted). */
  claudeTtyList(): Promise<ClaudeTtySessionInfo[]> {
    return this.api?.claudeTtyList?.() ?? Promise.resolve([]);
  }

  /** Raw output a Claude terminal printed so far (its tab mounts after the command started). */
  claudeTtyReplay(sessionId: string): Promise<string> {
    return this.api?.claudeTtyReplay?.(sessionId) ?? Promise.resolve('');
  }

  claudeTtyMarkVisible(sessionId: string): Promise<void> {
    return this.api?.claudeTtyMarkVisible?.(sessionId) ?? Promise.resolve();
  }

  claudeTtyForget(sessionId: string): Promise<void> {
    return this.api?.claudeTtyForget?.(sessionId) ?? Promise.resolve();
  }

  claudeTtyKill(sessionId: string): Promise<boolean> {
    return this.api?.claudeTtyKill?.(sessionId) ?? Promise.resolve(false);
  }

  healthMetrics(): Promise<HealthMetricsSnapshot | null> {
    return this.api?.healthMetrics() ?? Promise.resolve(null);
  }

  listCudaGpus(): Promise<CudaGpuDevice[]> {
    return this.api?.listCudaGpus?.() ?? Promise.resolve([]);
  }

  healthRuntimeSnapshot(): Promise<RuntimeHealthSnapshot | null> {
    return this.api?.healthRuntimeSnapshot?.() ?? Promise.resolve(null);
  }

  /** Whether the Python sidecar is still booting; `ready` when there is no app to ask. */
  sidecarStartupState(): Promise<import('@shared/index').SidecarStartupState> {
    return this.api?.sidecarStartupState?.() ?? Promise.resolve('ready');
  }

  onSidecarStartupState(callback: (state: import('@shared/index').SidecarStartupState) => void): () => void {
    const handler = (_event: unknown, state: import('@shared/index').SidecarStartupState) => {
      this.zone.run(() => callback(state));
    };
    this.api?.onSidecarStartupState?.(handler);
    return () => this.api?.offSidecarStartupState?.(handler);
  }

  getLspDashboardStatus(
    sessionId: string,
  ): Promise<{ ok: true; status: LspDashboardStatus } | { ok: false; error: string }> {
    return (
      this.api?.getLspDashboardStatus?.(sessionId) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  /** Starts LSP if needed and opens/syncs the file from disk (Python ``/lsp/diagnostics`` warm path). */
  warmLspForActiveFile(
    sessionId: string,
    relativePath: string,
    encoding?: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.warmLspForActiveFile?.(sessionId, relativePath, encoding) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  /** Start the given LSP subprocess if needed (``POST /lsp/warm-server``; no document open). */
  warmLspServer(sessionId: string, server: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.warmLspServer?.(sessionId, server) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  /** Stop and start the given LSP subprocess, e.g. after a crash (``POST /lsp/restart-server``). */
  restartLspServer(sessionId: string, server: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.restartLspServer?.(sessionId, server) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  /** Workspace Monaco hover via Python ``POST /lsp/hover`` (1-based line/column). */
  lspEditorHover(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; markdown: string | null; range?: { startLineNumber: number; startColumn: number; endLineNumber: number; endColumn: number } | null; syncedFromDisk?: boolean } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorHover?.(sessionId, relativePath, line, character, documentText, skipDocumentSync === true) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorDefinition(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<
    | { ok: true; locations: LspEditorLocationPayload[]; syncedFromDisk?: boolean }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorDefinition?.(
        sessionId,
        relativePath,
        line,
        character,
        documentText,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorReferences(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    includeDeclaration: boolean,
    skipDocumentSync?: boolean,
  ): Promise<
    | { ok: true; locations: LspEditorLocationPayload[] }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorReferences?.(
        sessionId,
        relativePath,
        line,
        character,
        documentText,
        includeDeclaration,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorDocumentSymbols(
    sessionId: string,
    relativePath: string,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<
    | {
        ok: true;
        hierarchical: LspEditorDocumentSymbolPayload[];
        flat: LspEditorFlatSymbolPayload[];
      }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorDocumentSymbols?.(sessionId, relativePath, documentText, skipDocumentSync === true) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorCompletion(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    triggerKind: number,
    triggerCharacter: string | null,
    skipDocumentSync?: boolean,
  ): Promise<
    | { ok: true; isIncomplete: boolean; items: LspEditorCompletionItemPayload[]; syncedFromDisk?: boolean }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorCompletion?.(
        sessionId,
        relativePath,
        line,
        character,
        documentText,
        triggerKind,
        triggerCharacter,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorRename(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    newName: string,
    skipDocumentSync?: boolean,
  ): Promise<
    | { ok: true; workspaceEdit: LspWorkspaceEditPayload | null }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorRename?.(
        sessionId,
        relativePath,
        line,
        character,
        documentText,
        newName,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorSemanticTokensLegend(
    sessionId: string,
    server: string,
  ): Promise<{ ok: true; legend: LspSemanticTokensLegendPayload } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorSemanticTokensLegend?.(sessionId, server) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorSemanticTokensFull(
    sessionId: string,
    relativePath: string,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; payload: LspSemanticTokensFullPayload } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorSemanticTokensFull?.(sessionId, relativePath, documentText, skipDocumentSync === true) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorDiagnostics(
    sessionId: string,
    relativePath: string,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<
    | { ok: true; diagnostics: import('@shared/index').LspEditorDiagnostic[]; generation: number; epoch?: number; syncedFromDisk?: boolean }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorDiagnostics?.(sessionId, relativePath, documentText, skipDocumentSync === true) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspDiagnosticsGeneration(
    sessionId: string,
    relativePath: string,
  ): Promise<{ ok: true; generation: number; count: number; epoch?: number } | { ok: false; error: string }> {
    return (
      this.api?.lspDiagnosticsGeneration?.(sessionId, relativePath) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorDidClose(
    sessionId: string,
    relativePath: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorDidClose?.(sessionId, relativePath) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorDidSave(
    sessionId: string,
    relativePath: string,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorDidSave?.(sessionId, relativePath) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorSignatureHelp(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    triggerCharacter: string | null,
    isRetrigger: boolean,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; signatureHelp: Record<string, unknown> | null } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorSignatureHelp?.(
        sessionId,
        relativePath,
        line,
        character,
        documentText,
        triggerCharacter,
        isRetrigger,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorDocumentHighlight(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; highlights: Array<{ range: LspEditorIRangePayload; kind?: number }> } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorDocumentHighlight?.(
        sessionId,
        relativePath,
        line,
        character,
        documentText,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorCompletionResolve(
    sessionId: string,
    relativePath: string,
    item: Record<string, unknown>,
  ): Promise<{ ok: true; item: LspEditorCompletionItemPayload } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorCompletionResolve?.(sessionId, relativePath, item) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorCodeAction(
    sessionId: string,
    relativePath: string,
    startLine: number,
    startCharacter: number,
    endLine: number,
    endCharacter: number,
    documentText: string,
    diagnostics: import('@shared/index').LspEditorDiagnostic[],
    skipDocumentSync?: boolean,
  ): Promise<
    | { ok: true; actions: Array<{ title: string; kind: string; isPreferred?: boolean; edit?: LspWorkspaceEditPayload }> }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorCodeAction?.(
        sessionId,
        relativePath,
        startLine,
        startCharacter,
        endLine,
        endCharacter,
        documentText,
        diagnostics,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorFormatting(
    sessionId: string,
    relativePath: string,
    documentText: string,
    tabSize: number,
    insertSpaces: boolean,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; edits: LspEditorTextEditPayload[] } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorFormatting?.(
        sessionId,
        relativePath,
        documentText,
        tabSize,
        insertSpaces,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorRangeFormatting(
    sessionId: string,
    relativePath: string,
    startLine: number,
    startCharacter: number,
    endLine: number,
    endCharacter: number,
    documentText: string,
    tabSize: number,
    insertSpaces: boolean,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; edits: LspEditorTextEditPayload[] } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorRangeFormatting?.(
        sessionId,
        relativePath,
        startLine,
        startCharacter,
        endLine,
        endCharacter,
        documentText,
        tabSize,
        insertSpaces,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorOnTypeFormatting(
    sessionId: string,
    relativePath: string,
    line: number,
    character: number,
    ch: string,
    documentText: string,
    tabSize: number,
    insertSpaces: boolean,
    skipDocumentSync?: boolean,
  ): Promise<{ ok: true; edits: LspEditorTextEditPayload[] } | { ok: false; error: string }> {
    return (
      this.api?.lspEditorOnTypeFormatting?.(
        sessionId,
        relativePath,
        line,
        character,
        ch,
        documentText,
        tabSize,
        insertSpaces,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorInlayHints(
    sessionId: string,
    relativePath: string,
    startLine: number,
    startCharacter: number,
    endLine: number,
    endCharacter: number,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<
    | {
        ok: true;
        hints: Array<{
          position: { lineNumber: number; column: number };
          label: string;
          kind?: number;
          paddingLeft?: boolean;
          paddingRight?: boolean;
          tooltip?: string | { value: string; isTrusted?: boolean };
        }>;
      }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorInlayHints?.(
        sessionId,
        relativePath,
        startLine,
        startCharacter,
        endLine,
        endCharacter,
        documentText,
        skipDocumentSync === true,
      ) ?? Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorCodeLens(
    sessionId: string,
    relativePath: string,
    documentText: string,
    skipDocumentSync?: boolean,
  ): Promise<
    | {
        ok: true;
        lenses: Array<{
          range: LspEditorIRangePayload;
          command?: { title: string; command: string; arguments?: unknown };
          data?: unknown;
        }>;
      }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorCodeLens?.(sessionId, relativePath, documentText, skipDocumentSync === true) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorCodeLensResolve(
    sessionId: string,
    relativePath: string,
    lens: Record<string, unknown>,
  ): Promise<
    | {
        ok: true;
        lens: {
          range: LspEditorIRangePayload;
          command?: { title: string; command: string; arguments?: unknown };
          data?: unknown;
        } | null;
      }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorCodeLensResolve?.(sessionId, relativePath, lens) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorFeature<F extends LspEditorFeature>(
    sessionId: string,
    relativePath: string,
    feature: F,
    params: Record<string, unknown>,
    documentText: string,
    skipDocumentSync = false,
  ): Promise<LspEditorFeatureResponse<F>> {
    return (
      this.api?.lspEditorFeature?.(sessionId, relativePath, feature, params, documentText, skipDocumentSync) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspWorkspaceSymbols(
    sessionId: string,
    server: string,
    query: string,
  ): Promise<{ ok: true; symbols: LspWireLocation[] } | { ok: false; error: string }> {
    return (
      this.api?.lspWorkspaceSymbols?.(sessionId, server, query) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspWillRenameFiles(
    sessionId: string,
    files: LspFileRenameIpc[],
  ): Promise<{ ok: true; changes: Record<string, LspWireTextEdit[]> } | { ok: false; error: string }> {
    return (
      this.api?.lspWillRenameFiles?.(sessionId, files) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspDidRenameFiles(sessionId: string, files: LspFileRenameIpc[]): Promise<{ ok: true } | { ok: false; error: string }> {
    return (
      this.api?.lspDidRenameFiles?.(sessionId, files) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspEditorSemanticTokensDelta(
    sessionId: string,
    relativePath: string,
    previousResultId: string,
    documentText: string,
    skipDocumentSync = false,
  ): Promise<
    | {
        ok: true;
        payload: {
          legend: { tokenTypes: string[]; tokenModifiers: string[] };
          resultId: string | null;
          edits: unknown[];
          data?: number[];
        };
      }
    | { ok: false; error: string }
  > {
    return (
      this.api?.lspEditorSemanticTokensDelta?.(sessionId, relativePath, previousResultId, documentText, skipDocumentSync) ??
      Promise.resolve({ ok: false as const, error: 'API not available' })
    );
  }

  lspDiagnosticsWatchStart(sessionId: string, relativePath: string): void {
    this.api?.lspDiagnosticsWatchStart?.(sessionId, relativePath);
  }

  lspDiagnosticsWatchStop(): void {
    this.api?.lspDiagnosticsWatchStop?.();
  }

  onLspDiagnosticsUpdated(callback: (payload: { sessionId: string; relativePath: string; generation: number; epoch?: number }) => void): () => void {
    if (!this.api?.onLspDiagnosticsUpdated) {
      return () => {};
    }
    const handler = (_event: unknown, payload: { sessionId: string; relativePath: string; generation: number; epoch?: number }) => {
      this.zone.run(() => callback(payload));
    };
    // A destroyed editor that kept listening would answer for a file of the same name in the next
    // workspace and stop the live editor's diagnostics watch.
    const stop = this.api.onLspDiagnosticsUpdated(handler);
    return typeof stop === 'function' ? stop : () => {};
  }

  /** Language servers that restarted, with new settings after Settings → Apply or from a manual restart. */
  onLspSettingsApplied(callback: (servers: string[]) => void): () => void {
    return this.api?.onLspSettingsApplied?.((payload) => this.zone.run(() => callback(payload.servers ?? []))) ?? (() => {});
  }

  healthLogsRecent(limit: number): Promise<HealthLogRecord[]> {
    return this.api?.healthLogsRecent(limit).then((r) => r.records) ?? Promise.resolve([]);
  }

  healthSetLogLevel(level: string): Promise<void> {
    return (this.api?.healthSetLogLevel(level) ?? Promise.resolve({ ok: true })).then(() => undefined);
  }

  healthLogsSubscribe(): void {
    this.api?.healthLogsSubscribe();
  }

  healthLogsUnsubscribe(): void {
    this.api?.healthLogsUnsubscribe();
  }

  closeHealthWindow(): void {
    this.api?.closeHealthWindow();
  }

  /** The active workspace's own basedpyright config (``pyrightconfig.json`` or a pyproject table), if any. */
  lspPythonProjectConfig(): Promise<{
    ok: boolean;
    error?: string;
    workspacePath: string;
    config: import('@shared/lsp-settings').PythonProjectConfigInfo | null;
  }> {
    return (
      this.api?.lspPythonProjectConfig() ??
      Promise.resolve({ ok: false, error: 'No Electron API', workspacePath: '', config: null })
    );
  }

  /** Which of these Java folders have no Java executable, so the Java server would refuse to start. */
  lspJavaCheckJdks(
    jdkHome: string,
    runtimes: string[],
  ): Promise<{ ok: true; check: import('@shared/lsp-settings').JavaJdkCheck } | { ok: false; error: string }> {
    return (
      this.api?.lspJavaCheckJdks(jdkHome, runtimes) ?? Promise.resolve({ ok: false, error: 'No Electron API' })
    );
  }

  depsList(): Promise<{
    ok: boolean;
    dependencies: import('@shared/index').DependencyInfo[];
    error?: string;
    warning?: string;
  }> {
    return (
      this.api?.depsList() ?? Promise.resolve({ ok: false, dependencies: [], error: 'No Electron API' })
    );
  }

  depsInstall(
    depId: import('@shared/index').DependencyId,
    variant?: string | null,
    channel?: import('@shared/index').LlamaServerChannel | null,
  ) {
    return (
      (channel != null ? this.api?.depsInstall(depId, variant ?? null, channel) : this.api?.depsInstall(depId, variant ?? null)) ??
      Promise.resolve({ ok: false, error: 'No Electron API' })
    );
  }

  depsReinstall(
    depId: import('@shared/index').DependencyId,
    variant?: string | null,
    channel?: import('@shared/index').LlamaServerChannel | null,
  ) {
    return (
      (channel != null ? this.api?.depsReinstall(depId, variant ?? null, channel) : this.api?.depsReinstall(depId, variant ?? null)) ??
      Promise.resolve({ ok: false, error: 'No Electron API' })
    );
  }

  depsDelete(depId: import('@shared/index').DependencyId) {
    return this.api?.depsDelete(depId) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  /** Stop a running install; it removes its partial files before reporting ``cancelled``. */
  depsCancel(depId: import('@shared/index').DependencyId): Promise<{ ok: boolean; error?: string }> {
    return this.api?.depsCancel?.(depId) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  /** Show the dependency's installed path in the OS file manager. */
  depsReveal(depId: import('@shared/index').DependencyId): Promise<{ ok: boolean; error?: string }> {
    return this.api?.depsReveal?.(depId) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  openDependenciesWindow(): void {
    this.api?.openDependenciesWindow();
  }

  closeDependenciesWindow(): void {
    this.api?.closeDependenciesWindow();
  }

  onDepsProgress(callback: (data: import('@shared/index').DependencyProgressEvent) => void): () => void {
    const handler = (_event: unknown, data: import('@shared/index').DependencyProgressEvent) => {
      this.zone.run(() => callback(data));
    };
    this.api?.onDepsProgress?.(handler);
    return () => this.api?.offDepsProgress?.(handler);
  }

  appVersion(): Promise<string> {
    return this.api?.appVersion?.() ?? Promise.resolve('');
  }

  updaterListReleases(force = false): Promise<import('@shared/app-updater').AppReleaseListResult> {
    return (
      this.api?.updaterListReleases?.(force) ??
      Promise.resolve({ ok: false, currentVersion: '', releases: [], error: 'No Electron API' })
    );
  }

  updaterGetState(): Promise<import('@shared/app-updater').AppUpdateState | null> {
    return this.api?.updaterGetState() ?? Promise.resolve(null);
  }

  updaterDownload(version: string): Promise<import('@shared/app-updater').AppUpdateActionResult> {
    return this.api?.updaterDownload(version) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  updaterCancel(): Promise<import('@shared/app-updater').AppUpdateActionResult> {
    return this.api?.updaterCancel() ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  updaterInstallNow(): Promise<import('@shared/app-updater').AppUpdateActionResult> {
    return this.api?.updaterInstallNow() ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  updaterInstallOnQuit(): Promise<import('@shared/app-updater').AppUpdateActionResult> {
    return this.api?.updaterInstallOnQuit() ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  openUpdaterWindow(): void {
    this.api?.openUpdaterWindow();
  }

  closeUpdaterWindow(): void {
    this.api?.closeUpdaterWindow();
  }

  onUpdaterState(callback: (state: import('@shared/app-updater').AppUpdateState) => void): () => void {
    const handler = (_event: unknown, state: import('@shared/app-updater').AppUpdateState) => {
      this.zone.run(() => callback(state));
    };
    this.api?.onUpdaterState?.(handler);
    return () => this.api?.offUpdaterState?.(handler);
  }

  /** Open or focus the assistant window. */
  openAssistantWindow(): void {
    this.api?.openAssistantWindow?.();
  }

  /** From the assistant window: show, reveal or reopen the main window. */
  openMainWindow(): void {
    this.api?.openMainWindow?.();
  }

  assistantSnapshot(): Promise<import('@shared/types/assistant').AssistantSnapshot | null> {
    return this.api?.assistantSnapshot?.() ?? Promise.resolve(null);
  }

  /** Newest `limit` moments before entry `before` (or the newest of all), oldest first. */
  assistantLog(limit: number, before?: string): Promise<import('@shared/types/assistant').AssistantLogEntry[]> {
    return this.api?.assistantLog?.(limit, before) ?? Promise.resolve([]);
  }

  assistantSend(
    text: string,
    options: import('@shared/types/assistant').AssistantSendOptions,
  ): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantSend?.(text, options) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantStop(): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantStop?.() ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantSetProject(projectId: string | null): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantSetProject?.(projectId) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantAnswer(
    answer: import('@shared/types/assistant').AssistantApprovalAnswer,
  ): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantAnswer?.(answer) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantSetAutoRun(on: boolean): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantSetAutoRun?.(on) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  /** Unified diff of one file a turn changed; empty when it is no longer available. */
  assistantEditDiff(turnId: string, relativePath: string): Promise<string> {
    return this.api?.assistantEditDiff?.(turnId, relativePath) ?? Promise.resolve('');
  }

  /** One of the assistant's agents with every word sent to and by it; null when it is not known. */
  assistantAgent(agentId: string): Promise<import('@shared/types/assistant').AssistantAgentDetail | null> {
    return this.api?.assistantAgent?.(agentId) ?? Promise.resolve(null);
  }

  /** Stops an agent; a lead's whole team with it. */
  assistantAgentStop(agentId: string): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantAgentStop?.(agentId) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  /** Unified diff of one file an agent changed; empty when it is no longer available. */
  assistantAgentDiff(agentId: string, relativePath: string): Promise<string> {
    return this.api?.assistantAgentDiff?.(agentId, relativePath) ?? Promise.resolve('');
  }

  /** What the assistant remembers, and whether memory is on. */
  assistantMemories(): Promise<import('@shared/types/assistant').AssistantMemories> {
    return this.api?.assistantMemories?.() ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantMemoryEdit(id: string, text: string): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantMemoryEdit?.(id, text) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantMemoryRemove(id: string): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantMemoryRemove?.(id) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  assistantMemoryOn(on: boolean): Promise<import('@shared/types/assistant').AssistantResult> {
    return this.api?.assistantMemoryOn?.(on) ?? Promise.resolve({ ok: false, error: 'No Electron API' });
  }

  onAssistantChanged(callback: (snapshot: import('@shared/types/assistant').AssistantSnapshot) => void): () => void {
    const handler = (_event: unknown, snapshot: import('@shared/types/assistant').AssistantSnapshot) => {
      this.zone.run(() => callback(snapshot));
    };
    this.api?.onAssistantChanged?.(handler);
    return () => this.api?.offAssistantChanged?.(handler);
  }

  onAssistantLogEntry(callback: (entry: import('@shared/types/assistant').AssistantLogEntry) => void): () => void {
    const handler = (_event: unknown, entry: import('@shared/types/assistant').AssistantLogEntry) => {
      this.zone.run(() => callback(entry));
    };
    this.api?.onAssistantLogEntry?.(handler);
    return () => this.api?.offAssistantLogEntry?.(handler);
  }

  windowMinimize(): void {
    this.api?.windowMinimize();
  }

  windowToggleMaximize(): void {
    this.api?.windowToggleMaximize();
  }

  windowClose(): void {
    this.api?.windowClose();
  }

  appQuit(): void {
    this.api?.appQuit();
  }

  /** Answer a held close: `true` closes the app and stops the running agents. */
  answerAppCloseConfirm(proceed: boolean): void {
    this.api?.answerAppCloseConfirm?.(proceed);
  }

  windowIsMaximized(): Promise<boolean> {
    return this.api?.windowIsMaximized() ?? Promise.resolve(false);
  }

  /** OS-installed fonts for the Settings → General font pickers. Empty array if unavailable. */
  listSystemFonts(): Promise<SystemFontInfo[]> {
    return this.api?.listSystemFonts() ?? Promise.resolve([]);
  }
}
