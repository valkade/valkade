import type { JavaJdkCheck, PythonProjectConfigInfo } from '@shared/lsp-settings';
import type { ScreenshotAssetStatus, ScreenshotStorageStats } from '@shared/screenshot-retention';
import type {
  TutorialClaimResult,
  TutorialSnapshot,
  TutorialTransition,
  TutorialTransitionResult,
  TutorialWindow,
} from '@shared/types/tutorial';

import type {
  AcceptCommandPayload,
  AppConfig,
  ChatStructuredContentPart,
  Conversation,
  ConversationMeta,
  DeleteConfirmPayload,
  FileEntry,
  HealthLogRecord,
  HealthMetricsSnapshot,
  HealthMonitorConfig,
  RuntimeHealthSnapshot,
  CudaGpuDevice,
  LspDashboardStatus,
  LlamaServerConsoleSnapshot,
  LlamaServerLifecycleEvent,
  LlamaServerOutputEvent,
  LlamaServerProcessExitEvent,
  LlamaServerStartResult,
  LlamaServerStatusResult,
  EmbeddingsStatusResult,
  GgufProfile,
  GpuVramCardUsage,
  LlamaFlagCatalog,
  LlamacppManagedListModelsResult,
  OpenRouterListModelsResult,
  AnthropicListModelsResult,
  AnthropicSetModelResult,
  ClaudeCliMutationResult,
  ClaudeCliSettings,
  ClaudeCliStatusResult,
  ClaudeCliUpdateState,
  ChatTemplateReasoningCaps,
  LlmStatus,
  MenuFileCommand,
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
  LlmSourcePingResult,
  LmStudioListModelsResult,
  LmStudioLoadOptions,
  OpenAiCompatEndpoint,
  OpenAiCompatListResult,
  OpenAiCompatTestResult,
  LmStudioMutationResult,
  MaybeAutoTitleResult,
  PythonInterpreterListItem,
  SystemFontInfo,
  TtsStreamPacket,
  Workspace,
  WorkspaceContextSyncExtras,
  WorkspaceFileWriteOptions,
  WorkspaceFilesChangedMessage,
  WorkspaceOpenTabsState,
  EnsureWorkspaceChecksResult,
  EnsureWorkspaceSystemPromptResult,
} from '../../shared/index';
import type {
  ValkAdeThemeDocument,
  ThemeAssetPickResult,
  ThemeExportResult,
  ThemeImportResult,
  ThemeMode,
  ThemeMutationResult,
  ThemeSaveResult,
} from '../../shared/theme';
import type {
  LspEditorCompletionItemPayload,
  LspEditorDiagnosticPayload,
  LspEditorDocumentSymbolPayload,
  LspEditorFlatSymbolPayload,
  LspEditorFeature,
  LspEditorFeatureResponse,
  LspEditorIRangePayload,
  LspFileRenameIpc,
  LspWireLocation,
  LspWireTextEdit,
  LspEditorLocationPayload,
  LspEditorTextEditPayload,
  LspSemanticTokensFullPayload,
  LspSemanticTokensLegendPayload,
  LspWorkspaceEditPayload,
} from './app/core/electron.service';
import type { BrowserApi } from '../../preload/apis/browser-api';

export {};

/**
 * Preload-exposed API (`contextBridge.exposeInMainWorld('electronAPI', …)`).
 * Channel names are implemented in `src/main/ipc/handlers/*`.
 */
declare global {
  /** Integrated browser methods are typed from their preload factory (`browser-api.ts`). */
  interface ElectronAPI extends BrowserApi {
    onReady: () => void;
    onMessageChunk: (
      callback: (event: unknown, conversationId: string, delta: string, streamTag?: string) => void,
    ) => void;
    onMessageToolReadChunk: (
      callback: (event: unknown, conversationId: string, delta: string, statusId?: string) => void,
    ) => void;
    onMessageToolExecChunk: (
      callback: (
        event: unknown,
        conversationId: string,
        delta: string,
        streamTag?: string,
        label?: string,
      ) => void,
    ) => void;
    onMessageToolExecComplete?: (
      callback: (
        event: unknown,
        conversationId: string,
        streamTag?: string,
        label?: string,
        exitCode?: number | null,
        outputExcerpt?: string,
        outcome?: 'passed' | 'failed',
      ) => void,
    ) => void;
    onMessageBackgroundCommandOpen?: (
      callback: (
        event: unknown,
        conversationId: string,
        payload: {
          commandId: string;
          commandText: string;
          cwdLabel: string;
          label: string;
          streamTag: string;
        },
      ) => void,
    ) => void;
    onMessageDone: (
      callback: (
        event: unknown,
        conversationId: string,
        outcome?: 'completed' | 'aborted' | 'error',
        editedFiles?: import('@shared/index').TurnEditedFile[],
        userMessageId?: string,
      ) => void,
    ) => void;
    onSubagentStarted?: (
      callback: (event: unknown, payload: import('@shared/index').SubagentStartedEvent) => void,
    ) => void;
    onHitlAnsweredElsewhere?: (
      callback: (event: unknown, conversationId: string, requestId: string, action: string) => void,
    ) => void;
    onSubagentResultsReady?: (
      callback: (event: unknown, payload: import('@shared/index').SubagentResultsReadyEvent) => void,
    ) => void;
    onMessageTokenUsage?: (
      callback: (
        event: unknown,
        conversationId: string,
        usage: { inputTokens: number; outputTokens?: number; totalTokens?: number; generationMs?: number },
      ) => void,
    ) => void;
    onMessageContextCompressed?: (
      callback: (
        event: unknown,
        conversationId: string,
        payload: {
          tokensBefore: number;
          tokensAfter: number;
          toolMessagesCompacted: number;
          toolRoundsDropped: number;
        },
      ) => void,
    ) => void;
    onMessageStatus: (callback: (event: unknown, conversationId: string, status: LlmStatus) => void) => void;
    onMessageFinalText?: (
      callback: (event: unknown, conversationId: string, text: string) => void,
    ) => void;
    onMessageClearPrimaryStream?: (callback: (event: unknown, conversationId: string) => void) => void;
    onMessagePromotePrimaryToNudge?: (callback: (event: unknown, conversationId: string) => void) => void;
    onMessageAcceptCommand?: (
      callback: (event: unknown, conversationId: string, payload: AcceptCommandPayload) => void,
    ) => void;
    onMessageDeleteConfirm?: (
      callback: (event: unknown, conversationId: string, payload: DeleteConfirmPayload) => void,
    ) => void;
    onMessagePlannerProgress?: (
      callback: (event: unknown, conversationId: string, planner: import('@shared/index').PlannerProgress) => void,
    ) => void;
    onMessageBuildPlanOpen?: (
      callback: (
        event: unknown,
        conversationId: string,
        payload: import('@shared/index').BuildPlanOpenPayload,
      ) => void,
    ) => void;
    onMessageBuildPlanChunk?: (
      callback: (
        event: unknown,
        conversationId: string,
        payload: import('@shared/index').BuildPlanChunkPayload,
      ) => void,
    ) => void;
    onMessageBuildPlanStreamEnd?: (
      callback: (
        event: unknown,
        conversationId: string,
        payload: import('@shared/index').BuildPlanStreamEndPayload,
      ) => void,
    ) => void;
    onMessagePlanConfirm?: (
      callback: (event: unknown, conversationId: string, payload: import('@shared/index').PlanConfirmPayload) => void,
    ) => void;
    onMessageBackgroundWait?: (callback: (event: unknown, conversationId: string, waiting: boolean) => void) => void;
    onMessageAgentQuestion?: (
      callback: (event: unknown, conversationId: string, payload: import('@shared/index').AgentQuestionPayload) => void,
    ) => void;
    onMessageThemeProposal?: (
      callback: (event: unknown, conversationId: string, payload: import('@shared/index').ThemeProposalPayload) => void,
    ) => void;
    sendMessage: (
      conversationId: string,
      msg: string,
      applyMode?: boolean,
      autoApplyMode?: boolean,
      structuredContent?: ChatStructuredContentPart[],
      workspaceId?: string | null,
      composerMode?: 'agent' | 'plan',
      speechEnabled?: boolean,
      ttsProvider?: import('@shared/index').TtsProvider,
      userMessageId?: string,
      adminElevationGranted?: boolean,
      workspaceNotes?: string[],
      continueWithSubagentResults?: boolean,
      turnSettings?: import('@shared/index').ConversationTurnSettings,
    ) => void;
    abortMessage: (conversationId: string) => Promise<{ ok: boolean; error?: string }>;
    cancelBuildPlan: (conversationId: string, planId: string) => Promise<{ ok: boolean; error?: string }>;
    /** A running turn's pending approvals and background wait state (null when none runs). */
    getLiveTurn: (
      conversationId: string,
    ) => Promise<{ userMessageId: string; waitingCards: { channel: string; payload: unknown }[]; backgroundWaiting?: boolean } | null>;
    getPendingStreamIdsForWorkspace: (workspaceId: string | null) => Promise<string[]>;
    abortPendingStreamsForWorkspace: (workspaceId: string | null) => Promise<{ aborted: string[] }>;
    agentContinue: (
      conversationId: string,
      note: string,
      deleteAction?: 'confirm' | 'cancel',
      deleteRequestId?: string,
      acceptCommandAction?: 'confirm' | 'confirm_session' | 'cancel' | 'deny',
      acceptCommandRequestId?: string,
      planConfirmAction?: 'confirm' | 'cancel',
      planConfirmRequestId?: string,
    ) => Promise<{ ok: boolean; error?: string; batchComplete?: boolean }>;
    agentQuestionAnswers: (
      conversationId: string,
      action: 'submit' | 'cancel',
      requestId: string,
      answers?: { questionId: string; optionId?: string; optionIds?: string[]; otherText?: string }[],
    ) => Promise<{ ok: boolean; error?: string }>;
    syncAutoApplyMode: (conversationId: string, autoApplyMode: boolean) => Promise<{ ok: boolean; error?: string }>;
    syncAdminElevation: (conversationId: string, granted: boolean) => Promise<{ ok: boolean; error?: string }>;
    backgroundCommandTerminalClosed: (
      conversationId: string,
      commandId: string,
    ) => Promise<{ ok: boolean; error?: string; detail?: string }>;
    writeWorkspaceFile?: (
      workspaceRoot: string,
      relativePath: string,
      content: string,
      options?: WorkspaceFileWriteOptions,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    createWorkspaceFile?: (
      workspaceRoot: string,
      absoluteParentDir: string,
      fileName: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    createWorkspaceFolder?: (
      workspaceRoot: string,
      absoluteParentDir: string,
      folderName: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    deleteWorkspaceEntry?: (
      workspaceRoot: string,
      absolutePath: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    renameWorkspaceEntry?: (
      workspaceRoot: string,
      absolutePath: string,
      newName: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    moveWorkspaceEntry?: (
      workspaceRoot: string,
      sourceAbsolutePath: string,
      destParentAbsolutePath: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    importPathsIntoWorkspace?: (
      workspaceRoot: string,
      destParentAbsolutePath: string,
      sourceAbsolutePaths: string[],
    ) => Promise<{ ok: boolean; paths?: string[]; error?: string }>;
    readWorkspaceFile?: (
      workspaceRoot: string,
      relativePath: string,
    ) => Promise<{ ok: boolean; content?: string; path?: string; error?: string }>;
    readWorkspaceImageBase64?: (
      workspaceRoot: string,
      relativePath: string,
    ) => Promise<{ ok: boolean; dataUrl?: string; mime?: string; path?: string; error?: string }>;
    workspaceFileExists?: (
      workspaceRoot: string,
      relativePath: string,
    ) => Promise<{ ok: boolean; exists?: boolean; isFile?: boolean; error?: string }>;
    writeEditorDetachedSnapshot?: (content: string) => Promise<{ ok: boolean; path?: string; error?: string }>;
    deleteEditorDetachedSnapshot?: (absolutePath: string) => Promise<{ ok: boolean; error?: string }>;
    promptSaveEditorFile?: (
      workspaceRoot: string,
      defaultRelativePath: string,
      content: string,
    ) => Promise<{
      ok: boolean;
      cancelled?: boolean;
      absolutePath?: string;
      relativePath?: string;
      outsideWorkspace?: boolean;
      error?: string;
    }>;
    writeAbsoluteFile?: (
      absolutePath: string,
      content: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    readAbsoluteFile?: (
      absolutePath: string,
    ) => Promise<{ ok: boolean; content?: string; path?: string; error?: string; readOnly?: boolean }>;
    setAlwaysOnTop: (pinned: boolean) => Promise<void>;
    getConversations: (workspaceId?: string | null) => Promise<ConversationMeta[]>;
    readConversationFromDisk: (id: string, workspaceId?: string | null) => Promise<Conversation>;
    loadConversation: (
      id: string,
      workspaceId?: string | null,
      options?: { skipPythonResync?: boolean },
    ) => Promise<Conversation>;
    saveConversation: (conv: Conversation) => Promise<void>;
    listConversationFileJournal: (
      conversationId: string,
    ) => Promise<import('@shared/index').ConversationFileJournalEntry[]>;
    appendConversationFileJournal: (
      entry: import('@shared/index').AppendConversationFileJournalRequest,
    ) => Promise<{ ok: boolean; error?: string }>;
    restoreConversationTimeline: (
      request: import('@shared/index').RestoreConversationTimelineRequest,
    ) => Promise<import('@shared/index').RestoreConversationTimelineResult>;
    listTurnFiles?: (
      conversationId: string,
      userMessageId: string,
    ) => Promise<import('@shared/index').TurnEditedFileRow[]>;
    getTurnFileDiff?: (
      conversationId: string,
      userMessageId: string,
      relativePath: string,
    ) => Promise<import('@shared/index').TurnFileDiffResult>;
    resetTurnFiles?: (
      request: import('@shared/index').ResetTurnFilesRequest,
    ) => Promise<import('@shared/index').ResetTurnFilesResult>;
    deleteConversation: (id: string, workspaceId?: string | null) => Promise<void>;
    renameConversation: (id: string, title: string, workspaceId?: string | null) => Promise<void>;
    maybeAutoTitleConversation: (id: string) => Promise<MaybeAutoTitleResult>;
    newConversation: (
      workspaceId: string | null,
      composer?: import('@shared/index').ConversationComposerState,
    ) => Promise<Conversation>;
    updateConversationComposer: (
      id: string,
      composer: import('@shared/index').ConversationComposerState,
    ) => Promise<boolean>;
    startTtsStream: (
      text: string,
      voice: string,
      speed: number,
      seq: number,
      instructions?: string,
    ) => Promise<{ ok: boolean }>;
    registerTtsStreamUrl: (
      text: string,
      voice: string,
      speed: number,
      instructions?: string,
    ) => Promise<{ url: string }>;
    abortTtsStream: () => Promise<{ ok: boolean }>;
    onTtsStreamPacket: (callback: (packet: TtsStreamPacket) => void) => void;
    claimVoice?: () => void;
    onVoiceClaimedElsewhere?: (callback: () => void) => void;
    transcribe: (audio: ArrayBuffer) => Promise<string>;
    openDirectoryDialog: () => Promise<string | null>;
    openFileDialog: (options?: { filters?: { name: string; extensions: string[] }[] }) => Promise<string | null>;
    readDirectory: (dirPath: string) => Promise<FileEntry[]>;
    readDirectoryRecursive: (dirPath: string) => Promise<string>;
    workspacePathIsDirectory: (absolutePath: string) => Promise<boolean>;
    showWorkspacePathInFileManager?: (absolutePath: string) => Promise<{ ok: boolean; error?: string }>;
    modelManagerPickCustomDir: () => Promise<string | null>;
    modelManagerSecretStorage: () => Promise<SecretStorageMode>;
    modelManagerListCustomModels: (payload: { customDir: string }) => Promise<ModelManagerListModelsResult>;
    modelManagerRenameModel: (payload: {
      customDir: string;
      modelPath: string;
      newFileName: string;
    }) => Promise<ModelManagerMutationResult>;
    modelManagerDeleteModel: (payload: { customDir: string; modelPath: string }) => Promise<ModelManagerMutationResult>;
    modelManagerSearchHf: (payload: {
      query: string;
      token?: string;
      limit?: number;
      skip?: number;
      fileType?: string;
    }) => Promise<ModelManagerHfSearchResult>;
    modelManagerHfModelDetails: (payload: { id: string; token?: string }) => Promise<ModelManagerHfDetailsResult>;
    modelManagerListHfFiles: (payload: { id: string; token?: string }) => Promise<ModelManagerHfFilesResult>;
    modelManagerDownloadHfFile: (payload: {
      repoId: string;
      fileName: string;
      customDir: string;
      token?: string;
    }) => Promise<ModelManagerDownloadHfResult>;
    modelManagerPauseHfDownload?: (payload: { downloadId: HfDownloadId }) => Promise<{ ok: true } | { ok: false; error: string }>;
    modelManagerCancelHfDownload: (payload: { downloadId: HfDownloadId }) => Promise<{ ok: true } | { ok: false; error: string }>;
    modelManagerListHfDownloads?: () => Promise<HfDownloadSnapshot[]>;
    onModelManagerHfDownloadProgress?: (callback: (event: unknown, data: HfDownloadProgressEvent) => void) => void;
    loadConfig: () => Promise<AppConfig>;
    saveConfig: (config: AppConfig) => Promise<AppConfig>;
    getTutorialSnapshot: () => Promise<TutorialSnapshot>;
    transitionTutorial: (transition: TutorialTransition) => Promise<TutorialTransitionResult>;
    claimTutorial: (window: TutorialWindow) => Promise<TutorialClaimResult>;
    releaseTutorial: (requestedWindow?: TutorialWindow) => Promise<TutorialSnapshot>;
    setTutorialEnabled: (enabled: boolean) => Promise<TutorialTransitionResult>;
    onTutorialUpdated: (callback: (snapshot: TutorialSnapshot) => void) => () => void;
    getScreenshotStorageStats: () => Promise<{ ok: true; stats: ScreenshotStorageStats } | { ok: false; error: string }>;
    runScreenshotCleanup: () => Promise<{ ok: true; stats: ScreenshotStorageStats } | { ok: false; error: string }>;
    clearScreenshots: () => Promise<{ ok: true; stats: ScreenshotStorageStats } | { ok: false; error: string }>;
    getScreenshotAssetStatus: (url: string) => Promise<ScreenshotAssetStatus>;
    onScreenshotAssetsChanged: (callback: () => void) => () => void;
    setLastActiveConversation: (workspaceKey: string, conversationId: string) => Promise<AppConfig>;
    patchWorkspaceMonacoScroll: (
      workspaceId: string,
      relativePath: string,
      scroll: { scrollTop: number; scrollLeft: number } | null,
    ) => Promise<void>;
    patchWorkspaceOpenTabs: (
      workspaceId: string,
      state: WorkspaceOpenTabsState | null,
    ) => Promise<void>;
    setActiveLlmModel: (modelId: string) => Promise<AppConfig>;
    selectLlmSourceModel: (payload: import('@shared/index').SelectLlmSourceModelPayload) => Promise<AppConfig | null>;
    patchHealthMonitor: (patch: Partial<HealthMonitorConfig>) => Promise<AppConfig>;
    setConfirmMove: (enabled: boolean) => Promise<AppConfig>;
    llamaServerStart: (payload: { modelId: string; config: AppConfig }) => Promise<LlamaServerStartResult>;
    llamaServerStop: (payload: { modelId: string; config: AppConfig }) => Promise<{ ok: true }>;
    llamaServerStatus: (payload: { modelId: string; config: AppConfig }) => Promise<LlamaServerStatusResult>;
    embeddingsStatus: () => Promise<EmbeddingsStatusResult | { ok: false; error: string }>;
    mcpStatus: () => Promise<
      { ok: true; status: import('@shared/index').McpHostStatus } | { ok: false; error: string }
    >;
    mcpOauthStart: (
      serverId: string,
    ) => Promise<{ ok: true; config: AppConfig } | { ok: false; error: string }>;
    mcpRememberDecision: (payload: {
      serverId: string;
      decision: 'allow' | 'deny' | 'allow-all';
      toolName?: string;
    }) => Promise<{ ok: true; config: AppConfig } | { ok: false; error: string }>;
    llamaServerChatTemplateReasoning: (payload: {
      modelId: string;
    }) => Promise<
      | { ok: true; modelId: string; chatTemplateReasoning: ChatTemplateReasoningCaps | null; nCtx: number | null }
      | { ok: false; error: string }
    >;
    llamaServerFlagCatalog: () => Promise<{ ok: true; catalog: LlamaFlagCatalog } | { ok: false; error: string }>;
    llamaServerVramUsage: (payload?: { modelId?: string }) => Promise<GpuVramCardUsage[]>;
    llamaServerGgufSize: (payload: { path: string }) => Promise<number | null>;
    llamaServerGgufProfile: (payload: { path: string }) => Promise<GgufProfile | null>;
    llamaServerTotalRam: () => Promise<number | null>;
    llamaServerConsoles?: () => Promise<LlamaServerConsoleSnapshot[]>;
    llamaServerLaunchedCommand: (payload: {
      modelId: string;
    }) => Promise<{ ok: true; command: string | null } | { ok: false; error: string }>;
    llamacppManagedListModels: (payload: {
      modelId: string;
      config: AppConfig;
    }) => Promise<LlamacppManagedListModelsResult>;
    llmSourcePing: (payload: { modelId: string; config: AppConfig }) => Promise<LlmSourcePingResult>;
    llamacppOpenAiListModels: (payload: {
      baseUrl: string;
      apiKey: string;
    }) => Promise<LlamacppManagedListModelsResult>;
    openRouterListModels: (payload: {
      baseUrl: string;
      apiKey: string;
    }) => Promise<OpenRouterListModelsResult>;
    anthropicStatus: (payload?: { refresh?: boolean }) => Promise<AnthropicListModelsResult>;
    anthropicSetApiKey: (payload: { apiKey: string }) => Promise<AnthropicListModelsResult>;
    anthropicClearApiKey: () => Promise<AnthropicListModelsResult>;
    anthropicSetModel: (payload: { modelId: string }) => Promise<AnthropicSetModelResult>;
    claudeCliStatus: (payload?: { refresh?: boolean }) => Promise<ClaudeCliStatusResult>;
    claudeCliSetModel: (payload: { modelId: string }) => Promise<ClaudeCliMutationResult>;
    claudeCliSetEffort: (payload: { effort: string }) => Promise<ClaudeCliMutationResult>;
    claudeCliUpdateSettings: (payload: { settings: Partial<ClaudeCliSettings> }) => Promise<ClaudeCliMutationResult>;
    claudeCliLogin: () => Promise<ClaudeCliMutationResult>;
    claudeCliCheckUpdate: (payload?: { refresh?: boolean }) => Promise<ClaudeCliUpdateState>;
    claudeCliRunUpdate: () => Promise<ClaudeCliUpdateState>;
    onClaudeCliUpdateState: (callback: (event: unknown, state: ClaudeCliUpdateState) => void) => void;
    openAiCompatListModels: (payload: { endpoint: OpenAiCompatEndpoint }) => Promise<OpenAiCompatListResult>;
    openAiCompatTest: (payload: { endpoint: OpenAiCompatEndpoint; model: string }) => Promise<OpenAiCompatTestResult>;
    lmStudioListModels: (payload: { baseUrl: string; apiKey?: string }) => Promise<LmStudioListModelsResult>;
    lmStudioLoadModel: (payload: {
      baseUrl: string;
      model: string;
      apiKey?: string;
      options?: LmStudioLoadOptions;
    }) => Promise<LmStudioMutationResult>;
    lmStudioUnloadModel: (payload: {
      baseUrl: string;
      instanceId: string;
      apiKey?: string;
    }) => Promise<LmStudioMutationResult>;
    getWorkspaces: () => Promise<Workspace[]>;
    addWorkspace: (name: string, path: string, options?: { trusted?: boolean }) => Promise<Workspace>;
    setWorkspaceTrusted?: (id: string, trusted: boolean) => Promise<AppConfig | null>;
    removeWorkspace: (id: string) => Promise<void>;
    setCurrentWorkspace: (id: string | null) => Promise<void>;
    setWorkspaceFavorite: (id: string, favorite: boolean) => Promise<AppConfig | null>;
    reorderWorkspaceFavorites: (orderedIds: string[]) => Promise<AppConfig | null>;
    getWorkspaceMonacoUnsavedPaths: () => Promise<string[]>;
    reportWorkspaceMonacoUnsavedPaths: (paths: string[]) => void;
    getCurrentWorkspace: () => Promise<Workspace | null>;
    setConversationTheme: (id: string, themeId: string) => Promise<void>;
    setTheme: (themeId: string) => Promise<AppConfig>;
    listThemes: () => Promise<ValkAdeThemeDocument[]>;
    saveTheme: (theme: ValkAdeThemeDocument) => Promise<ThemeSaveResult>;
    createTheme: (payload: { name: string; mode: ThemeMode; fromThemeId?: string }) => Promise<ThemeSaveResult>;
    duplicateTheme: (themeId: string, name: string) => Promise<ThemeSaveResult>;
    deleteTheme: (themeId: string) => Promise<ThemeMutationResult>;
    importThemeFile: () => Promise<ThemeImportResult>;
    exportTheme: (themeId: string) => Promise<ThemeExportResult>;
    pickThemeAsset: (themeId: string) => Promise<ThemeAssetPickResult>;
    previewTheme: (theme: ValkAdeThemeDocument | null) => Promise<void>;
    onThemeLibraryUpdated: (callback: (event: unknown, themes: ValkAdeThemeDocument[]) => void) => void;
    onThemePreview: (callback: (event: unknown, theme: ValkAdeThemeDocument | null) => void) => void;
    getActiveConversationId: () => Promise<string | null>;
    onConfigUpdated: (callback: (event: unknown, config: AppConfig) => void) => void;
    onSettingsWindowVisibilityChanged: (callback: (event: unknown, isOpen: boolean) => void) => void;
    onSettingsSelectTab: (callback: (event: unknown, tab: string) => void) => void;
    notifySettingsWindowReady: () => void;
    closeSettingsWindow: () => void;
    onActiveConversationChanged: (callback: (event: unknown, conversationId: string) => void) => void;
    /** What the app's own main window has open (not a dev bridge tab acting as it). */
    getMainWindowView: () => Promise<{ workspaceId: string | null; conversationId: string | null; conversationsRevision: number; composer: { mode: string; autoApply: boolean; admin: boolean; conversationId: string | null } | null } | null>;
    /** Report this renderer's composer mode / Auto Run / Admin (main keeps the app window's). */
    noteMainWindowComposer: (composer: { mode: string; autoApply: boolean; admin: boolean; conversationId: string | null }) => void;
    onMainWindowViewChanged: (
      callback: (event: unknown, view: { workspaceId: string | null; conversationId: string | null; conversationsRevision: number; composer: { mode: string; autoApply: boolean; admin: boolean; conversationId: string | null } | null }) => void,
    ) => void;
    onConversationWorkspaceChanged: (
      callback: (event: unknown, data: { id: string; workspacePath: string }) => void,
    ) => void;
    onWorkspaceChanged: (callback: (event: unknown, workspaceId: string | null) => void) => void;
    onWorkspaceFilesChanged: (callback: (event: unknown, data: WorkspaceFilesChangedMessage) => void) => void;
    onOpenWorkspace: (callback: (event: unknown, path: string) => void) => void;
    onOpenConversation: (callback: (event: unknown, id: string) => void) => void;
    runScript: (
      script: string,
      language: string,
      workspacePath: string,
    ) => Promise<{ stdout: string; stderr: string; exitCode?: number }>;
    runScriptInteractive: (
      script: string,
      language: string,
      workspacePath: string,
    ) => Promise<{ processId: string | null; success: boolean; error?: string }>;
    sendScriptInput: (processId: string, input: string) => Promise<{ success: boolean; error?: string }>;
    endScript: (processId: string) => Promise<{ success: boolean; error?: string }>;
    onScriptOutput: (
      callback: (
        event: unknown,
        data: { processId: string; type: 'stdout' | 'stderr' | 'error'; data: string },
      ) => void,
    ) => void;
    onScriptComplete: (
      callback: (event: unknown, data: { processId: string; exitCode: number | null }) => void,
    ) => void;
  workspacePtySpawn: (
    workspaceRoot: string,
    cwd: string,
    cols: number,
    rows: number,
  ) => Promise<
      | { success: true; sessionId: string }
      | { success: false; error: string }
    >;
    workspacePtyWrite: (sessionId: string, data: string) => void;
    workspacePtyResize: (
      sessionId: string,
      cols: number,
      rows: number,
    ) => Promise<{ success: boolean; error?: string }>;
    workspacePtyKill: (sessionId: string) => Promise<{ success: boolean; error?: string }>;
    workspacePtyKillAll: () => Promise<{ success: boolean }>;
    onWorkspacePtyData: (
      callback: (event: unknown, data: { sessionId: string; data: string }) => void,
    ) => void;
    onWorkspacePtyExit: (
      callback: (
        event: unknown,
        data: { sessionId: string; exitCode: number; signal: number | null },
      ) => void,
    ) => void;
    onWorkspacePtyCwd: (
      callback: (event: unknown, data: { sessionId: string; cwd: string }) => void,
    ) => void;
    claudeTtyList?: () => Promise<import('@shared/claude-tty-ipc').ClaudeTtySessionInfo[]>;
    claudeTtyReplay?: (sessionId: string) => Promise<string>;
    claudeTtyMarkVisible?: (sessionId: string) => Promise<void>;
    claudeTtyForget?: (sessionId: string) => Promise<void>;
    claudeTtyKill?: (sessionId: string) => Promise<boolean>;
    onClaudeTtyState?: (
      callback: (event: unknown, data: import('@shared/claude-tty-ipc').ClaudeTtyStateEvent) => void,
    ) => void;
    onLlamaServerOutput?: (callback: (event: unknown, data: LlamaServerOutputEvent) => void) => void;
    onLlamaServerProcessExit?: (
      callback: (event: unknown, data: LlamaServerProcessExitEvent) => void,
    ) => void;
    onLlamaServerLifecycle?: (callback: (event: unknown, data: LlamaServerLifecycleEvent) => void) => void;
    setWorkspaceContext?: (
      sessionId: string,
      workspacePath: string,
      workspaceContext: string,
      extras?: WorkspaceContextSyncExtras,
    ) => Promise<void>;
    listPythonInterpreters?: (
      sessionId: string,
    ) => Promise<
      | { ok: true; interpreters: PythonInterpreterListItem[]; activeInterpreterId: string | null }
      | {
          ok: false;
          error: string;
          interpreters: PythonInterpreterListItem[];
          activeInterpreterId: string | null;
        }
    >;
    applyWorkspacePythonInterpreter?: (payload: {
      workspaceId: string;
      sessionId: string;
      interpreterId: string;
    }) => Promise<{ ok: true } | { ok: false; error: string }>;
    ensureWorkspaceSystemPrompt?: (
      workspaceId: string,
      sessionId?: string | null,
    ) => Promise<EnsureWorkspaceSystemPromptResult>;
    ensureWorkspaceChecks?: (workspaceId: string) => Promise<EnsureWorkspaceChecksResult>;
    getHostOs?: () => Promise<{ platform: string; release: string; arch: string; version: string; label: string }>;
    healthMetrics: () => Promise<HealthMetricsSnapshot>;
    listCudaGpus?: () => Promise<CudaGpuDevice[]>;
    healthRuntimeSnapshot: () => Promise<RuntimeHealthSnapshot>;
    sidecarStartupState?: () => Promise<import('@shared/index').SidecarStartupState>;
    onSidecarStartupState?: (
      callback: (event: unknown, state: import('@shared/index').SidecarStartupState) => void,
    ) => void;
    offSidecarStartupState?: (
      callback: (event: unknown, state: import('@shared/index').SidecarStartupState) => void,
    ) => void;
    getLspDashboardStatus: (
      sessionId: string,
    ) => Promise<{ ok: true; status: LspDashboardStatus } | { ok: false; error: string }>;
    warmLspForActiveFile?: (
      sessionId: string,
      relativePath: string,
      encoding?: string,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    warmLspServer?: (sessionId: string, server: string) => Promise<{ ok: true } | { ok: false; error: string }>;
    restartLspServer?: (sessionId: string, server: string) => Promise<{ ok: true } | { ok: false; error: string }>;
    lspEditorHover?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
      | {
          ok: true;
          markdown: string | null;
          range?: LspEditorIRangePayload | null;
          syncedFromDisk?: boolean;
        }
      | { ok: false; error: string }
    >;
    lspEditorDefinition?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
      | { ok: true; locations: LspEditorLocationPayload[]; syncedFromDisk?: boolean }
      | { ok: false; error: string }
    >;
    lspEditorReferences?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      includeDeclaration: boolean,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; locations: LspEditorLocationPayload[] } | { ok: false; error: string }>;
    lspEditorDocumentSymbols?: (
      sessionId: string,
      relativePath: string,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
      | {
          ok: true;
          hierarchical: LspEditorDocumentSymbolPayload[];
          flat: LspEditorFlatSymbolPayload[];
        }
      | { ok: false; error: string }
    >;
    lspEditorCompletion?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      triggerKind: number,
      triggerCharacter: string | null,
      skipDocumentSync?: boolean,
    ) => Promise<
      | { ok: true; isIncomplete: boolean; items: LspEditorCompletionItemPayload[]; syncedFromDisk?: boolean }
      | { ok: false; error: string }
    >;
    lspEditorRename?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      newName: string,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; workspaceEdit: LspWorkspaceEditPayload | null } | { ok: false; error: string }>;
    lspEditorSemanticTokensLegend?: (
      sessionId: string,
      server: string,
    ) => Promise<{ ok: true; legend: LspSemanticTokensLegendPayload } | { ok: false; error: string }>;
    lspEditorSemanticTokensFull?: (
      sessionId: string,
      relativePath: string,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; payload: LspSemanticTokensFullPayload } | { ok: false; error: string }>;
    lspEditorDiagnostics?: (
      sessionId: string,
      relativePath: string,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
      | {
          ok: true;
          diagnostics: LspEditorDiagnosticPayload[];
          generation: number;
          epoch?: number;
          syncedFromDisk?: boolean;
        }
      | { ok: false; error: string }
    >;
    lspDiagnosticsGeneration?: (
      sessionId: string,
      relativePath: string,
    ) => Promise<{ ok: true; generation: number; count: number; epoch?: number } | { ok: false; error: string }>;
    lspEditorDidClose?: (
      sessionId: string,
      relativePath: string,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    lspEditorDidSave?: (
      sessionId: string,
      relativePath: string,
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    lspEditorSignatureHelp?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      triggerCharacter: string | null,
      isRetrigger: boolean,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; signatureHelp: Record<string, unknown> | null } | { ok: false; error: string }>;
    lspEditorDocumentHighlight?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; highlights: Array<{ range: LspEditorIRangePayload; kind?: number }> } | { ok: false; error: string }>;
    lspEditorCompletionResolve?: (
      sessionId: string,
      relativePath: string,
      item: Record<string, unknown>,
    ) => Promise<{ ok: true; item: LspEditorCompletionItemPayload } | { ok: false; error: string }>;
    lspEditorCodeAction?: (
      sessionId: string,
      relativePath: string,
      startLine: number,
      startCharacter: number,
      endLine: number,
      endCharacter: number,
      documentText: string,
      diagnostics: LspEditorDiagnosticPayload[],
      skipDocumentSync?: boolean,
    ) => Promise<
      | {
          ok: true;
          actions: Array<{ title: string; kind: string; isPreferred?: boolean; edit?: LspWorkspaceEditPayload }>;
        }
      | { ok: false; error: string }
    >;
    lspEditorFormatting?: (
      sessionId: string,
      relativePath: string,
      documentText: string,
      tabSize: number,
      insertSpaces: boolean,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; edits: LspEditorTextEditPayload[] } | { ok: false; error: string }>;
    lspEditorRangeFormatting?: (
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
    ) => Promise<{ ok: true; edits: LspEditorTextEditPayload[] } | { ok: false; error: string }>;
    lspEditorOnTypeFormatting?: (
      sessionId: string,
      relativePath: string,
      line: number,
      character: number,
      ch: string,
      documentText: string,
      tabSize: number,
      insertSpaces: boolean,
      skipDocumentSync?: boolean,
    ) => Promise<{ ok: true; edits: LspEditorTextEditPayload[] } | { ok: false; error: string }>;
    lspEditorInlayHints?: (
      sessionId: string,
      relativePath: string,
      startLine: number,
      startCharacter: number,
      endLine: number,
      endCharacter: number,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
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
    >;
    lspEditorCodeLens?: (
      sessionId: string,
      relativePath: string,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
      | {
          ok: true;
          lenses: Array<{ range: LspEditorIRangePayload; command?: { title: string; command: string; arguments?: unknown } }>;
        }
      | { ok: false; error: string }
    >;
    lspEditorFeature?: <F extends LspEditorFeature>(
      sessionId: string,
      relativePath: string,
      feature: F,
      params: Record<string, unknown>,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<LspEditorFeatureResponse<F>>;
    lspWorkspaceSymbols?: (
      sessionId: string,
      server: string,
      query: string,
    ) => Promise<{ ok: true; symbols: LspWireLocation[] } | { ok: false; error: string }>;
    lspWillRenameFiles?: (
      sessionId: string,
      files: LspFileRenameIpc[],
    ) => Promise<{ ok: true; changes: Record<string, LspWireTextEdit[]> } | { ok: false; error: string }>;
    lspDidRenameFiles?: (
      sessionId: string,
      files: LspFileRenameIpc[],
    ) => Promise<{ ok: true } | { ok: false; error: string }>;
    lspEditorCodeLensResolve?: (
      sessionId: string,
      relativePath: string,
      lens: Record<string, unknown>,
    ) => Promise<
      | { ok: true; lens: { range: LspEditorIRangePayload; command?: { title: string; command: string; arguments?: unknown } } | null }
      | { ok: false; error: string }
    >;
    lspEditorSemanticTokensDelta?: (
      sessionId: string,
      relativePath: string,
      previousResultId: string,
      documentText: string,
      skipDocumentSync?: boolean,
    ) => Promise<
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
    >;
    /** Servers ``/runtime-config`` restarted because their settings changed, or a manual restart restarted. */
    onLspSettingsApplied?: (callback: (payload: { servers: string[] }) => void) => () => void;
    lspDiagnosticsWatchStart?: (sessionId: string, relativePath: string) => void;
    lspDiagnosticsWatchStop?: () => void;
    onLspDiagnosticsUpdated?: (
      callback: (event: unknown, payload: { sessionId: string; relativePath: string; generation: number; epoch?: number }) => void,
    ) => (() => void) | void;
    healthLogsRecent: (limit: number) => Promise<{ records: HealthLogRecord[] }>;
    healthSetLogLevel: (level: string) => Promise<{ ok: boolean }>;
    healthLogsSubscribe: () => void;
    healthLogsUnsubscribe: () => void;
    onHealthLogRecord: (callback: (event: unknown, record: HealthLogRecord) => void) => void;
    openHealthWindow: () => void;
    closeHealthWindow: () => void;
    lspPythonProjectConfig: () => Promise<{
      ok: boolean;
      error?: string;
      workspacePath: string;
      config: PythonProjectConfigInfo | null;
    }>;
    lspJavaCheckJdks: (
      jdkHome: string,
      runtimes: string[],
    ) => Promise<{ ok: true; check: JavaJdkCheck } | { ok: false; error: string }>;
    depsList: () => Promise<{
      ok: boolean;
      dependencies: import('@shared/index').DependencyInfo[];
      error?: string;
      warning?: string;
    }>;
    depsInstall: (
      depId: import('@shared/index').DependencyId,
      variant?: string | null,
      channel?: import('@shared/index').LlamaServerChannel | null,
    ) => Promise<import('@shared/index').DependencyActionResult>;
    depsReinstall: (
      depId: import('@shared/index').DependencyId,
      variant?: string | null,
      channel?: import('@shared/index').LlamaServerChannel | null,
    ) => Promise<import('@shared/index').DependencyActionResult>;
    depsDelete: (
      depId: import('@shared/index').DependencyId,
    ) => Promise<import('@shared/index').DependencyActionResult>;
    depsReveal: (depId: import('@shared/index').DependencyId) => Promise<{ ok: boolean; error?: string }>;
    depsCancel: (depId: import('@shared/index').DependencyId) => Promise<{ ok: boolean; error?: string }>;
    openDependenciesWindow: () => void;
    closeDependenciesWindow: () => void;
    onDepsProgress: (
      callback: (event: unknown, data: import('@shared/index').DependencyProgressEvent) => void,
    ) => void;
    offDepsProgress: (
      callback: (event: unknown, data: import('@shared/index').DependencyProgressEvent) => void,
    ) => void;
    appVersion: () => Promise<string>;
    updaterListReleases: (force?: boolean) => Promise<import('@shared/app-updater').AppReleaseListResult>;
    updaterGetState: () => Promise<import('@shared/app-updater').AppUpdateState | null>;
    updaterDownload: (version: string) => Promise<import('@shared/app-updater').AppUpdateActionResult>;
    updaterCancel: () => Promise<import('@shared/app-updater').AppUpdateActionResult>;
    updaterInstallNow: () => Promise<import('@shared/app-updater').AppUpdateActionResult>;
    updaterInstallOnQuit: () => Promise<import('@shared/app-updater').AppUpdateActionResult>;
    openUpdaterWindow: () => void;
    closeUpdaterWindow: () => void;
    onUpdaterState: (
      callback: (event: unknown, state: import('@shared/app-updater').AppUpdateState) => void,
    ) => void;
    offUpdaterState: (
      callback: (event: unknown, state: import('@shared/app-updater').AppUpdateState) => void,
    ) => void;
    openAssistantWindow: () => void;
    openMainWindow: () => void;
    assistantSnapshot: () => Promise<import('@shared/types/assistant').AssistantSnapshot | null>;
    assistantLog: (limit: number, before?: string) => Promise<import('@shared/types/assistant').AssistantLogEntry[]>;
    assistantSend: (
      text: string,
      options: import('@shared/types/assistant').AssistantSendOptions,
    ) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantStop: () => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantSetProject: (projectId: string | null) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantSetAutoRun: (on: boolean) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantAnswer: (
      answer: import('@shared/types/assistant').AssistantApprovalAnswer,
    ) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantEditDiff: (turnId: string, relativePath: string) => Promise<string>;
    assistantAgent: (agentId: string) => Promise<import('@shared/types/assistant').AssistantAgentDetail | null>;
    assistantAgentStop: (agentId: string) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantAgentDiff: (agentId: string, relativePath: string) => Promise<string>;
    assistantMemories: () => Promise<import('@shared/types/assistant').AssistantMemories>;
    assistantMemoryEdit: (id: string, text: string) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantMemoryRemove: (id: string) => Promise<import('@shared/types/assistant').AssistantResult>;
    assistantMemoryOn: (on: boolean) => Promise<import('@shared/types/assistant').AssistantResult>;
    onAssistantChanged: (
      callback: (event: unknown, snapshot: import('@shared/types/assistant').AssistantSnapshot) => void,
    ) => void;
    offAssistantChanged: (
      callback: (event: unknown, snapshot: import('@shared/types/assistant').AssistantSnapshot) => void,
    ) => void;
    onAssistantLogEntry: (
      callback: (event: unknown, entry: import('@shared/types/assistant').AssistantLogEntry) => void,
    ) => void;
    offAssistantLogEntry: (
      callback: (event: unknown, entry: import('@shared/types/assistant').AssistantLogEntry) => void,
    ) => void;
    openSettingsWindow: (tab?: string) => void;
    openDocumentation: () => void;
    windowMinimize: () => void;
    windowToggleMaximize: () => void;
    windowClose: () => void;
    appQuit: () => void;
    /** A close was held because agents are running: ask the user, then answer. */
    onAppCloseConfirmRequest?: (callback: (event: unknown, request: { runningAgents: number }) => void) => void;
    answerAppCloseConfirm?: (proceed: boolean) => void;
    windowIsMaximized: () => Promise<boolean>;
    onWindowMaximizedChanged: (callback: (maximized: boolean) => void) => void;
    onEditorFindRequested: (callback: () => void) => void;
    onMenuFileCommand: (callback: (command: MenuFileCommand) => void) => void;
    listSystemFonts: () => Promise<SystemFontInfo[]>;
  }

  interface Window {
    electronAPI?: ElectronAPI;
  }
}
