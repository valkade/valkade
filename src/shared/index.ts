/**
 * Cross-layer domain types for Electron main, preload, and Angular renderer.
 * No Node or Electron imports — safe to import from any compilation unit.
 */
export type { Workspace, MenuFileCommand, MenuFileCommandAction } from './types/workspace';
export type {
  TutorialClaimResult,
  TutorialCursor,
  TutorialPhaseDefinition,
  TutorialPhaseId,
  TutorialPhaseResolution,
  TutorialProgress,
  TutorialSnapshot,
  TutorialStepId,
  TutorialTransition,
  TutorialTransitionResult,
  TutorialWindow,
} from './types/tutorial';
export {
  TUTORIAL_PHASE_REGISTRY,
  TUTORIAL_PROGRESS_SCHEMA_VERSION,
  applyTutorialTransition,
  createDefaultTutorialProgress,
  isTutorialPhaseResolved,
  isTutorialProgressSupported,
  normalizeTutorialProgress,
} from './types/tutorial';
export {
  NO_WORKSPACE_SYSTEM_PROMPT_ID,
  isNoWorkspaceSystemPromptId,
  sortRecentWorkspaces,
  isFavoriteWorkspace,
  sortFavoriteWorkspaces,
  sortNonFavoriteWorkspaces,
  setWorkspaceFavorite,
  isTrustedWorkspace,
  setWorkspaceTrusted,
  trustedWorkspacePaths,
  compactFavoriteOrders,
  reorderFavoriteWorkspaces,
  formatWorkspaceLastOpenedLabel,
} from './types/workspace';
export {
  LEGACY_WORKSPACE_META_DIR,
  LEGACY_WORKSPACE_META_DIRS,
  WORKSPACE_BUILD_PLANS_DIR,
  WORKSPACE_BUILD_PLANS_REL_DIR,
  WORKSPACE_CHECKS_FILE,
  WORKSPACE_CHECKS_RELATIVE_PATH,
  WORKSPACE_META_DIR,
  WORKSPACE_SYSTEM_PROMPT_FILE,
  WORKSPACE_SYSTEM_PROMPT_RELATIVE_PATH,
  isWorkspaceSystemPromptRelativePath,
} from './workspace-meta';
export {
  APP_BACKEND_INTERPRETER_ID,
  RUNTIME_VENV_INTERPRETER_ID,
} from './python-interpreter-ids';
export * from './types/assistant';
export type { ComposerBackendMode, ComposerRunMode } from './types/composer-mode';
export {
  COMPOSER_RUN_MODES,
  COMPOSER_RUN_MODE_LABELS,
  DEFAULT_COMPOSER_RUN_MODE,
  composerApplyMode,
  composerModeForBackend,
} from './types/composer-mode';
export { looksLikeLlamaModelDownload, managedLlamaCmdUsesHfRemoteModel } from './llama-model-download';
export type {
  ContextFitPresetId,
  ContextFitPresetMeta,
  ManagedLlamaCacheType,
  ManagedLlamaFlashAttn,
  ManagedLlamaModelFamily,
  ManagedLlamaModelSource,
  ManagedMtpHead,
  PickedManagedModelFacts,
} from './managed-llama-model-pick';
export {
  CONTEXT_FIT_PRESET_LIST,
  MANAGED_LLAMA_BATCH_MAX,
  MANAGED_LLAMA_BATCH_MIN,
  MANAGED_LLAMA_CACHE_TYPES,
  MANAGED_LLAMA_FLASH_ATTN_MODES,
  MANAGED_LLAMA_NGL_DEFAULT,
  MANAGED_LLAMA_NGL_MAX,
  MANAGED_LLAMA_NGL_MIN,
  buildManagedLlamaChatCommand,
  classifyHubSnapshotGgufPaths,
  ensureManagedLlamaDefaultServerFlags,
  ensureManagedLlamaFitContextFloor,
  ensureManagedLlamaGemmaReasoningFormat,
  formatReadyDefaultsSummary,
  hubCacheFolderToHfId,
  hubSnapshotManagedPaths,
  inferModelFamilyFromHint,
  inferOptimizationPresetFromModelHint,
  isDraftSidecarGgufFileName,
  isMmprojGgufFileName,
  isMtpCompanionGgufFileName,
  languageGgufStem,
  limitManagedLlamaCacheRam,
  managedMtpHead,
  mmprojNameMatchesLanguage,
  isQwenFamily,
  managedLlamaCommandHasCacheRam,
  managedLlamaCommandHasNoHost,
  managedLlamaCommandHasNoMmproj,
  managedLlamaCommandHasNoWebui,
  managedLlamaCommandHasParallel,
  managedLlamaSourceHint,
  managedLlamaSourceDisplayName,
  managedLlamaModelLabel,
  managedPickerValueForCmd,
  optimizationPresetDefaultsPatch,
  parseCustomManagedContextTokens,
  parseManagedLlamaBatchSize,
  parseManagedLlamaCacheTypeK,
  parseManagedLlamaCacheTypeV,
  parseManagedLlamaContextSize,
  parseManagedLlamaFlashAttn,
  parseManagedLlamaMmproj,
  parseManagedLlamaNgl,
  parseManagedLlamaModelSelection,
  parseManagedLlamaUbatchSize,
  pickPreferredMmprojPath,
  promoteManagedSentinelNglToAuto,
  resolveMmprojPathForManagedGguf,
  resolveMmprojPathForManagedSelection,
  resolveMmprojPathForManagedSource,
  resolveMtpPathForManagedGguf,
  resolveSiblingMmprojFromInventory,
  suggestContextWindowTokens,
  syncBatchSizeInManagedChatCommand,
  syncCacheTypeKInManagedChatCommand,
  syncCacheTypeVInManagedChatCommand,
  syncContextFlagInManagedChatCommand,
  syncFlashAttnInManagedChatCommand,
  syncManagedVisionProjectorInChatCommand,
  syncMmprojFlagInManagedChatCommand,
  syncMtpDraftInManagedChatCommand,
  syncNglFlagInManagedChatCommand,
  syncNoHostFlagInManagedChatCommand,
  syncNoMmprojFlagInManagedChatCommand,
  syncUbatchSizeInManagedChatCommand,
  tunePickedManagedChatCommand,
  withoutAutoTunedFlags,
} from './managed-llama-model-pick';
export type {
  CudaGpuDevice,
  GgufProfile,
  GpuOffloadAdvice,
  GpuVramCardEstimate,
  GpuVramCardUsage,
  GpuVramLevel,
  ManagedGpuOffloadMode,
  ManagedLlamaSizing,
  ManagedLlamaTuningPlan,
  ParsedGpuOffload,
  ProfileEstimateOptions,
  TensorSplitSlider,
} from './managed-llama-gpu-split';
export {
  cudaDeviceListArg,
  estimateProfileMb,
  formatGpuVramGb,
  ggufProfileAllowsQuantizedCache,
  parseManagedLlamaGpuOffload,
  planManagedLlamaTuning,
  recommendGpuOffload,
  estimateManagedLlamaVram,
  managedLlamaDeviceList,
  managedLlamaKvCacheWeight,
  overcommittedCards,
  shortCudaGpuName,
  syncGpuOffloadInManagedChatCommand,
  syncGpuOffloadFromParsed,
  syncTensorSplitSliderInManagedChatCommand,
  tensorSplitForGpus,
  tensorSplitSliderForCommand,
} from './managed-llama-gpu-split';
export type {
  EmbeddingsLoadStatus,
  EmbeddingsStatusResult,
  LlamaServerConsoleSnapshot,
  LlamaServerInstancePhase,
  LlamaServerLifecycleEvent,
  LlamaServerOutputEvent,
  LlamaServerProcessExitEvent,
  LlamaServerStartResult,
  LlamaServerStatusPayload,
  LlamaServerStatusResult,
  LlamacppManagedListModelsResult,
  LlamaServerStreamKind,
  ManagedServerHealthState,
} from './types/llama-server-ipc';
export type { ChatTemplateReasoningCaps } from './chat-template-reasoning';
export {
  GENERIC_REASONING_EFFORT_VALUES,
  QWEN_REASONING_EFFORT_VALUES,
  formatChatTemplateReasoningSummary,
  parseChatTemplateReasoning,
  parseLlamaServerPropsNctx,
  parseLlamaServerPropsReasoning,
} from './chat-template-reasoning';
export type {
  LlamaCppManaged,
  LlamaManagedRuntimeEndpoints,
  LlmConnectionConfig,
  LlmModelProfile,
  LlmProviderConfig,
  LlmOptimizationPreset,
  GemmaArchitectureHint,
  GemmaSamplingPreset,
  GemmaThinkingMode,
  LlmReasoningEffort,
  LlmReasoningSettingChange,
  AudioTranscriptionConfig,
  AudioTranscriptionProvider,
  AppConfig,
  ChatContainerSize,
  ChatThinkingDisplay,
  TtsProvider,
  FontFamilyOption,
  SystemFontInfo,
  MonacoWorkspaceEditorSettings,
  MonacoWorkspaceEditorThemeId,
  WorkspaceMonacoEditorScrollState,
  WorkspaceMonacoScrollByWorkspaceId,
  WorkspacePersistedOpenTab,
  WorkspacePersistedBrowserTab,
  WorkspacePersistedEditorGridSlot,
  WorkspacePersistedEditorGridColumn,
  WorkspacePersistedEditorGridLayout,
  WorkspaceOpenTabsState,
  WorkspaceOpenTabsByWorkspaceId,
  WorkspaceToolsConfig,
  McpServerConfig,
  McpServerTransport,
  McpHttpTransport,
  McpHttpAuth,
  McpTrust,
  McpToolDecision,
  McpSecretEntry,
  McpOAuthTokens,
  McpDiscoveredTool,
  McpServerStatus,
  McpHostStatus,
  McpRememberDecision,
  ContextCompressionConfig,
  HealthMonitorConfig,
  ModelManagerConfig,
} from './types/app-config';
export {
  CHAT_CONTAINER_SIZE_OPTIONS,
  CHAT_THINKING_DISPLAY_OPTIONS,
  LLM_REASONING_EFFORT_OPTIONS,
  LLM_QWEN_REASONING_EFFORT_OPTIONS,
  LLM_THINKING_MODE_OPTIONS,
  llmComposerEffortOptions,
  llmComposerEffortValue,
  llmEffortControlVisible,
  llmEffortSelectOptionsFromCaps,
  llmReasoningSelectChange,
  llmReasoningSelectOptions,
  llmReasoningSelectValue,
  llmThinkingControlVisible,
  CODE_FONT_FAMILY_OPTIONS,
  DEFAULT_CHAT_CONTAINER_SIZE,
  DEFAULT_CHAT_THINKING_DISPLAY,
  DEFAULT_KOKORO_TTS_VOICE,
  DEFAULT_OPENAI_TRANSCRIBE_MODEL,
  DEFAULT_OPENAI_TTS_BASE_URL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_TTS_PROVIDER,
  DEFAULT_WHISPER_MODEL,
  DEFAULT_MONACO_WORKSPACE_EDITOR_THEME_ID,
  MONACO_WORKSPACE_EDITOR_THEME_IDS,
  TTS_SPEECH_SPEED_DEFAULT,
  TTS_SPEECH_SPEED_MAX,
  TTS_SPEECH_SPEED_MIN,
  WHISPER_MODEL_OPTIONS,
  WHISPER_SIZE_REPOS,
  defaultModelForAudioProvider,
  filterDownloadedWhisperModels,
  isWhisperModelId,
  pickWhisperSettingsModel,
  whisperHubCacheDirname,
  UI_FONT_FAMILY_OPTIONS,
  UI_FONT_SIZE_REM_DEFAULT,
  UI_FONT_SIZE_REM_MAX,
  UI_FONT_SIZE_REM_MIN,
  UI_FONT_SIZE_REM_STEP,
  clampUiFontSizeRem,
  normalizeChatContainerSize,
  normalizeChatThinkingDisplay,
  resolveChatWindowState,
  resolveStartupWorkspaceId,
  shouldOpenHomePageOnStart,
  defaultMonacoWorkspaceEditorSettings,
  getDefaultContextCompression,
  maxContextCompressionTarget,
  normalizeMonacoWorkspaceEditorSettings,
  normalizeWorkspaceMonacoScrollByWorkspaceId,
  normalizeWorkspaceOpenTabsByWorkspaceId,
  normalizeWorkspaceOpenTabsState,
  normalizePersistedEditorGridLayout,
  persistedWorkspaceOpenTabId,
  WORKSPACE_EDITOR_GRID_MAX_COLUMNS,
  WORKSPACE_EDITOR_GRID_MAX_ROWS,
  pruneRemovedWorkspaceClientState,
  retainRendererWorkspaceOpenTabs,
  SecretValue,
  unwrapSecret,
  createEmptyMcpServer,
} from './types/app-config';
export {
  CTX_FLAG_NAMES,
  HF_FLAG_NAMES,
  llamaCommandUsesDraftMtp,
  LOCAL_DRAFT_MODEL_FLAG_NAMES,
  MODEL_FLAG_NAMES,
  readLlamaFlagValue,
  scanLlamaCommandTokens,
} from './llama-command-tokens';
export type { LlamaCppEmbeddingManagedLegacy, LlamaCppManagedLegacy, ShellQuotingPlatform } from './llama-cpp-managed';
export type {
  LlamaAddedFlag,
  LlamaAnalyzeOptions,
  LlamaCommandAnalysis,
  LlamaCommandEntry,
  LlamaFlagCatalog,
  LlamaFlagChange,
  LlamaFlagSpec,
  LlamaFlagStatus,
} from './llama-run-command';
export {
  analyzeLlamaRunCommand,
  appendLlamaFlag,
  buildManagedChatStartCommand,
  carryCustomLlamaFlags,
  diffLlamaCommands,
  normalizeLlamaCommandInput,
  parseLlamaServerHelp,
  preferredLlamaFlagName,
  removeLlamaEntry,
  setLlamaEntryValue,
} from './llama-run-command';
export {
  appendChatTemplateFileFlags,
  appendJinjaFlagToManagedChatCommand,
  appendQwenChatTemplateFlagsToManagedChatCommand,
  argvToShellCommandLine,
  buildLlamaServerArgv,
  DEFAULT_MANAGED_LLAMA_CHAT_RUN_COMMAND,
  DEFAULT_MANAGED_LLAMA_SOURCE_NAME,
  uniqueManagedLlamaSourceName,
  defaultLlamaCppManaged,
  detectShellQuotingPlatform,
  isLegacyLlamaCppManagedShape,
  managedLlamaCommandHasJinja,
  migrateLegacyLlamaCppManagedToCommands,
  parseHostFromLlamaCommand,
  parseManagedLlamaChatTemplateFile,
  prepareManagedLlamaShellCommand,
  shellQuoteArg,
  syncChatTemplateFileInManagedChatCommand,
} from './llama-cpp-managed';
export type { SelectLlmSourceModelPayload } from './llm-providers';
export {
  countLlmModels,
  findLlmModelLocation,
  findManagedLocalLlamaLocation,
  flattenLlmProvidersToConnections,
  mergeLlmProviderModel,
  patchLlmModelProfile,
  resolveActiveLlmConnection,
} from './llm-providers';
export type { LlmOptimizationPresetMeta } from './types/llm-presets';
export {
  LLM_OPTIMIZATION_PRESET_LIST,
  GEMMA_PRESET_DEFAULTS,
  optimizationPresetsForProvider,
  outerAgentBriefEnabled,
  QWEN_PRESET_DEFAULTS,
} from './types/llm-presets';
export { defaultLlmModelId, inferContextWindowTokens, isGemmaFamily, resolveContextWindowTokens } from './model-context';
export {
  PINNED_LM_STUDIO_PROVIDER_ID,
  PINNED_LLAMA_SERVER_URL_PROVIDER_ID,
  DEFAULT_URL_SOURCE_NAME,
  PINNED_OPENROUTER_PROVIDER_ID,
  PINNED_ANTHROPIC_PROVIDER_ID,
  PINNED_CLAUDE_CLI_PROVIDER_ID,
  OPENROUTER_DEFAULT_BASE_URL,
  isPinnedLmStudioProviderId,
  isPinnedLlamaServerUrlProviderId,
  isPinnedOpenRouterProviderId,
  isPinnedAnthropicProviderId,
  isPinnedClaudeCliProviderId,
  isPinnedLlmSourceId,
} from './llm-provider-ids';
export type {
  ClaudeCliModelOption,
  ClaudeCliMutationResult,
  ClaudeCliInstallKind,
  ClaudeCliInteractiveTerminalMode,
  ClaudeCliRateLimitWindow,
  ClaudeCliSettings,
  ClaudeCliStatus,
  ClaudeCliStatusResult,
  ClaudeCliUpdateState,
  ClaudeCliUsageSummary,
} from './claude-cli-ipc';
export {
  CLAUDE_CLI_AUTOCOMPACT_OPTIONS,
  CLAUDE_CLI_BRIDGE_LSP_READ_TOOLS,
  CLAUDE_CLI_BRIDGE_BROWSER_ACTION_TOOLS,
  CLAUDE_CLI_BRIDGE_BROWSER_READ_TOOLS,
  CLAUDE_CLI_BRIDGE_MUTATING_TOOLS,
  CLAUDE_CLI_BRIDGE_READ_TOOLS,
  CLAUDE_CLI_BRIDGE_MEMORY_TOOLS,
  CLAUDE_CLI_BRIDGE_AGENT_TOOLS,
  CLAUDE_CLI_BRIDGE_SUBAGENT_TOOLS,
  CLAUDE_CLI_INTERACTIVE_TERMINAL_OPTIONS,
  CLAUDE_CLI_MODELS,
  DEFAULT_CLAUDE_CLI_MODEL_ID,
  DEFAULT_CLAUDE_CLI_SETTINGS,
  claudeCliReasoningCaps,
  claudeCliSourceLabel,
  emptyClaudeCliUsageSummary,
  findClaudeCliModel,
  normalizeClaudeCliSettings,
} from './claude-cli-ipc';
export { claudePlanSteps, planTitleWithoutPrefix } from './claude-plan-steps';
export { createPlainTextStream, plainTerminalLines, plainTerminalText } from './terminal-plain-text';
export type { PlainTextStream } from './terminal-plain-text';
export { createInputWaitDetector, isTerminalAutoReply, predictInteractiveCommand } from './claude-tty-detect';
export type { InputWaitDetector, InputWaitReason } from './claude-tty-detect';
export { CLAUDE_TTY_TAB_ID_PREFIX, claudeTtyTabId, isClaudeTtyTabId } from './claude-tty-ipc';
export type {
  ClaudeTtyRunMessage,
  ClaudeTtyRunRequest,
  ClaudeTtyShellKind,
  ClaudeTtySessionInfo,
  ClaudeTtyState,
  ClaudeTtyStateEvent,
} from './claude-tty-ipc';
export { lmStudioOpenAiBaseUrlToRestOrigin } from './lm-studio-url';
export type {
  LmStudioLoadOptions,
  LmStudioModelCard,
  LmStudioListModelsResult,
  LmStudioMutationResult,
  LmStudioRunningConfig,
  LmStudioSettings,
} from './lm-studio-ipc';
export type { LlmSourcePingResult } from './llm-source-ping-ipc';
export type {
  OpenRouterCatalogModel,
  OpenRouterListModelsResult,
  OpenRouterPricing,
  OpenRouterReasoningInfo,
} from './openrouter-ipc';
export { openRouterReasoningCaps, openRouterSourceLabel } from './openrouter-ipc';
export type {
  AnthropicCatalogModel,
  AnthropicKeyStorage,
  AnthropicListModelsResult,
  AnthropicSetKeyResult,
  AnthropicSetModelResult,
  AnthropicStatus,
} from './anthropic-ipc';
export { anthropicReasoningCaps, anthropicSourceLabel, ANTHROPIC_EFFORT_ORDER } from './anthropic-ipc';
export {
  DEFAULT_LM_STUDIO_SETTINGS,
  LM_STUDIO_PLACEHOLDER_API_KEY,
  coerceLmStudioContextTokens,
  effectiveLmStudioContextTokens,
  lmStudioLoadOptions,
  lmStudioReasoningCaps,
  lmStudioRunningConfigDiffers,
  normalizeLmStudioSettings,
} from './lm-studio-ipc';
export type {
  ChatStructuredContentPart,
  ConversationMeta,
  ConversationMessage,
  Conversation,
  ConversationFile,
  ConversationFileMessage,
  ConversationSummary,
  DiffReviewStatus,
  MaybeAutoTitleResult,
  StreamPart,
  TurnEndedEarly,
  TurnGenerationStats,
} from './types/conversation';
export type {
  SubagentOutcome,
  SubagentRef,
  SubagentResultsReadyEvent,
  SubagentStartedEvent,
} from './types/subagent';
export { formatTokensPerSecond, turnTokensPerSecond } from './types/conversation';
export type {
  ConversationComposerState,
  ConversationModel,
  ConversationThinking,
  ConversationTurnSettings,
} from './conversation-composer';
export {
  activeConversationModel,
  DEFAULT_CONVERSATION_COMPOSER,
  newConversationComposer,
  normalizeConversationComposer,
  sameConversationComposer,
  sameConversationModel,
} from './conversation-composer';
export {
  auxiliaryTimelineEmbedsToolStatus,
  LEGACY_OUTER_BRIEF_STREAM_TAG,
  VALK_OUTER_BRIEF_STREAM_TAG,
  NUDGE_STREAM_TAG,
  REASONING_AUXILIARY_STREAM_TAG,
  PLANNER_STREAM_TAG,
  delegatedStreamPartsForDisplay,
  emptyPrimaryAssistantFallbackMessage,
  isValkOuterBriefStreamTag,
  isNudgeStreamTag,
  isReasoningAuxiliaryStreamTag,
  isPrimaryAssistantStreamTag,
  isShellStyleToolStreamTag,
  isHitlTrailStreamTag,
  isToolTrailStatusStreamTag,
  isToolLikeStreamTag,
  isInFlightToolPart,
  joinAllStreamPartTexts,
  joinPrimaryAssistantStreamText,
  normalizeReasoningStreamPart,
  normalizeStreamPart,
  normalizeStreamTag,
  persistedReasoningStreams,
  reasoningStreamPartsForDisplay,
  multiplexAuxiliaryStreamTimeline,
  buildTurnFeed,
  isActiveLiveThought,
  isActiveLiveNudge,
  turnFeedScrollKey,
  otherDelegatedStreamPartsForDisplay,
  persistedAuxiliaryStreamTimeline,
  primaryAssistantTextFromParts,
  clearPrimaryStreamParts,
  promotePrimaryToNudgeParts,
  primaryStreamPartsForDisplay,
  appendAndMergeReadToolPreviewChunk,
  appendReadToolPreviewChunk,
  findReadToolTrailTargetIndex,
  isReadToolPreviewStreamTag,
  isWorkspaceReadToolLabel,
  mergeReadPreviewIntoToolTrailParts,
  READ_TOOL_PREVIEW_STREAM_TAG,
  WORKSPACE_READ_TOOL_NAMES,
  TOOL_NODE_SMOKE_STREAM_TAG,
  TOOL_OVERLAY_STREAM_TAG,
  TOOL_PYTEST_STREAM_TAG,
  TOOL_SMOKE_STREAM_TAG,
  RUN_COMMAND_STREAM_TAG_PREFIX,
  isRunCommandStreamTag,
  SHELL_STYLE_TOOL_STREAM_TAGS,
  shellDelegatedStreamPartsForDisplay,
  shouldIgnoreWhitespaceOnlyModelChunkDuringTool,
  streamPlainOneLine,
  hitlTrailStreamTag,
  toolTrailStatusIdFromStreamTag,
  toolTrailStatusStreamTag,
  HITL_TRAIL_STREAM_PREFIX,
  TOOL_TRAIL_STATUS_STREAM_PREFIX,
} from './stream-parts';
export type { PersistedAssistantStreamFields, TurnFeedItem } from './stream-parts';
export {
  condenseToolTrailText,
  readToolPreviewBody,
  readToolPreviewTail,
  readToolPreviewTailForDisplay,
  readToolStatusHeadline,
  READ_TOOL_STREAM_BODY_MARKER,
  delegatedStreamPartMeta,
  shellStreamPartBadgeMeta,
  shellStreamPartPillState,
  shouldShowReadToolPreview,
  streamPartIsExpandable,
  terminalTailPreview,
  toolStatusStreamPartMeta,
  toolStatusStreamPartPillState,
} from './tool-trail-pill';
export type { ToolTrailPillState } from './tool-trail-pill';
export {
  humanizeToolName,
  isStoppedToolCall,
  isSubagentSpawnCall,
  plural,
  isRunCommandLaneRunning,
  runCommandIdFromReport,
  runCommandLaneId,
  formatThoughtDuration,
  formatToolDuration,
  TOOL_PILL_SLOW_MS,
  toolPillGroupLabel,
  activityHeadline,
  toolCallsRunMs,
  toolPillLabel,
  toolPillMeta,
  toolPillsGroupTogether,
  toolPillFamily,
  isAwaitingApprovalText,
  isDeclinedToolCall,
  isQuietCommandLane,
  toolOutcomeNotes,
  toolPillVerb,
  toolTargetFromRunningDetail,
} from './tool-pill-label';
export type { ActivityHeadline, ToolPillCategory, ToolPillFamily, ToolPillLabel } from './tool-pill-label';
export { classifyShellCommand } from './shell-command-intent';
export type { ShellCommandIntent } from './shell-command-intent';
export type { ParsedAgentStreamPayload } from './stream-payload';
export { parseAgentStreamPayload, parseAgentStreamValue } from './stream-payload';
export type {
  AppendConversationFileJournalRequest,
  ConversationFileJournalEntry,
  ConversationFileJournalOp,
  ConversationFileJournalTreeEntry,
  ConversationTimelineInvertAction,
  RestoreConversationTimelineRequest,
  RestoreConversationTimelineResult,
} from './types/conversation-timeline';
export {
  canRestoreToUserMessage,
  fallbackJournalFromMessages,
  invertJournalEntries,
  isConversationFileJournalOp,
  journalAffectedPath,
  journalPreviewPaths,
  journalUserIdsToInvert,
  lastUserMessageId,
  parseFileJournalSsePayload,
  resolveRestoreUserIndex,
  truncateMessagesAfterUserTurn,
} from './conversation-timeline';
export type {
  ResetTurnFilesRequest,
  ResetTurnFilesResult,
  TurnEditedFile,
  TurnEditedFileRow,
  TurnEditedFileStatus,
  TurnFileDiffResult,
} from './types/turn-edits';
export { firstJournalEntryPerPath, textLineChangeCounts } from './turn-edits';
export type {
  ClaraAgentMode,
  LlmAgentRole,
  LlmStatus,
  LlmStatusPayload,
  PlannerProgress,
  PlannerStep,
  PlannerStepState,
} from './types/llm';
export { claraModeFromLlmRole } from './types/llm';
export type { FileEntry, WorkspaceFilesChangedMessage } from './types/files';
export type { TtsStreamPacket } from './types/tts';
export type { HostOsInfo } from './types/host-os';
export type { ScriptLaunchPlan } from './types/script';
export type { DiffRow, DiffRowKind, FileDiffPayload, WorkspaceFileWriteOptions } from './types/diff';
export { diffLineChangeCounts, formatDiffLineChangeSummary } from './diff-stats';
export { editDiffCounts, parseEditDiff } from './edit-diff';
export type { EditDiffLine, EditDiffLineKind } from './edit-diff';
export type { DiffLineChangeCounts } from './diff-stats';
export {
  hitlTrailItemsFromArtifacts,
  hitlTrailItemsToStreamParts,
  hitlTrailKindLabel,
  hitlTrailPanelTitle,
  hitlTrailRowKindText,
  hitlTrailStatusLabel,
  mergeHitlTrailIntoAuxiliaryTimeline,
} from './hitl-trail';
export type { HitlTrailArtifact, HitlTrailItem, HitlTrailKind } from './hitl-trail';
export type { LspDashboardServerEntry, LspDashboardStatus, LspLifecyclePhase } from './types/lsp-dashboard';
export type { LspEditorDiagnostic, LspEditorDiagnosticsPayload } from './types/lsp-editor-diagnostics';
export { lspServerKindForWorkspaceRelativePath } from './lsp-file-policy';
export type {
  GdscriptDiagnosticsProfile,
  GdscriptLspSettings,
  LspServerCatalogEntry,
  LspServersSettings,
} from './lsp-settings';
export { LSP_SERVER_CATALOG, defaultLspServersSettings, normalizeLspServersSettings } from './lsp-settings';
export type {
  SubagentFallback,
  SubagentRoleConfig,
  SubagentThinking,
  SubagentThinkingLevel,
  SubagentToolGroup,
  SubagentsConfig,
} from './subagents-config';
export {
  SUBAGENT_TOOL_GROUPS,
  defaultSubagentsConfig,
  newSubagentRole,
  normalizeSubagentsConfig,
} from './subagents-config';
export type {
  LspEditorFeature,
  LspEditorFeatureResponse,
  LspEditorFeatureResults,
  LspFileRenameIpc,
  LspWireColor,
  LspWireInlayHint,
  LspWireLocation,
  LspWireRange,
  LspWireTextEdit,
} from './lsp-editor-features';
export type { LspServerKind } from './lsp-file-policy';
export {
  LSP_EXTENSION_TO_SERVER,
  LSP_EXTENDED_FEATURE_MONACO_LANGUAGE_IDS,
  LSP_MONACO_LANGUAGE_IDS,
  LSP_SEMANTIC_LEGEND_PREFETCH_SERVER_IDS,
  LSP_SEMANTIC_LEGEND_SERVER_IDS,
  lspServerIdForMonacoLanguageId,
} from './lsp-file-policy';
export type { AcceptCommandAction, AcceptCommandFinishedEvent, AcceptCommandPayload } from './types/accept-command';
export {
  ACCEPT_COMMAND_KIND_ADMIN_ELEVATION,
  ACCEPT_COMMAND_KIND_ADMIN_ELEVATION_TOOL,
  ACCEPT_COMMAND_KIND_DEFERRED_TOOL,
  acceptCommandGrantsAdminElevation,
  createAdminElevationAcceptPayload,
  isAdminElevationKind,
} from './types/accept-command';
export type {
  PlanConfirmFileChange,
  PlanConfirmPayload,
  PlanConfirmResolvedQuestion,
  PlanFileOperation,
} from './types/plan-confirm';
export {
  normalizePlanConfirmFileChange,
  normalizePlanConfirmFilesToChange,
} from './types/plan-confirm';
export type {
  AgentQuestionPayload,
  QuestionAnswer,
  QuestionOption,
  QuestionPrompt,
} from './types/agent-question';
export type { ThemeProposalAction, ThemeProposalFinishedEvent, ThemeProposalPayload } from './types/theme-proposal';
export { isThemeProposalPayload } from './types/theme-proposal';
export type { BuildPlanChunkPayload, BuildPlanOpenPayload, BuildPlanStreamEndPayload } from './types/build-plan';
export type { CopyConfirmItem, CopyConfirmPayload } from './types/copy-confirm';
export type { DeleteConfirmEntry, DeleteConfirmPayload } from './types/delete-confirm';
export type {
  StagedTransferBatchPayload,
  StagedTransferFileResolution,
} from './types/staged-transfer-batch';
export type {
  WorkspaceContextState,
  WorkspaceChangeKind,
  WorkspaceFilesChangedPayload,
  WorkspaceChangeRecord,
  WorkspaceContextSyncExtras,
  WorkspaceFileChangesForSync,
  PythonInterpreterListItem,
  EnsureWorkspaceChecksResult,
  EnsureWorkspaceSystemPromptResult,
} from './types/workspace-context';
export type {
  HealthLogLevel,
  HealthLogRecord,
  HealthMetricsSnapshot,
  GpuInfo,
  RuntimeHealthSnapshot,
  SidecarStartupState,
} from './types/health';
export {
  DEFAULT_THUMB_MAX_EDGE,
  computeThumbDimensions,
  parseThumbMaxEdge,
} from './nemo-asset-thumb';
export type {
  HuggingFaceModelFile,
  HuggingFaceModelSearchItem,
  HuggingFaceModelDetails,
  HuggingFaceOwnerInfo,
  ModelManagerHfDetailsResult,
  ModelManagerEntryKind,
  ModelManagerFileEntry,
  ModelManagerHfFilesResult,
  ModelManagerHfSearchResult,
  ModelManagerListModelsResult,
  ModelManagerMutationResult,
  HfDownloadId,
  HfDownloadPhase,
  HfDownloadProgressEvent,
  HfDownloadSnapshot,
  HfDownloadStatus,
  ModelManagerDownloadHfResult,
  SecretStorageMode,
} from './types/model-manager';
export type {
  DependencyActionResult,
  DependencyId,
  DependencyInfo,
  DependencyProgressEvent,
  DependencyProgressPhase,
  DependencySource,
  DependencyState,
  LlamaServerChannel,
  LlamaServerVariant,
} from './types/dependencies';
export {
  DEPENDENCY_COMPONENTS,
  DEPENDENCY_IDS,
  DEPENDENCY_LABELS,
  DEPENDENCY_DESCRIPTIONS,
  DEPENDENCY_SIZE_HINTS,
  DEPENDENCY_SOURCES,
  LLAMA_SERVER_CHANNELS,
  LLAMA_SERVER_VARIANTS,
  LLAMA_SERVER_VARIANT_LABELS,
  defaultDependencyCatalog,
  dependencyComponents,
  whisperModelSource,
} from './types/dependencies';

export type { WebSearchEngineOption } from './web-search-engines';
export {
  WEB_SEARCH_ENGINES,
  WEB_SEARCH_ENGINE_IDS,
  normalizeWebSearchEngines,
} from './web-search-engines';
export type {
  OpenAiCompatCheck,
  OpenAiCompatCheckStatus,
  OpenAiCompatEndpoint,
  OpenAiCompatListResult,
  OpenAiCompatModel,
  OpenAiCompatSettings,
  OpenAiCompatTestResult,
  OpenAiCompatThinkingMethod,
  OpenAiCompatTokensField,
} from './openai-compat';
export {
  DEFAULT_OPENAI_COMPAT_SETTINGS,
  normalizeOpenAiCompatSettings,
  openAiCompatBaseUrl,
  parseOpenAiCompatExtraBody,
} from './openai-compat';
