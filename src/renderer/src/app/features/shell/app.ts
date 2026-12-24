/**
 * Main chat shell: conversations, workspace chrome, IPC-driven streaming, and layout resize handles.
 * TTS playback lives in {@link TtsPlaybackService}; this component wires signals and `ElectronService` streams.
 */
import { Component, computed, effect, HostListener, inject, linkedSignal, model, NgZone, OnDestroy, OnInit, QueryList, signal, untracked, ViewChild, ViewChildren } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import type {
  AppConfig,
  ChatStructuredContentPart,
  ConversationFileJournalEntry,
  ComposerRunMode,
  ConversationModel,
  ConversationThinking,
  ConversationTurnSettings,
  Workspace,
  WorkspaceFilesChangedMessage,
  WorkspaceOpenTabsState,
  LspEditorDiagnostic,
  LlmConnectionConfig,
  LlmReasoningSettingChange,
  MenuFileCommand,
  ThemeProposalFinishedEvent,
  TurnEditedFile,
} from '@shared/index';
import {
  fallbackJournalFromMessages,
  invertJournalEntries,
  journalPreviewPaths,
  journalUserIdsToInvert,
  resolveRestoreUserIndex,
  acceptCommandGrantsAdminElevation,
  activeConversationModel,
  findLlmModelLocation,
  sameConversationModel,
  createAdminElevationAcceptPayload,
  isAdminElevationKind,
  DEFAULT_KOKORO_TTS_VOICE,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_TTS_PROVIDER,
  COMPOSER_RUN_MODES,
  composerApplyMode,
  composerModeForBackend,
  effectiveLmStudioContextTokens,
  resolveActiveLlmConnection,
  resolveChatWindowState,
  resolveStartupWorkspaceId,
  retainRendererWorkspaceOpenTabs,
  reorderFavoriteWorkspaces,
  setWorkspaceFavorite,
  sortRecentWorkspaces,
  TTS_SPEECH_SPEED_DEFAULT,
  TTS_SPEECH_SPEED_MAX,
  TTS_SPEECH_SPEED_MIN,
  unwrapSecret,
} from '@shared/index';
import { ChatActiveStackComponent } from '../chat/chat-active-stack/chat-active-stack';
import { ChatConversationHubComponent, chatBusyReason } from '../chat/chat-conversation-hub/chat-conversation-hub';
import type { ChatMessage } from '../chat/chat-box/chat-box';
import {
  type ChatContextFile,
  chatContextFileFromEditorSelection,
  chatContextFileKey,
  chatContextFilesEqual,
  formatAttachedFileText,
  formatAttachedImageText,
  structuredContentForBackendRequest,
  isImagePath,
  type EditorSelectionPayload,
} from '../chat/chat-context-bar/chat-context-file';
import type { ChatContextDroppedPath } from '../chat/chat-context-bar/chat-context-drop';
import {
  ConversationSessionService,
  firstTopLevelConversation,
  pickTtsFlushText,
  ANSWERED_IN_ASSISTANT,
} from './conversation-session.service';
import { conversationRestorePrompt } from '../../shared/themed-confirm-dialog/format-restore-prompt';

export { pickTtsFlushText };
import {
  chatFileTabBasename,
  chatFileTabId,
  chatFileTabModelKey,
  allFileTabIds,
  deactivateBuildPlanTab,
  fileTabIdsToLeft,
  fileTabIdsToRight,
  findTabByModelKey,
  openEditorFileRefFromTab,
  openTabForRenamedFile,
  replaceFileTabAfterSaveAs,
  retargetFileTabPath,
  type ChatFileTab,
  type ChatFileTabBrowser,
  browserChatFileTab,
  turnDiffChatFileTab,
  workspaceChatFileTab,
  buildPlanChatFileTab,
} from './app-chat-file-tabs';
import {
  addTabToSlot,
  allTabsFlat,
  firstSlotId,
  removeTabEverywhere,
  removeTabFromSlot,
  replaceTabInSlot,
  resolveFocusedSlotId,
  setActiveTab,
  singleSlotLayout,
  slotById,
  slotIdsContainingModelKey,
  slotIdsContainingTabId,
  splitSlotWithNewTab,
  updateTabsEverywhere,
  type EditorGridLayout,
  type EditorGridSlot,
} from './editor-grid/editor-grid-layout';
import { editorGridLayoutFromPersistedState, serializeEditorGridOpenTabs } from './editor-grid/editor-grid-persistence';
import { EditorGridComponent, type EditorGridFileDrop } from './editor-grid/editor-grid';
import {
  editorModelKeyForAbsolutePath,
  isBrowserTabModelKey,
  isTurnDiffModelKey,
  relativePathFromModelKey,
  TURN_DIFF_MODEL_KEY_PREFIX,
  type OpenEditorFileRef,
} from '../workspace/open-editor-file-ref';
import {
  WorkspaceMonacoModelStore,
  type WorkspaceMonacoSaveAsResult,
} from '../workspace/workspace-monaco/workspace-monaco-model-store';
import type { WorkspaceMonacoLspNavigatePayload } from '../workspace/workspace-monaco/workspace-monaco-lsp';
import { applyAppFontOverrides } from '../../core/theme/app-font-overrides';
import { SETTINGS_TABS, type SettingsTab } from '../settings/settings/settings-tabs';
import {
  buildContextCapacitySnapshot,
  CONTEXT_CHAT_BLOCKED_PERCENT,
  estimateTranscriptContextTokens,
} from '../status/context-capacity/context-capacity.utils';
import { EditorLspStatusComponent } from './editor-lsp-status/editor-lsp-status';
import { LlamaStatusIndicator } from '../status/llama-status-indicator/llama-status-indicator';
import { ProviderPickerComponent } from '../status/provider-picker/provider-picker';
import { MainPanelEmptyStateComponent } from './main-panel-empty-state/main-panel-empty-state';
import { TutorialCoordinator } from '../tutorial/tutorial-coordinator';
import { WorkspaceComponent } from '../workspace/workspace/workspace';
import {
  WorkspaceMonacoComponent,
  type WorkspaceMonacoDiffFileResetEvent,
  type WorkspaceMonacoDiffFileStepRequest,
  type WorkspaceMonacoReadOnlyDiff,
} from '../workspace/workspace-monaco/workspace-monaco';
import {
  turnResetWorkspaceNote,
  type TurnDiffOpenRequest,
} from '../chat/chat-box/turn-edits-footer/turn-edits-footer';
import { findTurnEditedFiles } from './ended-turn';
import type { EditorOutlineSymbol } from '../workspace/editor-outline/editor-outline';
import { editorModelKeyForRelativePath } from '../workspace/open-editor-file-ref';
import { ImageViewerComponent } from '../workspace/image-viewer/image-viewer';
import { BrowserViewComponent } from '../browser/browser-view/browser-view';
import { BrowserTabStore } from '../browser/browser-tab-store';
import type { BrowserTabOpenedEvent } from '@shared/browser/browser-ipc';
import { browserTabIdsIn, browserTabsIn, insertBackgroundTab, slotIdOfTab, syncBrowserTabMeta } from './editor-grid/editor-grid-browser-tabs';
import { isViewableImagePath } from '../workspace/image-viewer/image-viewer-formats';
import { planOpenWorkspaceImageTab } from './app-image-file-tabs';
import { WorkspaceTerminalDockComponent } from '../workspace-terminal/workspace-terminal-dock';
import { isBrowserBridgeTab } from '../../core/dev-bridge/bridge-tab';
import { AppUpdateStatusService } from '../../core/app-update-status.service';
import { CoreDependenciesStatusService, coreDependenciesNeeded } from '../../core/core-dependencies-status.service';
import { SidecarStatusService } from '../../core/sidecar-status.service';
import { ElectronService, type HitlAnsweredElsewhere, type MainWindowView } from '../../core/electron.service';
import { TtsPlaybackService } from '../../core/tts-playback.service';
import { ThemedConfirmDialogService } from '../../shared/themed-confirm-dialog/themed-confirm-dialog.service';
import { ThemedConfirmDialogComponent } from '../../shared/themed-confirm-dialog/themed-confirm-dialog';
import { ThemedPromptDialogComponent } from '../../shared/themed-prompt-dialog/themed-prompt-dialog';
import { DiagramViewerComponent } from '../../shared/diagram-viewer/diagram-viewer';
import {
  activeStreamWorkspaceSwitchPrompt,
  unsavedCloseFileTabPrompt,
  unsavedWorkspaceSwitchPrompt,
  detachedFileClosePrompt,
  activeBuildPlanClosePrompt,
  closeAppWithRunningAgentsPrompt,
  closeWorkspacePrompt,
} from '../../shared/themed-confirm-dialog/format-unsaved-workspace-detail';
import { askWorkspaceTrust } from '../../shared/themed-confirm-dialog/format-workspace-trust-prompt';
import { normalizePathSlashes, workspaceRelativePathIfUnderRoot } from '../../utils/workspace-relative-path';
import { LucideAngularModule } from 'lucide-angular';
import { GridSpinnerComponent } from '../../shared/grid-spinner/grid-spinner';
import type { AcceptCommandFinishedEvent, SubagentResultsReadyEvent } from '@shared/index';

function parentRelativePath(relativePath: string): string {
  const norm = normalizePathSlashes(relativePath);
  const slash = norm.lastIndexOf('/');
  return slash >= 0 ? norm.slice(0, slash) : '';
}

/** Editor bindings for one grid slot (what its Monaco / image viewer should show). */
export interface EditorGridSlotView {
  slotId: string;
  activeTabId: string | null;
  /** Active model key, or null when the slot has no tab. */
  activeModelKey: string | null;
  activeRelativePath: string | null;
  /** True when the active tab is an image rendered by the image viewer. */
  activeIsImage: boolean;
  /** Monaco-only active key (null for image tabs). */
  monacoActiveModelKey: string | null;
  monacoActiveRelativePath: string | null;
  imageRelativePath: string | null;
  /** Text-file refs Monaco should hold models for. */
  monacoOpenEditorFiles: OpenEditorFileRef[];
  monacoOpenFileRelativePaths: string[];
  /** The active tab's browser page, or null when the active tab is not a browser tab. */
  browserTab: ChatFileTabBrowser | null;
  /** The slot holds at least one browser tab (mounts the browser panel). */
  hasBrowserTabs: boolean;
}

export function editorGridSlotView(slot: EditorGridSlot): EditorGridSlotView {
  const activeTabId = slot.activeTabId;
  const activeModelKey = activeTabId?.startsWith('file:')
    ? activeTabId.slice(5) || null
    : isTurnDiffModelKey(activeTabId)
      ? activeTabId
      : null;
  const activeRelativePath = activeModelKey ? relativePathFromModelKey(activeModelKey) : null;
  const activeIsImage = !!activeRelativePath && isViewableImagePath(activeRelativePath);
  const monacoOpenEditorFiles = slot.tabs
    .map((t) => openEditorFileRefFromTab(t))
    .filter((f): f is NonNullable<typeof f> => {
      if (!f) {
        return false;
      }
      if (f.outsideWorkspace) {
        return true;
      }
      return !isViewableImagePath(f.relativePath ?? '');
    });
  const monacoOpenFileRelativePaths = slot.tabs
    .map((t) => t.relativePath)
    .filter((p): p is string => !!p?.trim() && !isViewableImagePath(p));
  return {
    slotId: slot.id,
    activeTabId,
    activeModelKey,
    activeRelativePath,
    activeIsImage,
    monacoActiveModelKey: activeIsImage ? null : activeModelKey,
    monacoActiveRelativePath: activeIsImage ? null : activeRelativePath,
    imageRelativePath: activeIsImage ? activeRelativePath : null,
    monacoOpenEditorFiles,
    monacoOpenFileRelativePaths,
    browserTab: slot.tabs.find((t) => chatFileTabId(t) === activeTabId)?.browser ?? null,
    hasBrowserTabs: slot.tabs.some((t) => !!t.browser),
  };
}

/** What a turn of a conversation sends besides its text: its model and thinking. */
function turnSettingsOf(composer: ConversationTurnSettings): ConversationTurnSettings {
  const { modelId, claudeModel, thinkingMode, reasoningEffort } = composer;
  return { modelId, claudeModel, thinkingMode, reasoningEffort };
}

@Component({
  selector: 'app-root',
  imports: [
    ChatActiveStackComponent,
    ChatConversationHubComponent,
    EditorLspStatusComponent,
    LlamaStatusIndicator,
    ProviderPickerComponent,
    MainPanelEmptyStateComponent,
    LucideAngularModule,
    WorkspaceComponent,
    WorkspaceMonacoComponent,
    ImageViewerComponent,
    BrowserViewComponent,
    WorkspaceTerminalDockComponent,
    ThemedConfirmDialogComponent,
    ThemedPromptDialogComponent,
    DiagramViewerComponent,
    EditorGridComponent,
    GridSpinnerComponent,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css'
})
export class App implements OnInit, OnDestroy {
  @ViewChildren(WorkspaceMonacoComponent) private workspaceMonacos?: QueryList<WorkspaceMonacoComponent>;
  @ViewChildren(BrowserViewComponent) private browserViews?: QueryList<BrowserViewComponent>;
  @ViewChild(WorkspaceComponent) private workspacePanel?: WorkspaceComponent;
  @ViewChild(WorkspaceTerminalDockComponent) private workspaceTerminalDock?: WorkspaceTerminalDockComponent;
  private readonly monacoStore = inject(WorkspaceMonacoModelStore);
  protected readonly browserTabs = inject(BrowserTabStore);
  private readonly tutorial = inject(TutorialCoordinator);
  private shellDestroyed = false;
  protected readonly conversationSession = inject(ConversationSessionService);
  protected readonly messages = this.conversationSession.messages;
  protected readonly pendingIds = this.conversationSession.pendingIds;
  protected readonly conversationActivity = this.conversationSession.conversationActivity;
  protected readonly loading = this.conversationSession.loading;
  protected readonly conversations = this.conversationSession.conversations;
  protected readonly activeConversationId = this.conversationSession.activeConversationId;
  /**
   * Session that owns the workspace attachment (LSP, editor, terminals): a sub-agent's conversation
   * is viewed under its parent's, since the sub-agent's own session has no workspace of its own.
   */
  protected readonly workspaceSessionId = computed(
    () => this.conversationSession.activeParentConversationId() ?? this.activeConversationId(),
  );
  protected readonly streamingParts = this.conversationSession.streamingParts;
  protected readonly streamingPlanner = this.conversationSession.streamingPlanner;
  protected readonly streamingFinalText = this.conversationSession.streamingFinalText;
  protected readonly chatHubView = this.conversationSession.chatHubView;
  protected readonly processingToolsActive = this.conversationSession.processingToolsActive;
  protected readonly creatingConversation = this.conversationSession.creatingConversation;
  /** The Python sidecar is still booting: no workspace can be entered and the chat panel is covered. */
  protected readonly sidecarLoading = inject(SidecarStatusService).loading;
  /** A workspace was just entered and its conversation is not on screen yet: the chat is hidden. */
  protected readonly workspaceConversationLoading = this.conversationSession.workspaceConversationLoading;
  /** Any reason to cover the expanded chat and show the spinner over it. */
  protected readonly chatBusy = computed(
    () => this.creatingConversation() || this.sidecarLoading() || this.workspaceConversationLoading(),
  );
  /** What the spinner over the expanded chat is waiting for, named as the chat sidebar names it. */
  protected readonly chatBusyReason = computed(() =>
    chatBusyReason(this.sidecarLoading(), this.workspaceConversationLoading()),
  );

  protected readonly appConfig = signal<AppConfig | null>(null);
  protected readonly pinned = model(false);
  protected readonly fontSize = model(0.9);
  protected readonly speechEnabled = model(false);
  protected readonly selectedVoice = model(DEFAULT_KOKORO_TTS_VOICE);
  protected readonly ttsSpeechSpeed = signal(TTS_SPEECH_SPEED_DEFAULT);
  protected readonly talkStatus = model('');
  /** Errors / hints from talk capture (shown in composer status row). */
  protected readonly talkModeDetailStatus = model('');
  protected readonly talkEnabled = model(false);
  /**
   * The open conversation's composer as stored with it. A sub-agent's (read-only) conversation shows
   * its parent's, without Admin: sub-agents never run elevated.
   */
  private readonly activeComposer = computed(() => {
    const parent = this.conversationSession.activeParentConversationId();
    const composer = this.conversationSession.composerFor(parent ?? this.activeConversationId());
    return parent ? { ...composer, admin: false } : composer;
  });
  /** When true, backend applies proposed edits immediately without diff review pause (`auto_apply_mode`). */
  protected readonly autoApplyMode = linkedSignal(() => this.activeComposer().autoApply);
  /** Per-conversation admin ``run_command`` grant, shown as the composer Admin chip. */
  protected readonly adminElevationGranted = linkedSignal(() => this.activeComposer().admin);
  /** What Python was last told about each conversation's Admin chip this run. */
  private readonly adminElevationSynced = new Map<string, boolean>();
  /** The conversation the app's model was last matched to (see {@link followConversationModel}). */
  private modelConversationId: string | null = null;
  /** A switch to the open conversation's model in flight: the app's model is not recorded until it lands. */
  private modelSwitch: ({ conversationId: string } & ConversationModel) | null = null;
  /** Model switches still landing (see {@link followConversationModel}). */
  private modelSwitchesInFlight = 0;
  /** True while the Admin-chip grant HITL is waiting in this conversation. */
  protected readonly adminElevationPending = computed(() =>
    this.messages().some(
      (m) =>
        m.role === 'accept_command' &&
        isAdminElevationKind(m.payload.kind) &&
        (m.reviewStatus ?? 'pending') === 'pending',
    ),
  );
  /** Composer run mode: agent (ReAct), ask (read-only), or plan (plan-and-execute). */
  protected readonly composerMode = linkedSignal<ComposerRunMode>(() => this.activeComposer().mode);
  /** The open conversation's draft (restore puts the selected user prompt back here). */
  protected readonly composerDraft = linkedSignal(() => this.activeComposer().draft);
  /** The open conversation's own thinking settings (unset fields: the source's from Settings). */
  protected readonly composerThinking = computed<ConversationThinking>(() => {
    const { thinkingMode, reasoningEffort } = this.activeComposer();
    return { thinkingMode, reasoningEffort };
  });
  /** Live build-plan markdown streamed from the planner before finalize. */
  protected readonly buildPlanLiveContent = signal<{ relativePath: string; content: string } | null>(null);
  /** Monaco model keys currently receiving live build-plan chunks (skip disk reload). */
  protected readonly buildPlanStreamingKeys = signal<ReadonlySet<string>>(new Set());
  /** Active build plan per conversation (preview tab + cancel lifecycle). */
  private readonly activeBuildPlanByConversation = new Map<
    string,
    { planId: string; relativePath: string; active: boolean }
  >();
  /**
   * Last prompt token reading per conversation (from API usage metadata, or the estimate a
   * compaction reports for the prompt it left). Kept across chat switches in this session — the
   * UI transcript heuristic can dwarf the real prompt after compaction / HITL cards, and falling
   * back to it on reload falsely reports 100%.
   */
  protected readonly measuredPromptTokensByConversation = signal<Record<string, number>>({});
  /**
   * Transcript heuristic at the moment ``measuredPromptTokensByConversation`` was last set.
   * Growth above this is added so the meter keeps updating while tools stream after a measurement.
   */
  protected readonly measuredBaselineFallbackByConversation = signal<Record<string, number>>({});
  protected readonly activeMeasuredPromptTokens = computed(() => {
    const id = this.activeConversationId();
    if (!id) {
      return null;
    }
    const tokens = this.measuredPromptTokensByConversation()[id];
    return typeof tokens === 'number' && Number.isFinite(tokens) && tokens > 0 ? tokens : null;
  });
  protected readonly activeMeasuredBaselineFallbackTokens = computed(() => {
    const id = this.activeConversationId();
    if (!id) {
      return null;
    }
    const tokens = this.measuredBaselineFallbackByConversation()[id];
    return typeof tokens === 'number' && Number.isFinite(tokens) && tokens >= 0 ? tokens : null;
  });
  /** Main window zoom state (frameless window controls). */
  protected readonly windowMaximized = signal(false);

  // Workspace management
  protected readonly workspaces = signal<Workspace[]>([]);
  protected readonly currentWorkspaceId = signal<string | null>(null);
  /** Dev bridge tab only: what the app's own main window has open (tabs do not change it). */
  private readonly mainWindowView = signal<MainWindowView | null>(null);
  /** After Join, the tab follows the main window until it picks a workspace or conversation itself. */
  private followingMainWindow = false;
  /** True while the tab applies a main-window change (it is not the tab's own pick). */
  private applyingMainWindowView = false;
  /** Main-window changes are applied one at a time, in order. */
  private mainWindowFollow: Promise<void> = Promise.resolve();
  /** The main window's workspace, offered on a bridge tab's home page as "Join main window". */
  protected readonly mainWindowWorkspace = computed(() => {
    const id = this.mainWindowView()?.workspaceId;
    return (id && this.workspaces().find((ws) => ws.id === id)) || null;
  });
  /** Welcome-screen preference: skip restoring the last workspace on launch. */
  protected readonly defaultHomePageOnStart = signal(false);
  /**
   * After a home-on-start launch, ignore persisted `currentWorkspaceId` from config
   * broadcasts until the user opens a workspace this session.
   */
  private holdStartupHomePage = false;
  protected readonly currentWorkspace = computed(() => {
    const id = this.currentWorkspaceId();
    return this.workspaces().find(w => w.id === id) ?? null;
  });
  protected readonly currentWorkspacePath = computed(() => this.currentWorkspace()?.path?.trim() ?? '');
  /** Editor grid: up to 3 columns x 3 slots, each slot a tab group with its own Monaco instance. */
  protected readonly editorGrid = signal<EditorGridLayout>(singleSlotLayout());
  /** Slot that owns keyboard focus; shell-level editor bindings (outline, diff, reveal) follow it. */
  protected readonly focusedSlotId = signal<string | null>(firstSlotId(this.editorGrid()));
  protected readonly focusedSlot = computed<EditorGridSlot | null>(() => {
    const layout = this.editorGrid();
    return slotById(layout, this.focusedSlotId()) ?? layout.columns[0]?.slots[0] ?? null;
  });
  /** Open file tabs of the focused slot (paths relative to current workspace). */
  protected readonly fileTabs = computed<ChatFileTab[]>(() => this.focusedSlot()?.tabs ?? []);
  /** Every open tab across the grid, de-duplicated by model key. */
  protected readonly allFileTabs = computed(() => allTabsFlat(this.editorGrid()));
  /** Files attached to the next chat turn (images sent inline; others referenced by path). */
  protected readonly chatContextFiles = signal<ChatContextFile[]>([]);
  /** Unpinned editor line-range chip (cleared on file switch). */
  protected readonly editorSelectionChip = signal<ChatContextFile | null>(null);
  /** Staged attachments shown in the composer (pinned + ephemeral selection). */
  protected readonly composerContextFiles = computed(() => {
    const pinned = this.chatContextFiles();
    const ephemeral = this.editorSelectionChip();
    if (!ephemeral) {
      return pinned;
    }
    if (pinned.some((f) => chatContextFileKey(f) === chatContextFileKey(ephemeral))) {
      return pinned;
    }
    return [...pinned, ephemeral];
  });
  protected readonly composerAttachmentCount = computed(() => this.composerContextFiles().length);
  /** Model keys with unsaved Monaco buffers (shared store; mirrored to main for workspace-switch confirm). */
  protected readonly monacoUnsavedPaths = this.monacoStore.unsavedKeys;
  protected readonly monacoDetachedPaths = this.monacoStore.detachedKeys;
  /** One-shot scroll target after cross-file go-to-definition from Monaco. */
  protected readonly monacoRevealPending = signal<{
    relativePath: string;
    line: number;
    column: number;
  } | null>(null);
  /** Document outline symbols for the active Monaco tab (sidebar footer panel). */
  protected readonly monacoOutlineState = signal<{
    relativePath: string | null;
    symbols: readonly EditorOutlineSymbol[];
  }>({ relativePath: null, symbols: [] });
  /** LSP diagnostics for the active Monaco tab (terminal dock Problems tab). */
  protected readonly monacoDiagnosticsState = signal<{
    relativePath: string | null;
    diagnostics: readonly LspEditorDiagnostic[];
  }>({ relativePath: null, diagnostics: [] });
  /** Active tab id (`file:<modelKey>`) of the focused slot, or null when it has no tabs. */
  protected readonly activeMainTabId = computed<string | null>(() => this.focusedSlot()?.activeTabId ?? null);
  protected readonly fileTabContextMenuVisible = signal(false);
  protected readonly fileTabContextMenuX = signal(0);
  protected readonly fileTabContextMenuY = signal(0);
  protected readonly fileTabContextMenuTabId = signal<string | null>(null);
  protected readonly fileTabContextMenuSlotId = signal<string | null>(null);
  private readonly fileTabContextMenuTabs = computed<ChatFileTab[]>(
    () => slotById(this.editorGrid(), this.fileTabContextMenuSlotId())?.tabs ?? [],
  );
  /** Titlebar File / Settings dropdown (`null` when closed). */
  protected readonly chromeMenu = signal<'settings' | 'file' | 'file-recent' | null>(null);
  protected readonly chromeMenuX = signal(0);
  protected readonly chromeMenuY = signal(0);
  protected readonly chromeRecentMenuX = signal(0);
  protected readonly chromeRecentMenuY = signal(0);
  protected readonly chromeSettingsTabs = SETTINGS_TABS;
  protected readonly recentWorkspaces = computed(() => sortRecentWorkspaces(this.workspaces()));
  protected readonly hasOpenWorkspace = computed(() => !!this.currentWorkspaceId());
  protected readonly chromeAccelMod = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform)
    ? '⌘'
    : 'Ctrl';
  protected readonly fileTabContextMenuCanCloseLeft = computed(() => {
    const tabId = this.fileTabContextMenuTabId();
    if (!tabId) {
      return false;
    }
    return fileTabIdsToLeft(this.fileTabContextMenuTabs(), tabId).length > 0;
  });
  protected readonly fileTabContextMenuCanCloseRight = computed(() => {
    const tabId = this.fileTabContextMenuTabId();
    if (!tabId) {
      return false;
    }
    return fileTabIdsToRight(this.fileTabContextMenuTabs(), tabId).length > 0;
  });
  protected readonly fileTabContextMenuCanUnloadBrowserTab = computed(() => {
    const tabId = this.fileTabContextMenuTabId();
    if (!tabId || !isBrowserTabModelKey(tabId)) {
      return false;
    }
    const slot = slotById(this.editorGrid(), this.fileTabContextMenuSlotId());
    if (slot?.activeTabId === tabId && !this.chatShownExpanded()) {
      return false;
    }
    const uuid = tabId.slice('browser:'.length);
    const state = this.browserTabs.states().get(uuid);
    return !!state && !state.unloaded && state.control.mode !== 'agent';
  });
  /**
   * The user's expand choice (saved to config). What the main stage shows is
   * `chatShownExpanded`, which also forces the chat in while no editor tab is open.
   */
  protected readonly chatExpanded = model(false);
  /**
   * A workspace is open with no editor tab: the chat fills the main panel and can't be
   * collapsed to the sidebar, so the main stage is never empty.
   */
  protected readonly chatExpandLocked = computed(
    () => this.hasOpenWorkspace() && this.allFileTabs().length === 0,
  );
  /** When true, the active chat stack overlays the main editor stage. */
  protected readonly chatShownExpanded = computed(
    () => this.chatExpanded() || this.chatExpandLocked(),
  );
  /** When true, the chat sidebar collapses to a thin bar holding only the un-collapse button. */
  protected readonly chatCollapsed = model(false);
  /** Skip persisting chat chrome until the first config load has hydrated the signals. */
  private chatLayoutHydrated = false;
  /** Skip open-tab persist/restore until the first config load. */
  private openTabsHydrated = false;
  /** Workspace whose `fileTabs` currently belong to; used to persist before restore. */
  private openTabsOwnedWorkspaceId: string | null = null;
  private applyingRestoredOpenTabs = false;
  private lastPersistedOpenTabsJson = '';

  /** Width of the sidebar when the chat is collapsed (just the un-collapse button + padding). */
  private static readonly CHAT_COLLAPSED_WIDTH_PX = 48;
  protected readonly effectiveSidebarWidth = computed(() =>
    this.chatCollapsed() ? App.CHAT_COLLAPSED_WIDTH_PX : this.sidebarWidth(),
  );

  /** Relative paths of every open tab across the grid (workspace tree highlighting). */
  protected readonly openFileRelativePaths = computed(() =>
    this.allFileTabs()
      .map((t) => t.relativePath)
      .filter((p): p is string => !!p?.trim()),
  );

  /**
   * Per-slot editor bindings, memoised on the layout so `app-workspace-monaco` inputs keep
   * stable references between change-detection passes.
   */
  protected readonly slotViews = computed(() => {
    const views = new Map<string, EditorGridSlotView>();
    for (const column of this.editorGrid().columns) {
      for (const slot of column.slots) {
        views.set(slot.id, editorGridSlotView(slot));
      }
    }
    return views;
  });

  protected slotView(slot: EditorGridSlot): EditorGridSlotView {
    return this.slotViews().get(slot.id) ?? editorGridSlotView(slot);
  }

  /** Every text-file ref open in any slot, de-duplicated by model key (for the store's grid claim). */
  protected readonly gridOpenEditorFiles = computed<OpenEditorFileRef[]>(() => {
    const byKey = new Map<string, OpenEditorFileRef>();
    for (const view of this.slotViews().values()) {
      for (const ref of view.monacoOpenEditorFiles) {
        if (ref.modelKey && !byKey.has(ref.modelKey)) {
          byKey.set(ref.modelKey, ref);
        }
      }
    }
    return [...byKey.values()];
  });

  protected readonly activeModelKey = computed(() => {
    const tabId = this.activeMainTabId();
    if (!tabId?.startsWith('file:')) {
      return null;
    }
    return tabId.slice(5) || null;
  });

  /** The home page: with a workspace open, the stage always holds a file or the chat. */
  protected readonly mainStageShowsEmptyState = computed(() => !this.hasOpenWorkspace());

  protected readonly activeFileRelativePath = computed(() => {
    const key = this.activeModelKey();
    if (!key) {
      return null;
    }
    return relativePathFromModelKey(key);
  });

  /** True when the active Monaco tab has unsaved buffer edits. */
  protected readonly activeFileIsDirty = computed(() => {
    const key = this.activeModelKey();
    return !!key && this.monacoUnsavedPaths().has(key);
  });

  /** True when the active file tab is an image the dedicated viewer should render. */
  protected readonly activeFileIsImage = computed(() => {
    const p = this.activeFileRelativePath();
    return !!p && isViewableImagePath(p);
  });

  /**
   * Bound into the image viewer. Null for text tabs so the still-mounted
   * (CSS-hidden) viewer does not fetch `nemo-asset://` for non-images.
   */
  protected readonly imageViewerRelativePath = computed(() =>
    this.activeFileIsImage() ? this.activeFileRelativePath() : null,
  );

  /** Active file path for Monaco only — image tabs are routed to the image viewer instead. */
  protected readonly monacoActiveModelKey = computed(() =>
    this.activeFileIsImage() ? null : this.activeModelKey(),
  );

  protected readonly monacoActiveFileRelativePath = computed(() =>
    this.activeFileIsImage() ? null : this.activeFileRelativePath(),
  );

  /** Model keys for build-plan tabs that should open in preview-only mode. */
  protected readonly monacoForcePreviewKeys = computed(() => {
    const keys = new Set<string>();
    for (const tab of this.allFileTabs()) {
      if (tab.previewOnly) {
        const key = chatFileTabModelKey(tab);
        if (key) {
          keys.add(key);
        }
      }
    }
    return keys;
  });

  /** Persisted Monaco scroll positions for the active workspace. */
  protected readonly workspaceMonacoScrollByPath = computed(() => {
    const wsId = this.currentWorkspaceId();
    if (!wsId) {
      return {};
    }
    return this.appConfig()?.workspaceMonacoScrollByWorkspaceId?.[wsId] ?? {};
  });

  /** Loaded before/after text per open turn-diff tab, keyed by its `turn-diff:` model key. */
  protected readonly turnDiffContents = signal<ReadonlyMap<string, WorkspaceMonacoReadOnlyDiff>>(new Map());
  /** Monotonic per-slot token to ignore superseded async turn-diff file-step requests. */
  private readonly turnDiffStepTokenBySlot = new Map<string, number>();

  /**
   * Live `editedFiles` arrays for turns that currently have open diff tabs.
   * Uses reference equality per turn so streaming chunks in other turns short-circuit
   * and keep `[readOnlyDiff]` object references completely stable.
   */
  private readonly turnEditedFilesByMessageId = computed<ReadonlyMap<string, readonly TurnEditedFile[]>>(
    () => {
      const raw = this.turnDiffContents();
      if (raw.size === 0) {
        return new Map();
      }
      const activeConvId = this.activeConversationId();
      const msgs = this.messages();
      const byTurn = new Map<string, readonly TurnEditedFile[]>();
      for (const diff of raw.values()) {
        if (!diff.userMessageId || byTurn.has(diff.userMessageId)) {
          continue;
        }
        if (diff.conversationId && activeConvId && diff.conversationId !== activeConvId) {
          continue;
        }
        const edited = findTurnEditedFiles(msgs, diff.userMessageId);
        if (edited.length > 0) {
          byTurn.set(diff.userMessageId, edited);
        }
      }
      return byTurn;
    },
    {
      equal: (a, b) => {
        if (a.size !== b.size) {
          return false;
        }
        for (const [k, v] of a) {
          if (b.get(k) !== v) {
            return false;
          }
        }
        return true;
      },
    },
  );

  /**
   * Enriches loaded turn-diff payloads with live turn file lists and kept/reset statuses from
   * `messages()` (memoized so `[readOnlyDiff]` keeps referential stability across CD cycles).
   */
  protected readonly turnDiffByKey = computed<ReadonlyMap<string, WorkspaceMonacoReadOnlyDiff>>(() => {
    const raw = this.turnDiffContents();
    if (raw.size === 0) {
      return raw;
    }
    const byTurn = this.turnEditedFilesByMessageId();
    const out = new Map<string, WorkspaceMonacoReadOnlyDiff>();
    for (const [key, diff] of raw) {
      if (!diff.userMessageId) {
        out.set(key, diff);
        continue;
      }
      const edited = byTurn.get(diff.userMessageId);
      if (!edited || edited.length === 0) {
        out.set(key, diff);
        continue;
      }
      const turnFiles = edited.map((f) => normalizePathSlashes(f.relativePath));
      const normRel = normalizePathSlashes(diff.relativePath);
      const match = edited.find((f) => normalizePathSlashes(f.relativePath) === normRel);
      out.set(key, {
        ...diff,
        turnFiles: turnFiles.length > 0 ? turnFiles : diff.turnFiles,
        fileStatus: match?.status ?? diff.fileStatus,
      });
    }
    return out;
  });

  /** Read-only diff for a slot whose active tab is a turn-diff tab (null until loaded). */
  protected turnDiffForSlot(view: EditorGridSlotView): WorkspaceMonacoReadOnlyDiff | null {
    const key = view.monacoActiveModelKey;
    if (!key?.startsWith(TURN_DIFF_MODEL_KEY_PREFIX)) {
      return null;
    }
    return this.turnDiffByKey().get(key) ?? null;
  }

  protected readonly activeLlmConnection = computed(() => {
    const config = this.appConfig();
    if (!config) {
      return null;
    }
    return resolveActiveLlmConnection(config);
  });
  /** Flags the title-bar and home-screen Dependencies entries while core runtimes are missing. */
  private readonly coreDependencies = inject(CoreDependenciesStatusService);
  /** Missing core dependencies, or '' when none are missing or the selected source doesn't need them. */
  protected readonly coreDependenciesAlert = computed(() =>
    coreDependenciesNeeded(this.appConfig()) ? this.coreDependencies.missingSummary() : '',
  );
  /** Title-bar Dependencies flag: what's missing, else which core install is out of date. */
  protected readonly coreDependenciesNotice = computed(
    () =>
      this.coreDependenciesAlert() ||
      (coreDependenciesNeeded(this.appConfig()) ? this.coreDependencies.outdatedSummary() : ''),
  );
  /** Running app version, shown at the right of the title bar. */
  protected readonly appVersion = signal('');
  /** Watches GitHub Releases for a newer installable ValkAde build. */
  private readonly appUpdateStatus = inject(AppUpdateStatusService);
  /** Flags the title-bar version button with "!" while an update is available. */
  protected readonly updateAvailable = this.appUpdateStatus.updateAvailable;
  /** Version button tooltip: the available update, else "Open Updates". The version stays its name. */
  protected readonly updateTooltip = this.appUpdateStatus.tooltip;
  private readonly llamaServerNctxByModel = toSignal(inject(ElectronService).llamaServerNctx$, {
    initialValue: {} as Readonly<Record<string, number>>,
  });
  protected readonly contextCapacity = computed(() => {
    const conn = this.activeLlmConnection();
    const liveNctx = conn ? this.llamaServerNctxByModel()[conn.id] : undefined;
    const connection =
      conn && typeof liveNctx === 'number' && liveNctx > 0
        ? { ...conn, contextWindowTokens: liveNctx }
        : conn;
    return buildContextCapacitySnapshot({
      connection,
      messages: this.messages(),
      streamingParts: this.streamingParts(),
      measuredPromptTokens: this.activeMeasuredPromptTokens(),
      measuredBaselineFallbackTokens: this.activeMeasuredBaselineFallbackTokens(),
    });
  });
  /**
   * Compaction keeps the prompt inside the window, so it never locks the composer. With compaction
   * off only a measured reading does: the transcript heuristic can dwarf the real prompt.
   */
  protected readonly contextChatBlocked = computed(() => {
    const cc = this.appConfig()?.contextCompression;
    if (cc?.enabled !== false) {
      return false;
    }
    const c = this.contextCapacity();
    return c.measuredFromApi && c.usedPercentage >= CONTEXT_CHAT_BLOCKED_PERCENT;
  });

  // Layout
  protected readonly workspaceWidth = signal(App.defaultWorkspaceWidthPx());
  protected readonly sidebarWidth = signal(0);
  protected readonly settingsWindowOpen = signal(false);

  private static readonly MIN_WORKSPACE = 140;
  private static readonly MAX_WORKSPACE = 500;
  private static readonly MIN_SIDEBAR = 140;
  private static readonly MAX_SIDEBAR = 800;
  private static readonly LAYOUT_RESIZE_HANDLES_PX = 8;
  private static readonly DEFAULT_WORKSPACE_WIDTH_PERCENT = 0.25;
  private static readonly DEFAULT_SIDEBAR_WIDTH_PERCENT = 1 / 3;

  /** Initial workspace pane width: 25% of the viewport (clamped), for a 1:2:1 default layout. */
  private static defaultWorkspaceWidthPx(): number {
    const px = Math.round(window.innerWidth * App.DEFAULT_WORKSPACE_WIDTH_PERCENT);
    return Math.min(App.MAX_WORKSPACE, Math.max(App.MIN_WORKSPACE, px));
  }

  private static readonly SIDEBAR_WIDTH_SAVE_DEBOUNCE_MS = 2000;

  private resizing: 'workspace' | 'sidebar' | null = null;
  private boundOnResizeMove = this.onResizeMove.bind(this);
  private boundOnResizeEnd = this.onResizeEnd.bind(this);
  private boundOnWindowResize = this.onWindowResize.bind(this);
  private sidebarWidthSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSidebarWidthPercent: number | null = null;
  private workspaceSyncToken = 0;
  private lmStudioContextPollTimer: ReturnType<typeof setTimeout> | null = null;
  private lmStudioContextPollGen = 0;
  private static readonly LM_STUDIO_CONTEXT_POLL_MS = 12_000;

  constructor(
    protected readonly electron: ElectronService,
    private zone: NgZone,
    protected readonly tts: TtsPlaybackService,
    private readonly themedConfirm: ThemedConfirmDialogService,
  ) {
    this.electron.windowMaximized$
      .pipe(takeUntilDestroyed())
      .subscribe((maximized) => this.windowMaximized.set(maximized));

    this.electron.settingsWindowVisibility$
      .pipe(takeUntilDestroyed())
      .subscribe((isOpen) => this.onSettingsWindowVisibilityChanged(isOpen));

    this.electron.editorFindRequested$
      .pipe(takeUntilDestroyed())
      .subscribe(() => this.onEditorFindRequested());

    this.electron.menuFileCommand$
      .pipe(takeUntilDestroyed())
      .subscribe((command) => this.onMenuFileCommand(command));

    this.browserTabs.tabOpened$
      .pipe(takeUntilDestroyed())
      .subscribe((event) => this.onBrowserTabOpened(event));
    this.browserTabs.tabClosed$
      .pipe(takeUntilDestroyed())
      .subscribe((uuid) => this.editorGrid.update((layout) => removeTabEverywhere(layout, `browser:${uuid}`)));
    // Page titles/URLs from main flow into grid tabs, so labels and persisted tabs stay current.
    effect(() => {
      const meta = this.browserTabs.committedMeta();
      untracked(() => {
        const layout = this.editorGrid();
        const next = syncBrowserTabMeta(layout, meta);
        if (next !== layout) this.editorGrid.set(next);
      });
    });

    this.electron.workspaceFilesChanged$
      .pipe(takeUntilDestroyed())
      .subscribe((event) => {
        void this.onWorkspaceFilesChangedForEditorTabs(event);
      });

    effect(() => {
      if (!this.speechEnabled()) void this.tts.invalidateSpeechPipeline();
    });

    effect(() => {
      if (!this.talkEnabled()) {
        this.speechEnabled.set(false);
      }
    });

    effect(() => {
      this.electron.setAlwaysOnTop(this.pinned());
    });

    effect(() => {
      const conn = this.activeLlmConnection();
      if (conn?.provider !== 'lmstudio') {
        untracked(() => this.stopLmStudioContextPoll());
        return;
      }
      untracked(() => this.startLmStudioContextPoll(conn));
    });

    effect(() => {
      const convId = this.activeConversationId();
      const mode = this.composerMode();
      const effectiveAutoApply = composerApplyMode(mode) && this.autoApplyMode();
      // A sub-agent inherits Auto Run from its parent's session; opening it must not change it.
      if (convId && !this.conversationSession.activeParentConversationId()) {
        void this.electron.syncAutoApplyMode(convId, effectiveAutoApply);
      }
    });

    effect(() => {
      if (this.composerMode() === 'ask') {
        this.autoApplyMode.set(false);
      }
    });

    // Store the composer with the open conversation whenever it changes (its draft once typing
    // pauses). The composer signals follow the open conversation, so they always describe it.
    effect(() => {
      const convId = this.activeConversationId();
      const next = {
        draft: this.composerDraft(),
        mode: this.composerMode(),
        autoApply: this.autoApplyMode(),
        admin: this.adminElevationGranted(),
      };
      // A sub-agent's conversation is read-only and has no composer of its own.
      if (!convId || this.conversationSession.activeParentConversationId()) {
        return;
      }
      untracked(() => {
        this.conversationSession.setComposer(convId, { ...this.conversationSession.composerFor(convId), ...next });
      });
    });

    // The app runs on the open conversation's model: opening one switches to it, and switching the
    // model while it is open (status bar, the Claude picker, Settings) is kept with it.
    effect(() => {
      const convId = this.activeConversationId();
      const config = this.appConfig();
      // A sub-agent's conversation is read-only and follows its role, not a model of its own.
      if (!convId || !config || this.conversationSession.activeParentConversationId()) {
        return;
      }
      untracked(() => this.followConversationModel(convId, config));
    });

    // Tell Python when a conversation's Admin chip changes. A grant restored with a conversation is
    // not sent when it opens (that would start the elevated helper, and its UAC prompt, at once): the
    // next turn carries it, and the helper starts on the first elevated command.
    effect(() => {
      const convId = this.activeConversationId();
      const granted = this.adminElevationGranted();
      // Sub-agents never run elevated; their session is not the composer's to change.
      if (!convId || untracked(() => this.conversationSession.activeParentConversationId())) {
        return;
      }
      const synced = this.adminElevationSynced.get(convId);
      this.adminElevationSynced.set(convId, granted);
      if (synced === granted || (synced === undefined && granted)) {
        return;
      }
      void this.electron.syncAdminElevation(convId, granted);
    });

    effect(() => {
      // Main keeps the app window's composer (not a bridge tab's) for tabs that join that window.
      this.electron.noteMainWindowComposer({
        mode: this.composerMode(),
        autoApply: this.autoApplyMode(),
        admin: this.adminElevationGranted(),
        conversationId: this.activeConversationId(),
      });
    });

    effect(() => {
      this.activeModelKey();
      untracked(() => {
        this.editorSelectionChip.set(null);
      });
    });

    effect(() => {
      const wsId = this.currentWorkspaceId();
      untracked(() => {
        this.onWorkspaceIdChangedForOpenTabs(wsId);
      });
    });

    effect(() => {
      const layout = this.editorGrid();
      const focusedSlotId = this.focusedSlotId();
      untracked(() => {
        if (!this.openTabsHydrated || this.applyingRestoredOpenTabs) {
          return;
        }
        void this.persistOpenTabsNow(this.openTabsOwnedWorkspaceId, layout, focusedSlotId);
      });
    });

    // Keep the focused slot id valid when splits collapse.
    effect(() => {
      const layout = this.editorGrid();
      const focused = this.focusedSlotId();
      untracked(() => {
        const resolved = resolveFocusedSlotId(layout, focused);
        if (resolved !== focused) {
          this.focusedSlotId.set(resolved);
        }
      });
    });

    effect(() => {
      const unsaved = this.monacoStore.unsavedKeys();
      untracked(() => {
        this.electron.reportWorkspaceMonacoUnsavedPaths(
          [...unsaved].map((k) => relativePathFromModelKey(k) ?? k),
        );
      });
    });

    // Grid-wide model claim: keeps buffers (and their unsaved edits) alive while a tab moves
    // between slots or into a new split, independent of per-slot editor instance lifetimes.
    effect(() => {
      const refs = this.gridOpenEditorFiles();
      untracked(() => this.monacoStore.syncGridOpenFiles(refs));
    });

    this.monacoStore.saveAsCompleted$
      .pipe(takeUntilDestroyed())
      .subscribe((payload) => this.onMonacoSaveAsCompleted(payload));

    effect(() => {
      // Track both workspace and conversation changes to sync workspace context
      // The effect will re-run when either changes, after loadConversationsForWorkspace
      // has had a chance to update activeConversationId
      const ws = this.currentWorkspace();
      const convId = this.activeConversationId();
      if (ws && convId) {
        // Defer to next tick so activeConversationId can update first
        setTimeout(() => {
          if (this.currentWorkspace() && this.activeConversationId()) {
            this.syncWorkspaceContext(ws.path);
          }
        }, 0);
      }
    });

    effect(() => {
      this.chatCollapsed();
      this.chatExpanded();
      untracked(() => {
        void this.persistChatWindowStateNow();
      });
    });

    this.conversationSession.bindHooks({
      getCurrentWorkspaceId: () => this.currentWorkspaceId(),
      getSpeechSettings: () => ({
        enabled: this.speechEnabled(),
        voice: this.selectedVoice(),
        speed: this.ttsSpeechSpeed(),
      }),
      onPlannerComplete: (conversationId) => this.setBuildPlanTabInactive(conversationId),
      onTurnSettled: (conversationId, outcome) => this.sendQueuedMessage(conversationId, outcome),
      onEditQueuedMessage: (queued) => {
        this.composerDraft.set([queued.text, this.composerDraft()].filter((t) => t.trim()).join('\n\n'));
        this.chatContextFiles.update((files) => {
          const merged = new Map(files.map((file) => [chatContextFileKey(file), file]));
          for (const file of queued.attachments) merged.set(chatContextFileKey(file), file);
          return [...merged.values()];
        });
      },
      onConversationLoaded: (conversationId, contextTokens) => {
        // A reopened conversation whose checkpoint Python kept: resume its last measured reading
        // (this window has none yet) rather than the transcript estimate.
        if (contextTokens && !(conversationId in this.measuredPromptTokensByConversation())) {
          this.setMeasuredPromptTokensForConversation(conversationId, contextTokens);
        }
      },
    });

    // Turning talk off also turns the spoken replies off.
    this.electron.voiceClaimedElsewhere$.pipe(takeUntilDestroyed()).subscribe(() => this.talkEnabled.set(false));

    this.electron.hitlAnsweredElsewhere$.pipe(takeUntilDestroyed()).subscribe((answer) => this.settleAnsweredCard(answer));

    // Sub-agents outlive the turn that started them: when their reports land with no turn running,
    // start one so the main agent takes them in (a live turn picks them up itself).
    this.electron.subagentResultsReady$.pipe(takeUntilDestroyed()).subscribe((ready) => {
      void this.startSubagentResultsTurn(ready).catch((err) =>
        console.error('[App] sub-agent results turn failed:', err),
      );
    });

    this.electron.llmTokenUsage$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, inputTokens }) => {
      if (inputTokens <= 0) {
        return;
      }
      // token_usage is an absolute measurement of the last prompt sent to the model.
      this.setMeasuredPromptTokensForConversation(conversationId, inputTokens);
    });

    if (isBrowserBridgeTab()) {
      this.electron.mainWindowView$.pipe(takeUntilDestroyed()).subscribe((view) => {
        this.mainWindowView.set(view);
        if (this.followingMainWindow) {
          this.queueFollowMainWindow(view);
        }
      });
      void this.electron.getMainWindowView().then((view) => this.mainWindowView.set(view));
    }

    this.electron.contextCompressed$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, tokensAfter }) => {
      // tokensAfter is an absolute estimate of the full prompt the compaction left. It needs no
      // earlier reading: a provider that reports no usage has none.
      if (tokensAfter > 0) {
        this.setMeasuredPromptTokensForConversation(conversationId, tokensAfter);
      }
    });

    this.electron.llmStatus$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, status }) => {
      // The turn failed (a failed tool call has source `tool`) and its thread was deleted, so the
      // reading describes a prompt that is gone. With compaction off it could lock the composer, and
      // no later reading would ever lower it. `done$` cannot tell: Python ends every turn with
      // [DONE], which main reports as `completed`.
      if (status.state === 'error' && status.source === 'agent') {
        this.removeContextMetricsForConversation(conversationId);
      }
    });

    this.electron.config$.pipe(takeUntilDestroyed()).subscribe((config) => {
      const previousWorkspaceId = this.currentWorkspaceId();
      this.applyIncomingAppConfig(config);
      const cfs = config.chatFontSizeRem;
      const nextFs =
        typeof cfs === 'number' && !Number.isNaN(cfs) ? Math.min(1.6, Math.max(0.6, +cfs.toFixed(1))) : 0.9;
      this.fontSize.set(nextFs);
      const at = config.audioTranscription;
      const ttsProvider = at?.ttsProvider ?? DEFAULT_TTS_PROVIDER;
      this.tts.setTtsChunkProfile(ttsProvider);
      this.tts.setTtsDefaultInstructions(at?.ttsDefaultInstructions?.trim() || '');
      const defaultVoice =
        ttsProvider === 'openai-compatible' ? DEFAULT_OPENAI_TTS_VOICE : DEFAULT_KOKORO_TTS_VOICE;
      this.selectedVoice.set(at?.ttsVoice?.trim() || defaultVoice);
      const sp = at?.ttsSpeechSpeed;
      this.ttsSpeechSpeed.set(
        typeof sp === 'number' && !Number.isNaN(sp)
          ? Math.min(TTS_SPEECH_SPEED_MAX, Math.max(TTS_SPEECH_SPEED_MIN, sp))
          : TTS_SPEECH_SPEED_DEFAULT,
      );
      applyAppFontOverrides(config);
      this.workspaces.set(config.workspaces);
      this.applyWorkspaceIdFromConfig(config, false);
      if (this.currentWorkspaceId() !== previousWorkspaceId) {
        void this.loadConversationsForWorkspace();
      }
      if (this.pendingSidebarWidthPercent == null && this.resizing !== 'sidebar') {
        this.syncSidebarWidthFromEffectivePercent();
      }
      this.hydrateChatWindowStateFromConfig(config);
    });

    // A message queued behind a turn that ended while its conversation was off screen goes out on return.
    effect(() => {
      const id = this.activeConversationId();
      if (!id || !this.conversationSession.queuedMessages().has(id) || this.pendingIds().has(id)) {
        return;
      }
      untracked(() => this.sendQueuedMessage(id, 'completed'));
    });

    this.electron.buildPlanOpen$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, payload }) => {
      const planId = payload.planId?.trim();
      const relativePath = payload.relativePath?.trim();
      if (!planId || !relativePath) {
        return;
      }
      const norm = normalizePathSlashes(relativePath);
      this.activeBuildPlanByConversation.set(conversationId, { planId, relativePath: norm, active: true });
      if (conversationId === this.activeConversationId()) {
        this.openOrFocusBuildPlanTab(norm, planId, true);
      }
    });

    // Claude Code plans open as read-only previews when the plan arrives, and again from "Open full plan".
    this.electron.planConfirm$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, payload }) => {
      const planFilePath = payload.planFilePath?.trim();
      if (planFilePath && conversationId === this.activeConversationId()) {
        void this.openClaudePlanTab(planFilePath);
      }
    });
    this.electron.claudePlanFileOpen$.pipe(takeUntilDestroyed()).subscribe((planFilePath) => {
      void this.openClaudePlanTab(planFilePath);
    });

    this.electron.buildPlanChunk$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, payload }) => {
      if (conversationId !== this.activeConversationId()) {
        return;
      }
      const relativePath = payload.relativePath?.trim();
      if (!relativePath) {
        return;
      }
      const norm = normalizePathSlashes(relativePath);
      const modelKey = editorModelKeyForRelativePath(norm);
      this.buildPlanLiveContent.set({ relativePath: norm, content: payload.content });
      this.buildPlanStreamingKeys.update((prev) => {
        const next = new Set(prev);
        next.add(modelKey);
        return next;
      });
    });

    this.electron.buildPlanStreamEnd$.pipe(takeUntilDestroyed()).subscribe(({ conversationId, payload }) => {
      if (conversationId !== this.activeConversationId()) {
        return;
      }
      const relativePath = payload.relativePath?.trim();
      if (!relativePath) {
        return;
      }
      const norm = normalizePathSlashes(relativePath);
      const modelKey = editorModelKeyForRelativePath(norm);
      this.buildPlanStreamingKeys.update((prev) => {
        const next = new Set(prev);
        next.delete(modelKey);
        return next;
      });
      const live = this.buildPlanLiveContent();
      if (live && normalizePathSlashes(live.relativePath) === norm) {
        this.buildPlanLiveContent.set(null);
      }
    });

    this.electron.openWorkspace$.pipe(takeUntilDestroyed()).subscribe((workspacePath) => {
      void this.handleOpenWorkspace(workspacePath);
    });

    this.electron.openConversation$.pipe(takeUntilDestroyed()).subscribe((conversationId) => {
      void this.handleOpenConversation(conversationId);
    });

    this.electron.appCloseConfirmRequest$.pipe(takeUntilDestroyed()).subscribe(({ runningAgents }) => {
      void this.confirmAppClose(runningAgents);
    });
  }

  private onSettingsWindowVisibilityChanged(isOpen: boolean): void {
    this.settingsWindowOpen.set(isOpen);
    if (isOpen) {
      this.chromeMenu.set(null);
      this.closeFileTabContextMenu();
      const active = document.activeElement;
      if (active instanceof HTMLElement) {
        active.blur();
      }
    }
  }

  protected onSettingsBackdropInteract(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    if (event.type === 'mousedown') {
      this.electron.openSettingsWindow();
    }
  }

  async ngOnInit(): Promise<void> {
    // Load config which includes workspaces
    const config = await this.electron.loadConfig();
    this.appConfig.set(config);
    this.workspaces.set(config.workspaces);
    this.openTabsHydrated = true;
    this.applyWorkspaceIdFromConfig(config, true);
    this.restoreOpenTabsForWorkspace(this.currentWorkspaceId());

    applyAppFontOverrides(config);
    this.hydrateChatWindowStateFromConfig(config);

    if (this.electron.isElectron) {
      this.windowMaximized.set(await this.electron.windowIsMaximized());
      void this.electron.appVersion().then((v) => this.appVersion.set(v));
      this.appUpdateStatus.start();
    }

    this.syncSidebarWidthFromEffectivePercent();
    window.addEventListener('resize', this.boundOnWindowResize);

    // The invitation must not race an async workspace/conversation restore.
    await this.loadConversationsForWorkspace();
    if (!this.shellDestroyed) this.tutorial.markHomeRestored();
  }

  ngOnDestroy(): void {
    this.tutorial.markHomeUnrestored();
    this.shellDestroyed = true;
    this.clearChromeRecentCloseTimer();
    this.stopLmStudioContextPoll();
    void this.tts.invalidateSpeechPipeline();
    window.removeEventListener('resize', this.boundOnWindowResize);
    this.flushSidebarWidthPersist();
    void this.persistOpenTabsNow(this.openTabsOwnedWorkspaceId, this.editorGrid(), this.focusedSlotId());
    this.onResizeEnd();
  }

  private startLmStudioContextPoll(conn: LlmConnectionConfig): void {
    this.stopLmStudioContextPoll();
    const gen = ++this.lmStudioContextPollGen;
    const run = async (): Promise<void> => {
      await this.refreshLmStudioLiveContext(conn);
      if (this.shellDestroyed || gen !== this.lmStudioContextPollGen) {
        return;
      }
      this.lmStudioContextPollTimer = window.setTimeout(() => {
        void run();
      }, App.LM_STUDIO_CONTEXT_POLL_MS);
    };
    void run();
  }

  private stopLmStudioContextPoll(): void {
    this.lmStudioContextPollGen += 1;
    if (this.lmStudioContextPollTimer != null) {
      window.clearTimeout(this.lmStudioContextPollTimer);
      this.lmStudioContextPollTimer = null;
    }
  }

  private async refreshLmStudioLiveContext(conn: LlmConnectionConfig): Promise<void> {
    const gen = this.lmStudioContextPollGen;
    const res = await this.electron.lmStudioListModels({
      baseUrl: conn.baseUrl,
      apiKey: unwrapSecret(conn.apiKey),
    });
    if (this.shellDestroyed || gen !== this.lmStudioContextPollGen || !res.ok) {
      return;
    }
    const card = res.models.find((c) => c.id === conn.model);
    const n = card ? effectiveLmStudioContextTokens(card) : 0;
    this.electron.applyLiveContextWindow(conn.id, n > 0 ? n : undefined);
  }

  private normalizeSidebarWidthPercent(value: number | undefined): number {
    if (typeof value !== 'number' || Number.isNaN(value)) {
      return App.DEFAULT_SIDEBAR_WIDTH_PERCENT;
    }
    const clamped = Math.min(0.95, Math.max(0.05, value));
    return Math.round(clamped * 10_000) / 10_000;
  }

  private effectiveSidebarWidthPercent(): number {
    return (
      this.pendingSidebarWidthPercent ??
      this.appConfig()?.chatSidebarWidthPercent ??
      App.DEFAULT_SIDEBAR_WIDTH_PERCENT
    );
  }

  /** Width of the chat-area + sidebar region (between the two column resize handles). */
  private chatSidebarLayoutWidth(): number {
    return Math.max(
      App.MIN_SIDEBAR,
      window.innerWidth - this.workspaceWidth() - App.LAYOUT_RESIZE_HANDLES_PX,
    );
  }

  private sidebarPixelsForPercent(percent: number): number {
    const layout = this.chatSidebarLayoutWidth();
    const px = Math.round(this.normalizeSidebarWidthPercent(percent) * layout);
    return Math.min(App.MAX_SIDEBAR, Math.max(App.MIN_SIDEBAR, px));
  }

  private percentFromSidebarPixels(widthPx: number): number {
    const layout = this.chatSidebarLayoutWidth();
    if (layout <= 0) {
      return App.DEFAULT_SIDEBAR_WIDTH_PERCENT;
    }
    const clampedPx = Math.min(App.MAX_SIDEBAR, Math.max(App.MIN_SIDEBAR, widthPx));
    return clampedPx / layout;
  }

  private syncSidebarWidthFromEffectivePercent(): void {
    this.sidebarWidth.set(this.sidebarPixelsForPercent(this.effectiveSidebarWidthPercent()));
  }

  private onWindowResize(): void {
    this.syncSidebarWidthFromEffectivePercent();
  }

  private scheduleSidebarWidthPersist(percent: number): void {
    this.pendingSidebarWidthPercent = this.normalizeSidebarWidthPercent(percent);
    if (this.sidebarWidthSaveTimer != null) {
      window.clearTimeout(this.sidebarWidthSaveTimer);
    }
    this.sidebarWidthSaveTimer = window.setTimeout(() => {
      this.sidebarWidthSaveTimer = null;
      void this.flushSidebarWidthPersist();
    }, App.SIDEBAR_WIDTH_SAVE_DEBOUNCE_MS);
  }

  private flushSidebarWidthPersist(): void {
    if (this.sidebarWidthSaveTimer != null) {
      window.clearTimeout(this.sidebarWidthSaveTimer);
      this.sidebarWidthSaveTimer = null;
    }
    const pending = this.pendingSidebarWidthPercent;
    if (pending == null) {
      return;
    }
    this.pendingSidebarWidthPercent = null;
    void this.persistSidebarWidthPercentNow(pending);
  }

  private async persistSidebarWidthPercentNow(percent: number): Promise<void> {
    const config = this.appConfig();
    if (!config) {
      return;
    }
    const normalized = this.normalizeSidebarWidthPercent(percent);
    if (config.chatSidebarWidthPercent === normalized) {
      return;
    }
    try {
      await this.electron.saveConfig({
        ...config,
        chatSidebarWidthPercent: normalized,
      });
    } catch (err) {
      console.error('[App] persist chatSidebarWidthPercent failed', err);
    }
  }

  private hydrateChatWindowStateFromConfig(config: AppConfig): void {
    if (this.chatLayoutHydrated) {
      return;
    }
    const { collapsed, expanded } = resolveChatWindowState(config);
    this.chatCollapsed.set(collapsed);
    this.chatExpanded.set(expanded);
    this.chatLayoutHydrated = true;
  }

  /** Replace the grid with a single empty slot. */
  private resetEditorGrid(): void {
    const layout = singleSlotLayout();
    this.browserTabs.releaseTabsNotIn(new Set());
    this.editorGrid.set(layout);
    this.focusedSlotId.set(firstSlotId(layout));
    this.turnDiffContents.set(new Map());
    this.turnDiffStepTokenBySlot.clear();
  }

  private onWorkspaceIdChangedForOpenTabs(workspaceId: string | null): void {
    if (!this.openTabsHydrated) {
      this.resetEditorGrid();
      this.clearChatContextFiles();
      return;
    }
    const prev = this.openTabsOwnedWorkspaceId;
    if (prev === workspaceId) {
      return;
    }
    if (prev) {
      void this.persistOpenTabsNow(prev, this.editorGrid(), this.focusedSlotId());
    }
    this.restoreOpenTabsForWorkspace(workspaceId);
    this.clearChatContextFiles();
  }

  private applyIncomingAppConfig(config: AppConfig): void {
    this.appConfig.set(
      retainRendererWorkspaceOpenTabs(config, this.appConfig()?.workspaceOpenTabsByWorkspaceId),
    );
  }

  private applyWorkspaceIdFromConfig(config: AppConfig, isStartup: boolean): void {
    this.defaultHomePageOnStart.set(config.defaultHomePageOnStart === true);
    if (isStartup) {
      const startupId = resolveStartupWorkspaceId(config);
      this.holdStartupHomePage = startupId === null && !!config.currentWorkspaceId;
      this.currentWorkspaceId.set(startupId);
      return;
    }
    if (this.holdStartupHomePage && config.currentWorkspaceId) {
      return;
    }
    this.currentWorkspaceId.set(config.currentWorkspaceId);
  }

  private acknowledgeSessionWorkspace(): void {
    this.holdStartupHomePage = false;
  }

  protected async onDefaultHomePageChange(checked: boolean): Promise<void> {
    this.defaultHomePageOnStart.set(checked);
    const config = this.appConfig();
    if (!config || config.defaultHomePageOnStart === checked) {
      return;
    }
    try {
      const saved = await this.electron.saveConfig({
        ...config,
        defaultHomePageOnStart: checked,
      });
      this.applyIncomingAppConfig(saved);
    } catch (err) {
      console.error('[App] persist defaultHomePageOnStart failed', err);
    }
  }

  /** Persist the "Don't ask again" choice from the move confirmation dialog. */
  protected async onMoveConfirmDisabled(): Promise<void> {
    if (this.appConfig()?.confirmMove === false) {
      return;
    }
    try {
      // Targeted main-process mutation: sending the whole renderer config here would revert
      // anything another window saved after this snapshot was taken.
      const saved = await this.electron.setConfirmMove(false);
      if (saved) {
        this.applyIncomingAppConfig(saved);
      }
    } catch (err) {
      console.error('[App] persist confirmMove failed', err);
    }
  }

  private restoreOpenTabsForWorkspace(workspaceId: string | null): void {
    this.applyingRestoredOpenTabs = true;
    try {
      this.openTabsOwnedWorkspaceId = workspaceId;
      const key = workspaceId?.trim() || '';
      if (!key) {
        this.resetEditorGrid();
        this.lastPersistedOpenTabsJson = '';
        return;
      }
      const restored = editorGridLayoutFromPersistedState(
        this.appConfig()?.workspaceOpenTabsByWorkspaceId?.[key],
      );
      // Pages of the previous workspace close; restored tabs register lazily (no host window until shown or inspected).
      this.browserTabs.releaseTabsNotIn(browserTabIdsIn(restored.layout));
      for (const b of browserTabsIn(restored.layout)) {
        void this.browserTabs.ensureTab({
          tabId: b.id,
          url: b.url,
          ...(b.title ? { title: b.title } : {}),
          ...(b.ephemeral ? { ephemeral: true } : {}),
        });
      }
      this.editorGrid.set(restored.layout);
      this.focusedSlotId.set(restored.focusedSlotId);
      this.turnDiffContents.set(new Map());
      this.turnDiffStepTokenBySlot.clear();
      this.lastPersistedOpenTabsJson = JSON.stringify(
        serializeEditorGridOpenTabs(restored.layout, restored.focusedSlotId),
      );
    } finally {
      this.applyingRestoredOpenTabs = false;
    }
  }

  private mergeOpenTabsIntoAppConfig(workspaceId: string, state: WorkspaceOpenTabsState): void {
    const config = this.appConfig();
    if (!config) {
      return;
    }
    const byWs = { ...(config.workspaceOpenTabsByWorkspaceId ?? {}) };
    if (state.tabs.length === 0) {
      delete byWs[workspaceId];
    } else {
      byWs[workspaceId] = state;
    }
    this.appConfig.set({ ...config, workspaceOpenTabsByWorkspaceId: byWs });
  }

  private async persistOpenTabsNow(
    workspaceId: string | null,
    layout: EditorGridLayout,
    focusedSlotId: string | null,
  ): Promise<void> {
    const key = workspaceId?.trim() || '';
    if (!key) {
      return;
    }
    const state = serializeEditorGridOpenTabs(layout, focusedSlotId);
    const json = JSON.stringify(state);
    if (workspaceId === this.openTabsOwnedWorkspaceId && json === this.lastPersistedOpenTabsJson) {
      return;
    }
    this.mergeOpenTabsIntoAppConfig(key, state);
    try {
      await this.electron.patchWorkspaceOpenTabs(key, state);
      if (workspaceId === this.openTabsOwnedWorkspaceId) {
        this.lastPersistedOpenTabsJson = json;
      }
    } catch (err) {
      console.error('[App] persist workspace open tabs failed', err);
    }
  }

  private async persistChatWindowStateNow(): Promise<void> {
    const config = this.appConfig();
    if (!config || !this.chatLayoutHydrated) {
      return;
    }
    const collapsed = this.chatCollapsed();
    // The user's choice only: the forced expand with no tab open is never saved.
    const expanded = this.chatExpanded();
    const current = resolveChatWindowState(config);
    if (current.collapsed === collapsed && current.expanded === expanded) {
      return;
    }
    try {
      const saved = await this.electron.saveConfig({
        ...config,
        chatSidebarCollapsed: collapsed,
        chatExpandedToMainPanel: expanded,
      });
      this.applyIncomingAppConfig(saved);
    } catch (err) {
      console.error('[App] persist chat window state failed', err);
    }
  }

  /**
   * Keep the app on the open conversation's model. When a conversation opens, switch to the model
   * stored with it (one deleted since is not switched to); after that, whatever model the app is on
   * while the conversation is open becomes its model. A conversation stored before models were kept
   * per conversation takes the model the app is on. Nothing is recorded while a switch is landing,
   * so a switch made for one conversation is never kept as another's model.
   */
  private followConversationModel(convId: string, config: AppConfig): void {
    const current = activeConversationModel(config);
    if (convId !== this.modelConversationId) {
      this.modelConversationId = convId;
      this.modelSwitch = null;
      const stored = this.conversationSession.composerFor(convId);
      const wanted: ConversationModel = { modelId: stored.modelId, claudeModel: stored.claudeModel };
      if (wanted.modelId && findLlmModelLocation(config.llmProviders, wanted.modelId) && !sameConversationModel(wanted, current)) {
        this.modelSwitch = { conversationId: convId, ...wanted };
        void this.switchToConversationModel(convId, wanted, current);
        return;
      }
    }
    const pending = this.modelSwitch;
    if (pending?.conversationId === convId) {
      if (!sameConversationModel(pending, current)) {
        return;
      }
      this.modelSwitch = null;
    }
    if (this.modelSwitchesInFlight > 0) {
      return;
    }
    const stored = this.conversationSession.composerFor(convId);
    if (!current.modelId || sameConversationModel(stored, current)) {
      return;
    }
    this.conversationSession.patchComposer(convId, { modelId: current.modelId, claudeModel: current.claudeModel });
  }

  /** Make `wanted` the app's model for conversation `convId`; when that fails, the model the app is on becomes its own. */
  private async switchToConversationModel(convId: string, wanted: ConversationModel, current: ConversationModel): Promise<void> {
    let ok = true;
    this.modelSwitchesInFlight += 1;
    try {
      if (wanted.modelId && wanted.modelId !== current.modelId) {
        const saved = await this.electron.setActiveLlmModel(wanted.modelId);
        ok = saved?.activeLlmModelId === wanted.modelId;
        if (saved) {
          // Use it now: the broadcast of the same config can arrive after this resolves.
          this.applyIncomingAppConfig(saved);
        }
      }
      if (ok && wanted.claudeModel) {
        const after = this.appConfig();
        const onClaude = after ? activeConversationModel({ ...after, activeLlmModelId: wanted.modelId ?? '' }) : {};
        if (onClaude.claudeModel !== wanted.claudeModel) {
          const targetProvider = after?.llmProviders.find((p) => p.models.some((m) => m.id === wanted.modelId));
          ok =
            targetProvider?.provider === 'claude-cli'
              ? (await this.electron.claudeCliSetModel({ modelId: wanted.claudeModel })).ok
              : (await this.electron.anthropicSetModel({ modelId: wanted.claudeModel })).ok;
        }
      }
    } catch (err) {
      console.error("[App] switching to the conversation's model failed:", err);
      ok = false;
    } finally {
      this.modelSwitchesInFlight -= 1;
    }
    if (!ok && this.modelSwitch?.conversationId === convId) {
      this.modelSwitch = null;
    }
    // Record what the open conversation is on now that no switch holds it back.
    const config = this.appConfig();
    const openId = this.activeConversationId();
    if (config && openId && !this.conversationSession.activeParentConversationId()) {
      // Another conversation was opened while this switch landed: it was matched against the model
      // the app was on before, so match it again, now, to its own model instead of recording this one.
      if (openId !== convId && this.modelSwitch?.conversationId !== openId) {
        this.modelConversationId = null;
      }
      this.followConversationModel(openId, config);
    }
  }

  /**
   * The composer's Thinking or Reasoning changed: it belongs to the open conversation, and its turns
   * send it (the source's own setting in Settings stays the default for conversations that set none).
   */
  onReasoningEffortChange(change: LlmReasoningSettingChange): void {
    const convId = this.activeConversationId();
    if (!convId || this.conversationSession.isSubagentConversation(convId)) {
      return;
    }
    const stored = this.conversationSession.composerFor(convId);
    if (stored[change.field] === change.value) {
      return;
    }
    // A level fitted to the model on screen is kept only once that model is the conversation's own:
    // while its switch lands, the composer shows the previous model's levels.
    if (change.field === 'reasoningEffort' && change.fitted) {
      const config = this.appConfig();
      const onOwnModel =
        !!config &&
        this.modelSwitch === null &&
        this.modelSwitchesInFlight === 0 &&
        (!stored.modelId || sameConversationModel(stored, activeConversationModel(config)));
      if (!onOwnModel) {
        return;
      }
    }
    this.conversationSession.patchComposer(convId, { [change.field]: change.value });
  }

  private async loadConversationsForWorkspace(): Promise<void> {
    await this.conversationSession.loadConversationsForWorkspace(this.currentWorkspaceId());
  }

  /**
   * Hand the main agent of `parentConversationId` the reports of sub-agents that finished while
   * none of its turns was running. The conversation need not be open; the turn uses the
   * composer's current mode (agent mode when it is set to plan, since plan mode spawns none).
   */
  private async startSubagentResultsTurn(ready: SubagentResultsReadyEvent): Promise<void> {
    const convId = ready.parentConversationId;
    const turn = await this.conversationSession.beginSubagentResultsTurn(convId, ready.names);
    if (!turn) {
      return;
    }
    const composer = this.conversationSession.composerFor(convId);
    const mode = composer.mode === 'plan' ? 'agent' : composer.mode;
    this.electron.sendMessage(
      convId,
      // Python builds the model input from the waiting reports; this is the transcript marker.
      turn.text,
      composerApplyMode(mode),
      composerApplyMode(mode) && composer.autoApply,
      undefined,
      turn.workspaceId,
      composerModeForBackend(mode),
      false,
      this.appConfig()?.audioTranscription?.ttsProvider === 'openai-compatible'
        ? 'openai-compatible'
        : DEFAULT_TTS_PROVIDER,
      turn.userMessageId,
      composer.admin,
      this.conversationSession.takeWorkspaceNotes(convId),
      true,
      turnSettingsOf(composer),
    );
  }

  /** Composer Send / Enter: while the agent is answering, the message interrupts that turn. */
  onComposerMessageSent(text: string): Promise<void> {
    return this.onMessageSent(text, { interrupt: true });
  }

  /**
   * Send a user turn. With `interrupt`, a turn still streaming in this conversation is ended
   * first (its partial reply is kept as interrupted); otherwise a pending turn blocks the send
   * (voice capture, HITL `send-response`).
   */
  async onMessageSent(
    text: string,
    opts?: { interrupt?: boolean; attachments?: readonly ChatContextFile[] },
  ): Promise<void> {
    const convId = this.activeConversationId();
    if (!convId) return;
    if (this.conversationSession.isSubagentConversation(convId)) {
      // Sub-agent conversations are read-only: only the main agent prompts them.
      return;
    }
    const normalized = text.trim();
    const attachments = opts?.attachments ?? this.composerContextFiles();
    if (!normalized && attachments.length === 0) return;
    if (this.conversationSession.drainingConversationIds().has(convId)) return;
    const interrupting = this.pendingIds().has(convId);
    if (interrupting && !opts?.interrupt) return;
    if (this.contextChatBlocked()) {
      return;
    }
    if (interrupting && this.conversationSession.backgroundWaitingIds().has(convId)) {
      // Keep Claude Code alive to receive task notifications. Send the message when the turn ends.
      this.conversationSession.queueMessage(convId, normalized, attachments);
      if (!opts?.attachments) {
        this.clearChatContextFiles();
      }
      return;
    }
    // Read while `convId` is still the active conversation: the user may switch during the awaits
    // below (the interrupt drain can take seconds), and admin elevation is per conversation.
    const workspaceId = this.conversationSession.getActiveConversation()?.workspaceId ?? this.currentWorkspaceId();
    const mode = this.composerMode();
    const speechEnabled = this.speechEnabled();
    const adminElevationGranted = this.adminElevationGranted();
    const turnSettings = turnSettingsOf(this.conversationSession.composerFor(convId));
    if (interrupting) {
      this.conversationSession.interruptLiveTurn(convId);
    }
    this.conversationSession.prepareForSend(convId);
    try {
      if (speechEnabled) {
        await this.tts.beginAssistantSpeechTurn();
      }
      const structuredContent = await this.buildStructuredContent(normalized, attachments);
      if (!opts?.attachments) {
        this.clearChatContextFiles();
      }
      const userMessageId = this.conversationSession.pushMessage(
        'user',
        normalized,
        undefined,
        undefined,
        undefined,
        undefined,
        structuredContent,
      );
      this.conversationSession.beginLiveTurn(convId, userMessageId);
      if (interrupting) {
        // Python must have stopped the old turn (and its done must be in) before the new one starts.
        await this.conversationSession.drainInterruptedTurn(convId);
        if (!this.pendingIds().has(convId)) {
          // Deleted or restored during the drain: the turn was discarded, send nothing.
          return;
        }
      }
      const workspaceNotes = this.conversationSession.takeWorkspaceNotes(convId);
      this.electron.sendMessage(
        convId,
        normalized,
        composerApplyMode(mode),
        composerApplyMode(mode) && this.autoApplyMode(),
        structuredContentForBackendRequest(structuredContent),
        workspaceId,
        composerModeForBackend(mode),
        speechEnabled,
        this.appConfig()?.audioTranscription?.ttsProvider === 'openai-compatible'
          ? 'openai-compatible'
          : DEFAULT_TTS_PROVIDER,
        userMessageId,
        adminElevationGranted,
        workspaceNotes,
        false,
        turnSettings,
      );
      this.conversationSession.markMessagesDirtyAndAutoSave();
    } catch (err) {
      console.error('[App] onMessageSent failed:', err);
      if (interrupting) {
        // Still stop the interrupted turn and end its drain, or the conversation stays blocked.
        await this.conversationSession.drainInterruptedTurn(convId);
      }
      this.conversationSession.resetStreamUiOnSendFailure(convId);
    }
  }

  /**
   * The turn a message was queued behind ended: send it, or put it back in the composer when the
   * user stopped that turn. A conversation that is not on screen keeps it until it is reopened.
   */
  private sendQueuedMessage(conversationId: string, outcome: string): void {
    if (conversationId !== this.activeConversationId()) {
      return;
    }
    if (outcome === 'aborted') {
      this.conversationSession.editQueuedMessage(conversationId);
      return;
    }
    const queued = this.conversationSession.takeQueuedMessage(conversationId);
    if (queued) void this.onMessageSent(queued.text, { attachments: queued.attachments });
  }

  /**
   * Build OpenAI-style multimodal blocks for the staged attachments.
   * Images are embedded inline as base64 `image_url`; other files are referenced by workspace path
   * so the model can read them with `read_workspace_file`.
   */
  private async buildStructuredContent(
    text: string,
    attachments: readonly ChatContextFile[],
  ): Promise<ChatStructuredContentPart[] | undefined> {
    if (attachments.length === 0) {
      return undefined;
    }
    const root = this.currentWorkspacePath().trim();
    const blocks: ChatStructuredContentPart[] = [];
    if (text) {
      blocks.push({ type: 'text', text });
    }
    for (const file of attachments) {
      if (file.kind === 'image') {
        blocks.push({ type: 'text', text: formatAttachedImageText(file) });
        if (root) {
          const res = await this.electron.readWorkspaceImageBase64(root, file.relativePath);
          if (res.ok && res.dataUrl) {
            blocks.push({ type: 'image_url', image_url: { url: res.dataUrl } });
            continue;
          }
        }
        continue;
      }
      blocks.push({ type: 'text', text: formatAttachedFileText(file) });
    }
    return blocks.length > 0 ? blocks : undefined;
  }

  async onNewConversation(): Promise<void> {
    this.stopFollowingMainWindowUnlessApplying();
    await this.conversationSession.onNewConversation(this.currentWorkspaceId());
  }

  onAbortRequested(): void {
    const convId = this.activeConversationId();
    if (!convId || !this.pendingIds().has(convId)) return;
    void this.electron.abortMessage(convId);
  }

  async onRestoreConversation(target: { userMessageId?: string; userMessageIndex: number }): Promise<void> {
    const convId = this.activeConversationId();
    if (!convId) {
      return;
    }
    const messages = this.messages();
    const keepThrough = resolveRestoreUserIndex(messages, target);
    if (keepThrough < 0) {
      return;
    }
    const invertIds = journalUserIdsToInvert(messages, keepThrough);
    const selected = messages[keepThrough];
    const fallbackId = (selected?.role === 'user' && selected.id) || `restore-${keepThrough}`;
    let journal: ConversationFileJournalEntry[] = [];
    try {
      journal = await this.electron.listConversationFileJournal(convId);
    } catch {
      journal = [];
    }
    const fromDb = journal.filter((e) => invertIds.has(e.userMessageId));
    const fromCards =
      fromDb.length === 0 ? fallbackJournalFromMessages(messages, keepThrough, fallbackId) : [];
    const preview = journalPreviewPaths(
      invertJournalEntries([...fromDb, ...fromCards], new Set([...invertIds, fallbackId])),
    );
    const choice = await this.themedConfirm.open(
      conversationRestorePrompt({ fileCount: preview.length, samplePaths: preview }),
    );
    if (choice !== 'confirm') {
      return;
    }
    if (this.pendingIds().has(convId)) {
      // The restore replaces the transcript: drop the live turn so its late done saves nothing.
      this.conversationSession.discardLiveTurn(convId);
      await this.electron.abortMessage(convId);
    }
    const result = await this.electron.restoreConversationTimeline({
      conversationId: convId,
      userMessageId: target.userMessageId,
      userMessageIndex: target.userMessageIndex,
    });
    if (!result.ok) {
      console.error('[App] restore conversation failed:', result.error);
      return;
    }
    const draft = selected?.role === 'user' ? selected.text : '';
    // Forget the deleted sub-agents first: their cards are stale, a still-running one's are not.
    this.conversationSession.forgetConversations(result.deletedSubagentIds ?? []);
    this.conversationSession.applyRestoredMessages(this.conversationSession.abandonStaleHitl(result.messages));
    // The restore deleted the conversation's threads: the last reading describes a prompt that is gone.
    this.removeContextMetricsForConversation(convId);
    this.conversationSession.removePending(convId);
    this.conversationSession.updateConversationMeta(convId, { updatedAt: new Date().toISOString() });
    // The restore awaited: another conversation may be open by now, and its draft is its own.
    if (this.activeConversationId() === convId) {
      this.composerDraft.set(draft);
    } else {
      this.conversationSession.patchComposer(convId, { draft });
    }
  }

  onSendResponse(text: string): void {
    void this.onMessageSent(text);
  }

  /** The assistant window answered a card while this window was hidden: settle it as its buttons would. */
  private settleAnsweredCard({ conversationId, requestId, action }: HitlAnsweredElsewhere): void {
    const cancelled = action === 'cancel';
    if (conversationId !== this.activeConversationId()) {
      void this.conversationSession.settleBackgroundCard(conversationId, requestId, cancelled);
      return;
    }
    const card = this.messages().find((m) => 'payload' in m && 'requestId' in m.payload && m.payload.requestId === requestId);
    const event = {
      requestId,
      status: cancelled ? ('cancelled' as const) : ('complete' as const),
      summary: ANSWERED_IN_ASSISTANT,
    };
    switch (card?.role) {
      case 'accept_command':
        this.onAcceptCommandFinished({
          ...event,
          action: action as AcceptCommandFinishedEvent['action'],
          kind: card.payload.kind,
          ...(card.payload.subagent ? { subagentConversationId: card.payload.subagent.conversationId } : {}),
        });
        return;
      case 'delete_confirm':
        this.onDeleteReviewFinished(event);
        return;
      case 'plan_confirm':
        this.onPlanConfirmFinished(event);
        return;
      case 'agent_question':
        this.onAgentQuestionFinished(event);
        return;
      default:
        return;
    }
  }

  onDeleteReviewFinished(event: {
    requestId: string;
    status: 'complete' | 'cancelled';
    summary?: string;
  }): void {
    this.conversationSession.resolveSubagentApproval(event.requestId);
    this.messages.update((prev) => {
      const copy = [...prev];
      for (let i = copy.length - 1; i >= 0; i--) {
        const m = copy[i];
        if (
          m.role === 'delete_confirm' &&
          m.payload.requestId === event.requestId &&
          (m.reviewStatus ?? 'pending') === 'pending'
        ) {
          copy[i] = {
            ...m,
            reviewStatus: event.status,
            reviewSummary: event.summary,
          };
          break;
        }
      }
      return copy;
    });
    this.conversationSession.markMessagesDirtyAndAutoSave();
  }

  onAcceptCommandFinished(event: AcceptCommandFinishedEvent): void {
    this.messages.update((prev) => {
      const copy = [...prev];
      for (let i = copy.length - 1; i >= 0; i--) {
        const m = copy[i];
        if (
          m.role === 'accept_command' &&
          m.payload.requestId === event.requestId &&
          (m.reviewStatus ?? 'pending') === 'pending'
        ) {
          copy[i] = {
            ...m,
            reviewStatus: event.status,
            reviewSummary: event.summary,
          };
          break;
        }
      }
      return copy;
    });
    this.conversationSession.markMessagesDirtyAndAutoSave();
    this.conversationSession.resolveSubagentApproval(event.requestId);
    // A sub-agent's "for this session" grant belongs to its session, not this composer's Admin chip.
    if (!event.subagentConversationId && acceptCommandGrantsAdminElevation(event)) {
      this.adminElevationGranted.set(true);
    }
  }

  onAdminGrantRequested(): void {
    const convId = this.activeConversationId();
    if (!convId || this.adminElevationGranted() || this.adminElevationPending()) {
      return;
    }
    const requestId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `admin-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    this.conversationSession.appendLocalHitlArtifact(convId, {
      role: 'accept_command',
      payload: createAdminElevationAcceptPayload(requestId),
      reviewStatus: 'pending',
    });
  }

  onPlanConfirmFinished(event: {
    requestId: string;
    status: 'complete' | 'cancelled';
    summary?: string;
  }): void {
    this.messages.update((prev) => {
      const copy = [...prev];
      for (let i = copy.length - 1; i >= 0; i--) {
        const m = copy[i];
        if (
          m.role === 'plan_confirm' &&
          m.payload.requestId === event.requestId &&
          (m.reviewStatus ?? 'pending') === 'pending'
        ) {
          copy[i] = {
            ...m,
            reviewStatus: event.status,
            reviewSummary: event.summary,
          };
          break;
        }
      }
      return copy;
    });
    this.conversationSession.markMessagesDirtyAndAutoSave();
    if (event.status === 'cancelled') {
      this.closeBuildPlanTab(this.activeConversationId());
      return;
    }
    // Plan approved → execution begins. Flip the composer to agent mode for the
    // execution phase and leave it there after completion (nothing flips it back).
    this.composerMode.set('agent');
  }

  onAgentQuestionFinished(event: {
    requestId: string;
    status: 'complete' | 'cancelled';
    summary?: string;
  }): void {
    this.messages.update((prev) => {
      const copy = [...prev];
      for (let i = copy.length - 1; i >= 0; i--) {
        const m = copy[i];
        if (
          m.role === 'agent_question' &&
          m.payload.requestId === event.requestId &&
          (m.reviewStatus ?? 'pending') === 'pending'
        ) {
          copy[i] = {
            ...m,
            reviewStatus: event.status,
            reviewSummary: event.summary,
          };
          break;
        }
      }
      return copy;
    });
    this.conversationSession.markMessagesDirtyAndAutoSave();
  }

  /** Theme proposal card resolved (saved / applied / dismissed); no backend round-trip needed. */
  onThemeProposalFinished(event: ThemeProposalFinishedEvent): void {
    this.messages.update((prev) => {
      const copy = [...prev];
      for (let i = copy.length - 1; i >= 0; i--) {
        const m = copy[i];
        if (
          m.role === 'theme_proposal' &&
          m.payload.requestId === event.requestId &&
          (m.reviewStatus ?? 'pending') === 'pending'
        ) {
          copy[i] = {
            ...m,
            reviewStatus: event.status,
            reviewSummary: event.summary,
          };
          break;
        }
      }
      return copy;
    });
    this.conversationSession.markMessagesDirtyAndAutoSave();
  }

  async onSelectConversation(id: string): Promise<void> {
    this.stopFollowingMainWindowUnlessApplying();
    await this.conversationSession.onSelectConversation(id, this.currentWorkspaceId());
  }

  async onDeleteConversation(id: string): Promise<void> {
    const conv = this.conversations().find((c) => c.id === id);
    const convWorkspaceId = conv?.workspaceId ?? this.currentWorkspaceId();
    // Its sub-agent conversations go with it (main deletes them too).
    const deletedIds = [id, ...this.conversations().filter((c) => c.parentConversationId === id).map((c) => c.id)];
    const activeId = this.activeConversationId();
    const isActive = activeId !== null && deletedIds.includes(activeId);
    this.conversationSession.prepareDeleteConversation(id);
    await this.electron.deleteConversation(id, convWorkspaceId);
    for (const deletedId of deletedIds) {
      this.removeContextMetricsForConversation(deletedId);
    }
    const wsId = this.currentWorkspaceId();
    const list = await this.electron.getConversations(wsId);
    this.conversations.set(list);

    if (isActive) {
      this.conversationSession.clearActiveConversationAfterDelete();
      if (list.length > 0) {
        const nextConv = firstTopLevelConversation(list);
        await this.conversationSession.loadConversation(nextConv.id, nextConv.workspaceId ?? wsId);
      } else {
        await this.onNewConversation();
      }
    }
  }

  async onRenameConversation(event: { id: string; title: string }): Promise<void> {
    const conv = this.conversations().find((c) => c.id === event.id);
    const convWorkspaceId = conv?.workspaceId ?? this.currentWorkspaceId();
    await this.electron.renameConversation(event.id, event.title, convWorkspaceId);
    this.conversationSession.patchActiveConversationTitle(event.id, event.title);
    this.conversationSession.updateConversationMeta(event.id, {
      title: event.title,
      updatedAt: new Date().toISOString(),
      customTitle: true,
    });
  }

  onWorkspaceResizeStart(event: MouseEvent): void {
    event.preventDefault();
    this.resizing = 'workspace';
    document.body.classList.add('workspace-resizing');
    this.zone.runOutsideAngular(() => {
      window.addEventListener('mousemove', this.boundOnResizeMove);
      window.addEventListener('mouseup', this.boundOnResizeEnd);
    });
  }

  onSidebarResizeStart(event: MouseEvent): void {
    event.preventDefault();
    this.resizing = 'sidebar';
    document.body.classList.add('sidebar-resizing');
    this.zone.runOutsideAngular(() => {
      window.addEventListener('mousemove', this.boundOnResizeMove);
      window.addEventListener('mouseup', this.boundOnResizeEnd);
    });
  }

  private onResizeMove(event: MouseEvent): void {
    if (!this.resizing) return;

    if (this.resizing === 'workspace') {
      const newWidth = event.clientX;
      const clamped = Math.min(App.MAX_WORKSPACE, Math.max(App.MIN_WORKSPACE, newWidth));
      this.zone.run(() => this.workspaceWidth.set(clamped));
    } else if (this.resizing === 'sidebar') {
      const newWidth = window.innerWidth - event.clientX;
      const clamped = Math.min(App.MAX_SIDEBAR, Math.max(App.MIN_SIDEBAR, newWidth));
      this.zone.run(() => this.sidebarWidth.set(clamped));
    }
  }

  private onResizeEnd(): void {
    const resizing = this.resizing;
    const sidebarPx = this.sidebarWidth();
    this.resizing = null;
    document.body.classList.remove('workspace-resizing');
    document.body.classList.remove('sidebar-resizing');
    window.removeEventListener('mousemove', this.boundOnResizeMove);
    window.removeEventListener('mouseup', this.boundOnResizeEnd);

    if (resizing === 'sidebar') {
      this.scheduleSidebarWidthPersist(this.percentFromSidebarPixels(sidebarPx));
      return;
    }

    if (resizing === 'workspace') {
      this.syncSidebarWidthFromEffectivePercent();
    }
  }

  /** Confirm, then clear the current workspace so the welcome screen is shown. */
  private async closeCurrentWorkspace(): Promise<void> {
    if (!this.hasOpenWorkspace()) {
      return;
    }
    const choice = await this.themedConfirm.open(closeWorkspacePrompt(this.currentWorkspace()?.name));
    if (choice !== 'confirm') {
      return;
    }
    await this.onWorkspaceChanged(null);
  }

  // Workspace management
  async onWorkspaceChanged(workspaceId: string | null): Promise<void> {
    console.log('[App] onWorkspaceChanged:', workspaceId);
    this.stopFollowingMainWindowUnlessApplying();
    if (workspaceId === this.currentWorkspaceId()) {
      return;
    }
    // Closing is always allowed; opening waits for the sidecar the workspace syncs to.
    if (workspaceId !== null && this.sidecarLoading()) {
      return;
    }
    // Save current conversation before switching
    await this.conversationSession.saveCurrentConversation();

    const canLeave = await this.prepareWorkspaceLeave(this.currentWorkspaceId());
    if (!canLeave) {
      return;
    }

    await this.persistOpenTabsNow(this.openTabsOwnedWorkspaceId, this.editorGrid(), this.focusedSlotId());
    await this.electron.setCurrentWorkspace(workspaceId);
    this.acknowledgeSessionWorkspace();
    // The chat still holds the workspace just left: cover it until this one's conversation loads.
    await this.conversationSession.whileWorkspaceLoads(async () => {
      this.currentWorkspaceId.set(workspaceId);
      // Refresh config to get updated workspaces
      const config = await this.electron.loadConfig();
      this.workspaces.set(config.workspaces);

      // Load conversations for the new workspace
      await this.loadConversationsForWorkspace();
    });
  }

  /**
   * Dev bridge tab: open the main window's workspace and the conversation it is on, then keep
   * following it (workspace, selected conversation, conversation list) until the tab picks its own.
   */
  protected async onJoinMainWindow(): Promise<void> {
    const view = await this.electron.getMainWindowView();
    if (!view?.workspaceId) {
      return;
    }
    this.followingMainWindow = true;
    this.queueFollowMainWindow(view);
    await this.mainWindowFollow;
  }

  private queueFollowMainWindow(view: MainWindowView): void {
    this.mainWindowFollow = this.mainWindowFollow
      .then(() => this.followMainWindow(view))
      .catch((err) => console.error('[App] Failed to follow the main window:', err));
  }

  /** Apply one main-window view to this tab; the main window going home leaves the tab as it is. */
  private async followMainWindow(view: MainWindowView): Promise<void> {
    const workspaceId = view.workspaceId;
    if (!this.followingMainWindow || !workspaceId || !this.workspaces().some((w) => w.id === workspaceId)) {
      return;
    }
    this.applyingMainWindowView = true;
    try {
      await this.onWorkspaceChanged(workspaceId);
      if (this.currentWorkspaceId() !== workspaceId) {
        return;
      }
      await this.conversationSession.refreshConversationList(workspaceId);
      const conversationId = view.conversationId;
      if (
        conversationId &&
        conversationId !== this.activeConversationId() &&
        this.conversationSession.conversations().some((c) => c.id === conversationId)
      ) {
        await this.onSelectConversation(conversationId);
      }
      this.applyMainWindowComposer(view);
    } finally {
      this.applyingMainWindowView = false;
    }
  }

  /**
   * Mirror the main window's mode and Auto Run, and its Admin when this tab is on the conversation
   * that Admin value was read for. The view names a newly opened conversation before the window
   * reports its Admin, so the view's own conversation id is not enough.
   */
  private applyMainWindowComposer(view: MainWindowView): void {
    const composer = view.composer;
    if (!composer || !(COMPOSER_RUN_MODES as readonly string[]).includes(composer.mode)) {
      return;
    }
    this.composerMode.set(composer.mode as ComposerRunMode);
    this.autoApplyMode.set(composer.autoApply);
    if (composer.conversationId && composer.conversationId === this.activeConversationId()) {
      this.adminElevationGranted.set(composer.admin);
    }
  }

  /** A workspace or conversation the tab picks itself ends following the main window. */
  private stopFollowingMainWindowUnlessApplying(): void {
    if (!this.applyingMainWindowView) {
      this.followingMainWindow = false;
    }
  }

  async onAddWorkspace(): Promise<void> {
    if (this.sidecarLoading()) {
      return;
    }
    const selected = await this.electron.openDirectoryDialog();
    if (selected) {
      const existing = this.workspaces().find((workspace) => workspace.path === selected);
      if (existing) {
        await this.onWorkspaceChanged(existing.id);
        return;
      }
      const name = selected.split(/[\\/]/).pop() || 'New Workspace';
      const trusted = await askWorkspaceTrust(this.themedConfirm, name, selected);
      await this.electron.addWorkspace(name, selected, { trusted });
      const config = await this.electron.loadConfig();
      this.workspaces.set(config.workspaces);
      // Auto-select the new workspace
      await this.onWorkspaceChanged(config.workspaces[config.workspaces.length - 1].id);
    }
  }

  protected async onToggleWorkspaceFavorite(workspaceId: string): Promise<void> {
    const current = this.workspaces().find((workspace) => workspace.id === workspaceId);
    if (!current) {
      return;
    }
    const nextFavorite = !current.favorite;
    const saved = await this.electron.setWorkspaceFavorite(workspaceId, nextFavorite);
    this.workspaces.set(
      saved?.workspaces ?? setWorkspaceFavorite(this.workspaces(), workspaceId, nextFavorite),
    );
  }

  protected async onReorderWorkspaceFavorites(orderedIds: string[]): Promise<void> {
    const saved = await this.electron.reorderWorkspaceFavorites(orderedIds);
    this.workspaces.set(
      saved?.workspaces ?? reorderFavoriteWorkspaces(this.workspaces(), orderedIds),
    );
  }

  /**
   * Open (or focus) a read-only diff tab for one file a past turn edited, with the before /
   * after text from main's turn-file snapshot. Modeled on {@link openOrFocusFileTab}.
   */
  protected async openTurnDiffTab(req: TurnDiffOpenRequest): Promise<void> {
    const convId = this.activeConversationId();
    const wsId = this.currentWorkspaceId();
    const root = this.currentWorkspacePath().trim();
    const norm = normalizePathSlashes(req.relativePath);
    if (!convId || !root || !norm || !req.userMessageId) {
      return;
    }
    const tab = turnDiffChatFileTab({ userMessageId: req.userMessageId, relativePath: norm, turnNumber: req.turnNumber });
    const id = chatFileTabId(tab);

    const res = await this.electron.getTurnFileDiff(convId, req.userMessageId, norm);
    if (!res.ok) {
      console.error('[App] get-turn-file-diff failed:', res.error);
      return;
    }
    if (this.currentWorkspaceId() !== wsId || this.currentWorkspacePath().trim() !== root) {
      return;
    }
    const edited =
      this.activeConversationId() === convId ? findTurnEditedFiles(this.messages(), req.userMessageId) : [];
    const turnFiles = edited.map((f) => normalizePathSlashes(f.relativePath));
    const fileStatus = edited.find((f) => normalizePathSlashes(f.relativePath) === norm)?.status;

    this.turnDiffContents.update((prev) => {
      const next = new Map(prev);
      next.set(id, {
        modelKey: id,
        relativePath: norm,
        label: `Turn ${req.turnNumber}`,
        original: res.before,
        modified: res.after,
        conversationId: convId,
        userMessageId: req.userMessageId,
        turnNumber: req.turnNumber,
        ...(turnFiles.length > 0 ? { turnFiles } : {}),
        ...(fileStatus ? { fileStatus } : {}),
      });
      return next;
    });

    const focusedId = this.ensureFocusedSlotId();
    const layout = this.editorGrid();
    const focusedSlot = slotById(layout, focusedId);
    if (focusedSlot?.tabs.some((t) => chatFileTabId(t) === id)) {
      this.editorGrid.set(setActiveTab(layout, focusedId, id));
    } else {
      const elsewhere = slotIdsContainingModelKey(layout, id)[0];
      if (elsewhere) {
        this.focusedSlotId.set(elsewhere);
        this.editorGrid.set(setActiveTab(layout, elsewhere, id));
      } else {
        this.editorGrid.set(addTabToSlot(layout, focusedId, tab));
      }
    }
    this.chatExpanded.set(false);
  }

  /** Step to another file edited in the same turn, replacing the current turn-diff tab in place. */
  protected async onSelectTurnDiffFile(
    slotId: string,
    req: WorkspaceMonacoDiffFileStepRequest,
  ): Promise<void> {
    const prevDiff = this.turnDiffContents().get(req.replaceModelKey);
    const convId =
      req.conversationId?.trim() || prevDiff?.conversationId?.trim() || this.activeConversationId();
    const wsId = this.currentWorkspaceId();
    const root = this.currentWorkspacePath().trim();
    const norm = normalizePathSlashes(req.relativePath);
    if (!convId || !root || !norm || !req.userMessageId) {
      return;
    }
    const token = (this.turnDiffStepTokenBySlot.get(slotId) ?? 0) + 1;
    this.turnDiffStepTokenBySlot.set(slotId, token);

    const tab = turnDiffChatFileTab({
      userMessageId: req.userMessageId,
      relativePath: norm,
      turnNumber: req.turnNumber,
    });
    const id = chatFileTabId(tab);

    const res = await this.electron.getTurnFileDiff(convId, req.userMessageId, norm);
    if (!res.ok) {
      console.error('[App] get-turn-file-diff failed:', res.error);
      return;
    }
    if (
      this.turnDiffStepTokenBySlot.get(slotId) !== token
      || this.currentWorkspaceId() !== wsId
      || this.currentWorkspacePath().trim() !== root
    ) {
      return;
    }

    const layout = this.editorGrid();
    const slot = slotById(layout, slotId);
    if (!slot) {
      return;
    }
    const alreadyInSlot = slot.tabs.some((t) => chatFileTabId(t) === id);
    const elsewhere = alreadyInSlot ? undefined : slotIdsContainingModelKey(layout, id)[0];
    const stillHasOldTab = slot.tabs.some((t) => chatFileTabId(t) === req.replaceModelKey);
    if (!alreadyInSlot && !elsewhere && !stillHasOldTab) {
      // Source diff tab was closed while loading; do not resurrect a closed tab.
      return;
    }

    const edited =
      this.activeConversationId() === convId ? findTurnEditedFiles(this.messages(), req.userMessageId) : [];
    const turnFiles = edited.length > 0 ? edited.map((f) => normalizePathSlashes(f.relativePath)) : prevDiff?.turnFiles;
    const fileStatus = edited.find((f) => normalizePathSlashes(f.relativePath) === norm)?.status;

    this.turnDiffContents.update((prev) => {
      const next = new Map(prev);
      next.set(id, {
        modelKey: id,
        relativePath: norm,
        label: `Turn ${req.turnNumber}`,
        original: res.before,
        modified: res.after,
        conversationId: convId,
        userMessageId: req.userMessageId,
        turnNumber: req.turnNumber,
        ...(turnFiles?.length ? { turnFiles } : {}),
        ...(fileStatus ? { fileStatus } : {}),
      });
      return next;
    });

    let nextLayout: EditorGridLayout;
    if (alreadyInSlot) {
      nextLayout = setActiveTab(layout, slotId, id);
    } else if (elsewhere) {
      this.focusedSlotId.set(elsewhere);
      nextLayout = setActiveTab(layout, elsewhere, id);
    } else {
      nextLayout = replaceTabInSlot(layout, slotId, req.replaceModelKey, tab);
    }
    this.editorGrid.set(nextLayout);
    if (req.replaceModelKey !== id && !slotIdsContainingModelKey(nextLayout, req.replaceModelKey).length) {
      this.turnDiffContents.update((prev) => {
        if (!prev.has(req.replaceModelKey)) {
          return prev;
        }
        const next = new Map(prev);
        next.delete(req.replaceModelKey);
        return next;
      });
    }
    this.chatExpanded.set(false);
  }

  /** Sync session state and queue workspace notes after a file is reset directly from the diff toolbar. */
  protected onDiffFileReset(ev: WorkspaceMonacoDiffFileResetEvent): void {
    const convId = ev.conversationId?.trim() || this.activeConversationId();
    if (convId && convId === this.activeConversationId()) {
      this.conversationSession.applyTurnEditedFiles(ev.userMessageId, ev.files);
    }
    if (convId) {
      for (const p of ev.resetPaths) {
        this.conversationSession.queueWorkspaceNote(convId, turnResetWorkspaceNote(p, ev.turnNumber));
      }
    }
    const statusByPath = new Map(ev.files.map((f) => [normalizePathSlashes(f.relativePath), f.status]));
    const turnFiles = ev.files.map((f) => normalizePathSlashes(f.relativePath));
    this.turnDiffContents.update((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const [key, diff] of prev) {
        if (diff.userMessageId !== ev.userMessageId) {
          continue;
        }
        if (diff.conversationId && convId && diff.conversationId !== convId) {
          continue;
        }
        const nextStatus = statusByPath.get(normalizePathSlashes(diff.relativePath));
        if ((nextStatus && nextStatus !== diff.fileStatus) || (!diff.turnFiles && turnFiles.length > 0)) {
          next.set(key, {
            ...diff,
            ...(nextStatus ? { fileStatus: nextStatus } : {}),
            ...(turnFiles.length > 0 ? { turnFiles } : {}),
          });
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }

  protected openOrFocusFileTab(relativePath: string): void {
    const root = this.currentWorkspacePath().trim();
    if (!root) {
      return;
    }
    const norm = normalizePathSlashes(relativePath);
    if (!norm) {
      return;
    }

    const focusedId = this.ensureFocusedSlotId();

    // Same-folder images share one gallery tab (swap path) instead of stacking tabs.
    const imagePlan = planOpenWorkspaceImageTab(this.fileTabs(), norm, this.activeMainTabId());
    if (imagePlan?.action === 'focus') {
      this.editorGrid.update((layout) => setActiveTab(layout, focusedId, imagePlan.tabId));
      this.chatExpanded.set(false);
      return;
    }
    if (imagePlan?.action === 'retarget') {
      const newTabId = chatFileTabId({ relativePath: imagePlan.newRelativePath, outsideWorkspace: false });
      this.updateFocusedSlotTabs(
        (tabs) => retargetFileTabPath(tabs, imagePlan.oldRelativePath, imagePlan.newRelativePath),
        newTabId,
      );
      this.chatExpanded.set(false);
      return;
    }

    this.openFileTabInFocusedSlot(workspaceChatFileTab(norm));
  }

  /** Focus ``tab`` wherever it is already open, else add it to the focused slot. */
  private openFileTabInFocusedSlot(tab: ChatFileTab): void {
    const focusedId = this.ensureFocusedSlotId();
    const id = chatFileTabId(tab);
    const key = chatFileTabModelKey(tab);
    const layout = this.editorGrid();
    const focusedSlot = slotById(layout, focusedId);
    if (focusedSlot?.tabs.some((t) => chatFileTabModelKey(t) === key)) {
      this.editorGrid.set(setActiveTab(layout, focusedId, id));
    } else {
      // Already open elsewhere in the grid: focus that slot instead of duplicating.
      const elsewhere = slotIdsContainingModelKey(layout, key)[0];
      if (elsewhere) {
        this.focusedSlotId.set(elsewhere);
        this.editorGrid.set(setActiveTab(layout, elsewhere, id));
      } else {
        this.editorGrid.set(addTabToSlot(layout, focusedId, tab));
      }
    }
    // Opening a file in the workspace Monaco editor collapses the expanded chat
    // overlay so the editor is actually visible.
    this.chatExpanded.set(false);
  }

  /** New browser tab in the focused slot (File → New Browser Tab). */
  protected openBrowserTab(url?: string): void {
    if (!this.hasOpenWorkspace()) {
      return;
    }
    const homepage = this.appConfig()?.browser?.homepage;
    this.openFileTabInFocusedSlot(browserChatFileTab({ url: url ?? homepage ?? undefined }));
  }

  /** A tab main opened (page popup, agent, "open link in new tab"): show it next to its opener. */
  private onBrowserTabOpened(event: BrowserTabOpenedEvent): void {
    if (!this.hasOpenWorkspace()) {
      return;
    }
    const tab = browserChatFileTab({ id: event.tab.tabId, url: event.tab.url, title: event.tab.title, ephemeral: event.tab.ephemeral });
    const layout = this.editorGrid();
    if (slotIdOfTab(layout, chatFileTabId(tab))) {
      return;
    }
    const openerId = event.openerTabId ? `browser:${event.openerTabId}` : undefined;
    const slotId = (openerId && slotIdOfTab(layout, openerId)) || this.ensureFocusedSlotId();
    if (event.foreground) {
      this.focusedSlotId.set(slotId);
      this.editorGrid.set(addTabToSlot(layout, slotId, tab));
    } else {
      this.editorGrid.set(insertBackgroundTab(layout, slotId, tab, openerId));
    }
  }

  /** Focused slot id, repaired to the first slot when stale. */
  private ensureFocusedSlotId(): string {
    const layout = this.editorGrid();
    const resolved = resolveFocusedSlotId(layout, this.focusedSlotId()) ?? firstSlotId(layout)!;
    if (resolved !== this.focusedSlotId()) {
      this.focusedSlotId.set(resolved);
    }
    return resolved;
  }

  /** Rewrite the focused slot's tab list; `activeTabId` (when given) becomes active. */
  private updateFocusedSlotTabs(
    fn: (tabs: readonly ChatFileTab[]) => ChatFileTab[],
    activeTabId?: string | null,
  ): void {
    this.updateSlotTabs(this.ensureFocusedSlotId(), fn, activeTabId);
  }

  /** Rewrite one slot's tab list; `activeTabId` (when given) becomes active. */
  private updateSlotTabs(
    slotId: string,
    fn: (tabs: readonly ChatFileTab[]) => ChatFileTab[],
    activeTabId?: string | null,
  ): void {
    this.editorGrid.update((layout) => ({
      ...layout,
      columns: layout.columns.map((c) => ({
        ...c,
        slots: c.slots.map((s) => {
          if (s.id !== slotId) {
            return s;
          }
          const tabs = fn(s.tabs);
          const wanted = activeTabId === undefined ? s.activeTabId : activeTabId;
          const active =
            wanted && tabs.some((t) => chatFileTabId(t) === wanted)
              ? wanted
              : tabs.length > 0
                ? chatFileTabId(tabs[tabs.length - 1]!)
                : null;
          return { ...s, tabs, activeTabId: active };
        }),
      })),
    }));
  }

  /** Grid: pointer focus moved to another slot. */
  protected onEditorGridSlotFocus(slotId: string): void {
    if (this.focusedSlotId() !== slotId && slotById(this.editorGrid(), slotId)) {
      this.focusedSlotId.set(slotId);
    }
  }

  protected onEditorGridLayoutChange(layout: EditorGridLayout): void {
    this.editorGrid.set(layout);
  }

  protected onEditorGridTabSelect(ev: { slotId: string; tabId: string }): void {
    this.focusedSlotId.set(ev.slotId);
    this.editorGrid.update((layout) => setActiveTab(layout, ev.slotId, ev.tabId));
    if (ev.tabId.startsWith('file:') || isTurnDiffModelKey(ev.tabId) || isBrowserTabModelKey(ev.tabId)) {
      this.chatExpanded.set(false);
    }
  }

  protected async onEditorGridTabClose(ev: { slotId: string; tabId: string }): Promise<void> {
    await this.tryCloseFileTabById(ev.tabId, ev.slotId);
  }

  /**
   * Grid: a workspace file was dragged from the nav tree onto a slot. Edge drops split the
   * slot and open the file in the new one; center drops open it in the target slot.
   */
  protected onEditorGridFileDrop(ev: EditorGridFileDrop): void {
    const root = this.currentWorkspacePath().trim();
    if (!root) {
      return;
    }
    const rel = workspaceRelativePathIfUnderRoot(root, ev.absolutePath);
    if (rel === null || rel === '') {
      return;
    }
    const layout = this.editorGrid();
    if (!slotById(layout, ev.slotId)) {
      return;
    }
    const tab = workspaceChatFileTab(rel);
    if (ev.side) {
      const res = splitSlotWithNewTab(layout, ev.slotId, ev.side, tab);
      if (res.newSlotId) {
        this.editorGrid.set(res.layout);
        this.focusedSlotId.set(res.newSlotId);
        this.chatExpanded.set(false);
        return;
      }
    }
    this.focusedSlotId.set(ev.slotId);
    this.editorGrid.set(addTabToSlot(layout, ev.slotId, tab));
    this.chatExpanded.set(false);
  }

  protected onEditorGridTabContextMenu(ev: { slotId: string; tabId: string; x: number; y: number }): void {
    this.closeChromeMenu();
    this.fileTabContextMenuSlotId.set(ev.slotId);
    this.fileTabContextMenuTabId.set(ev.tabId);
    this.fileTabContextMenuX.set(ev.x);
    this.fileTabContextMenuY.set(ev.y);
    this.fileTabContextMenuVisible.set(true);
  }

  /** Show a Claude Code plan file in a read-only markdown preview tab, refreshed to its latest revision. */
  private async openClaudePlanTab(absolutePath: string): Promise<void> {
    // An already open plan keeps its model; a revised plan (Keep planning → new ExitPlanMode) must replace it.
    const res = await this.electron.readAbsoluteFile(absolutePath);
    if (res.ok && res.content !== undefined) {
      this.monacoStore.setModelContentSynced(editorModelKeyForAbsolutePath(absolutePath), res.content);
    }
    this.openFileTabInFocusedSlot({ absolutePath, outsideWorkspace: true, previewOnly: true });
  }

  protected openOrFocusBuildPlanTab(relativePath: string, planId: string, active: boolean): void {
    const root = this.currentWorkspacePath().trim();
    if (!root) {
      return;
    }
    const norm = normalizePathSlashes(relativePath);
    if (!norm || !planId.trim()) {
      return;
    }
    const layout = this.editorGrid();
    const all = this.allFileTabs();
    const byPlan = all.find((t) => t.buildPlanId === planId);
    if (byPlan) {
      const oldTabId = chatFileTabId(byPlan);
      const updatedTab: ChatFileTab = { ...byPlan, relativePath: norm, buildPlanActive: active, previewOnly: true };
      const newTabId = chatFileTabId(updatedTab);
      const next = updateTabsEverywhere(
        layout,
        (tabs) => tabs.map((t) => (t.buildPlanId === planId ? { ...t, ...updatedTab } : t)),
        { oldTabId, newTabId },
      );
      this.focusTabEverywhere(next, newTabId);
      return;
    }
    const byPath = all.find((t) => !t.outsideWorkspace && normalizePathSlashes(t.relativePath ?? '') === norm);
    if (byPath) {
      const tabId = chatFileTabId(byPath);
      const next = updateTabsEverywhere(layout, (tabs) =>
        tabs.map((t) =>
          !t.outsideWorkspace && normalizePathSlashes(t.relativePath ?? '') === norm
            ? { ...t, buildPlanId: planId, buildPlanActive: active, previewOnly: true }
            : t,
        ),
      );
      this.focusTabEverywhere(next, tabId);
      return;
    }
    const tab = buildPlanChatFileTab(norm, planId, active);
    const focusedId = this.ensureFocusedSlotId();
    this.editorGrid.set(addTabToSlot(layout, focusedId, tab));
  }

  /** Commit `layout`, then activate `tabId` in the focused slot if it has it, else in the first slot that does. */
  private focusTabEverywhere(layout: EditorGridLayout, tabId: string): void {
    const focusedId = resolveFocusedSlotId(layout, this.focusedSlotId());
    const holders = slotIdsContainingTabId(layout, tabId);
    const target = focusedId && holders.includes(focusedId) ? focusedId : holders[0];
    if (!target) {
      this.editorGrid.set(layout);
      return;
    }
    this.focusedSlotId.set(target);
    this.editorGrid.set(setActiveTab(layout, target, tabId));
  }

  private setBuildPlanTabInactive(conversationId: string, planId?: string): void {
    const tracked = this.activeBuildPlanByConversation.get(conversationId);
    const id = planId ?? tracked?.planId;
    if (!id) {
      return;
    }
    if (tracked) {
      this.activeBuildPlanByConversation.set(conversationId, { ...tracked, active: false });
    }
    this.editorGrid.update((layout) => updateTabsEverywhere(layout, (tabs) => deactivateBuildPlanTab(tabs, id)));
  }

  private closeBuildPlanTab(conversationId: string | null, planId?: string): void {
    if (!conversationId) {
      return;
    }
    const tracked = this.activeBuildPlanByConversation.get(conversationId);
    const id = planId ?? tracked?.planId;
    if (!id) {
      return;
    }
    this.activeBuildPlanByConversation.delete(conversationId);
    const tabToClose = this.allFileTabs().find((t) => t.buildPlanId === id);
    if (!tabToClose) {
      return;
    }
    this.editorGrid.update((layout) => removeTabEverywhere(layout, chatFileTabModelKey(tabToClose)));
  }

  private closeFileTabContextMenu(): void {
    this.fileTabContextMenuVisible.set(false);
    this.fileTabContextMenuTabId.set(null);
    this.fileTabContextMenuSlotId.set(null);
  }

  private chromeRecentCloseTimer: ReturnType<typeof setTimeout> | null = null;

  private clearChromeRecentCloseTimer(): void {
    if (this.chromeRecentCloseTimer !== null) {
      clearTimeout(this.chromeRecentCloseTimer);
      this.chromeRecentCloseTimer = null;
    }
  }

  private closeChromeMenu(): void {
    this.clearChromeRecentCloseTimer();
    this.chromeMenu.set(null);
  }

  private placeChromeRecentSubmenu(anchor: DOMRect): void {
    const submenuWidth = 14 * 16;
    const pad = 8;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 800;
    let x = Math.floor(anchor.right) - 1;
    let y = Math.floor(anchor.top);
    if (x + submenuWidth > vw - pad) {
      x = Math.floor(anchor.left) - submenuWidth + 1;
    }
    x = Math.max(pad, Math.min(x, vw - submenuWidth - pad));
    y = Math.max(pad, Math.min(y, vh - pad - 40));
    this.chromeRecentMenuX.set(x);
    this.chromeRecentMenuY.set(y);
  }

  private openChromeMenu(kind: 'settings' | 'file', ev: MouseEvent): void {
    ev.preventDefault();
    ev.stopPropagation();
    this.closeFileTabContextMenu();
    const current = this.chromeMenu();
    const alreadyOpen = current === kind || (kind === 'file' && current === 'file-recent');
    if (alreadyOpen) {
      this.closeChromeMenu();
      return;
    }
    const el = ev.currentTarget as HTMLElement;
    const r = el.getBoundingClientRect();
    this.chromeMenuX.set(Math.floor(r.left));
    this.chromeMenuY.set(Math.floor(r.bottom) + 2);
    this.chromeMenu.set(kind);
  }

  protected onChromeFileMenu(ev: MouseEvent): void {
    this.openChromeMenu('file', ev);
  }

  protected onChromeSettingsMenu(ev: MouseEvent): void {
    this.openChromeMenu('settings', ev);
  }

  protected onChromeOpenRecentEnter(ev: MouseEvent): void {
    ev.preventDefault();
    ev.stopPropagation();
    this.clearChromeRecentCloseTimer();
    const el = ev.currentTarget as HTMLElement;
    this.placeChromeRecentSubmenu(el.getBoundingClientRect());
    this.chromeMenu.set('file-recent');
  }

  protected onChromeRecentSubmenuEnter(): void {
    this.clearChromeRecentCloseTimer();
    this.chromeMenu.set('file-recent');
  }

  protected onChromeFileItemEnter(): void {
    if (this.chromeMenu() !== 'file-recent') {
      return;
    }
    this.clearChromeRecentCloseTimer();
    this.chromeRecentCloseTimer = setTimeout(() => {
      this.chromeRecentCloseTimer = null;
      if (this.chromeMenu() === 'file-recent') {
        this.chromeMenu.set('file');
      }
    }, 150);
  }

  protected onChromeOpenFolder(): void {
    this.closeChromeMenu();
    void this.onAddWorkspace();
  }

  protected onChromeOpenRecentWorkspace(workspaceId: string): void {
    this.closeChromeMenu();
    void this.onWorkspaceChanged(workspaceId);
  }

  protected onChromeCloseWorkspace(): void {
    this.closeChromeMenu();
    void this.closeCurrentWorkspace();
  }

  protected onChromeNewFile(): void {
    this.closeChromeMenu();
    if (!this.hasOpenWorkspace()) {
      return;
    }
    this.workspacePanel?.beginCreateFromMenu('file');
  }

  protected onChromeNewFolder(): void {
    this.closeChromeMenu();
    if (!this.hasOpenWorkspace()) {
      return;
    }
    this.workspacePanel?.beginCreateFromMenu('folder');
  }

  protected onChromeNewAgent(): void {
    this.closeChromeMenu();
    this.newAgentFromMenu();
  }

  /** File > New Agent, from either menu: like the chat panel's own button, held back while the sidecar boots. */
  private newAgentFromMenu(): void {
    if (!this.hasOpenWorkspace() || this.sidecarLoading()) {
      return;
    }
    void this.onNewConversation();
  }

  protected onChromeNewBrowserTab(): void {
    this.closeChromeMenu();
    this.openBrowserTab();
  }

  protected onChromeNewTerminal(): void {
    this.closeChromeMenu();
    if (!this.hasOpenWorkspace()) {
      return;
    }
    this.workspaceTerminalDock?.openNewTerminal();
  }

  protected onChromeExit(): void {
    this.closeChromeMenu();
    this.electron.appQuit();
  }

  private onMenuFileCommand(command: MenuFileCommand): void {
    switch (command.action) {
      case 'new-browser-tab':
        this.openBrowserTab();
        break;
      case 'open-folder':
        void this.onAddWorkspace();
        break;
      case 'open-recent':
        if (command.workspaceId) {
          void this.onWorkspaceChanged(command.workspaceId);
        }
        break;
      case 'close-workspace':
        void this.closeCurrentWorkspace();
        break;
      case 'new-file':
        if (!this.hasOpenWorkspace()) {
          return;
        }
        this.workspacePanel?.beginCreateFromMenu('file');
        break;
      case 'new-folder':
        if (!this.hasOpenWorkspace()) {
          return;
        }
        this.workspacePanel?.beginCreateFromMenu('folder');
        break;
      case 'new-agent':
        this.newAgentFromMenu();
        break;
      case 'new-terminal':
        if (!this.hasOpenWorkspace()) {
          return;
        }
        this.workspaceTerminalDock?.openNewTerminal();
        break;
      case 'exit':
        this.electron.appQuit();
        break;
      default:
        break;
    }
  }

  protected onChromeMenuItemMousedown(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
  }

  protected onChromeMenuSettingsTab(tab: SettingsTab): void {
    this.closeChromeMenu();
    if (tab === 'modelManager' && this.tutorial.handleHomeNavigation('modelManager')) return;
    this.electron.openSettingsWindow(tab);
  }

  protected onChromeDependencies(): void {
    this.closeChromeMenu();
    if (this.tutorial.handleHomeNavigation('dependencies')) return;
    this.electron.openDependenciesWindow();
  }

  protected onOpenAssistant(): void {
    this.electron.openAssistantWindow();
  }

  protected onChromeHealth(): void {
    this.closeChromeMenu();
    this.electron.openHealthWindow();
  }

  protected onChromeUpdates(): void {
    this.closeChromeMenu();
    this.electron.openUpdaterWindow();
  }

  /** @param slotId slot the close came from; defaults to the focused slot. */
  private async tryCloseFileTabById(tabId: string, slotId?: string): Promise<boolean> {
    if (isBrowserTabModelKey(tabId)) {
      this.removeFileTabByModelKey(tabId, slotId);
      const browser = allTabsFlat(this.editorGrid()).find((t) => chatFileTabId(t) === tabId)?.browser;
      // Dropping the main-side page only when no other slot still shows the tab.
      if (!browser) {
        const uuid = tabId.slice('browser:'.length);
        this.browserTabs.closeTab(uuid);
      }
      return true;
    }
    if (isTurnDiffModelKey(tabId)) {
      this.removeFileTabByModelKey(tabId, slotId);
      if (!slotIdsContainingModelKey(this.editorGrid(), tabId).length) {
        this.turnDiffContents.update((prev) => {
          const next = new Map(prev);
          next.delete(tabId);
          return next;
        });
      }
      return true;
    }
    if (!tabId.startsWith('file:')) {
      return false;
    }
    return this.tryCloseFileTabByModelKey(tabId.slice(5), slotId);
  }

  private async tryCloseFileTabByModelKey(modelKey: string, slotId?: string): Promise<boolean> {
    let keyToClose = modelKey;
    const layout = this.editorGrid();
    const targetSlotId = slotId ?? this.ensureFocusedSlotId();
    const holders = slotIdsContainingModelKey(layout, modelKey);
    // The file stays open in another slot: just drop this slot's tab, no prompts.
    if (holders.length > 1 && holders.includes(targetSlotId)) {
      this.removeFileTabByModelKey(modelKey, targetSlotId);
      return true;
    }
    const tab = findTabByModelKey(this.allFileTabs(), modelKey);
    const displayPath =
      relativePathFromModelKey(modelKey) ??
      (tab ? chatFileTabBasename(tab) : modelKey);
    const detached = this.monacoDetachedPaths().has(modelKey);
    const unsaved = this.fileTabIsUnsaved(modelKey);

    if (tab?.buildPlanId && tab.buildPlanActive) {
      const choice = await this.themedConfirm.open(activeBuildPlanClosePrompt(displayPath));
      if (choice !== 'confirm') {
        return false;
      }
      const convId = this.activeConversationId();
      if (convId) {
        await this.electron.cancelBuildPlan(convId, tab.buildPlanId);
        void this.electron.abortMessage(convId);
        this.activeBuildPlanByConversation.delete(convId);
      }
      this.removeFileTabByModelKey(keyToClose, targetSlotId);
      return true;
    }

    if (detached && unsaved) {
      const choice = await this.themedConfirm.open(detachedFileClosePrompt(displayPath));
      if (choice === 'cancel') {
        return false;
      }
      if (choice === 'middle') {
        const newKey = await this.monacoStore.promptSaveAs(modelKey);
        if (!newKey) {
          return false;
        }
        keyToClose = newKey;
      } else if (choice === 'confirm') {
        await this.monacoStore.cleanupDetachedForKey(modelKey);
      }
    } else if (unsaved) {
      const discard = await this.themedConfirm.open(unsavedCloseFileTabPrompt(displayPath));
      if (discard !== 'confirm') {
        return false;
      }
    } else if (detached) {
      await this.monacoStore.cleanupDetachedForKey(modelKey);
    }

    this.removeFileTabByModelKey(keyToClose, targetSlotId);
    return true;
  }

  private async closeFileTabsInOrder(tabIds: readonly string[], slotId?: string): Promise<void> {
    for (const tabId of tabIds) {
      const closed = await this.tryCloseFileTabById(tabId, slotId);
      if (!closed) {
        break;
      }
    }
  }

  /** Remove a tab from one slot (default: focused); collapses emptied slots / columns. */
  private removeFileTabByModelKey(keyToClose: string, slotId?: string): void {
    const targetSlotId = slotId ?? this.ensureFocusedSlotId();
    this.editorGrid.update((layout) => removeTabFromSlot(layout, targetSlotId, keyToClose));
  }

  private applyFileRenamedTabs(oldRelativePath: string, newRelativePath: string): void {
    const oldTabId = chatFileTabId({ relativePath: oldRelativePath, outsideWorkspace: false });
    const newTabId = chatFileTabId({ relativePath: newRelativePath, outsideWorkspace: false });
    const layout = this.editorGrid();
    if (slotIdsContainingTabId(layout, oldTabId).length === 0) {
      return;
    }
    this.editorGrid.set(
      updateTabsEverywhere(
        layout,
        (tabs) => openTabForRenamedFile(tabs, oldRelativePath, newRelativePath).tabs,
        { oldTabId, newTabId },
      ),
    );
  }

  private async onWorkspaceFilesChangedForEditorTabs(event: WorkspaceFilesChangedMessage): Promise<void> {
    const workspaceId = this.currentWorkspaceId();
    const root = this.currentWorkspacePath().trim();
    if (!workspaceId || !root || event.workspaceId !== workspaceId) {
      return;
    }

    for (let i = 0; i < event.paths.length; i++) {
      if (event.kinds[i] !== 'renamed') {
        continue;
      }
      const newRel = normalizePathSlashes(event.paths[i] ?? '');
      if (!newRel || newRel === '.') {
        continue;
      }
      const previous = event.previousPaths?.[i];
      if (previous?.trim()) {
        const oldRel = normalizePathSlashes(previous);
        if (oldRel && oldRel !== '.' && oldRel !== newRel) {
          this.applyFileRenamedTabs(oldRel, newRel);
        }
        continue;
      }
      await this.inferAndApplyFileRename(root, newRel);
    }
  }

  private async inferAndApplyFileRename(workspaceRoot: string, newRelativePath: string): Promise<void> {
    const newNorm = normalizePathSlashes(newRelativePath);
    const newParent = parentRelativePath(newNorm);

    for (const tab of this.allFileTabs()) {
      if (tab.outsideWorkspace || !tab.relativePath?.trim()) {
        continue;
      }
      const oldNorm = normalizePathSlashes(tab.relativePath);
      if (oldNorm === newNorm || parentRelativePath(oldNorm) !== newParent) {
        continue;
      }
      const exists = await this.electron.workspaceFileExists(workspaceRoot, oldNorm);
      if (!exists.ok || exists.exists) {
        continue;
      }
      this.applyFileRenamedTabs(oldNorm, newNorm);
      return;
    }
  }

  private onMonacoSaveAsCompleted(payload: WorkspaceMonacoSaveAsResult): void {
    const oldKey = payload.oldModelKey;
    this.editorGrid.update((layout) =>
      updateTabsEverywhere(
        layout,
        (tabs) =>
          replaceFileTabAfterSaveAs(tabs, oldKey, {
            relativePath: payload.relativePath,
            absolutePath: payload.absolutePath,
            outsideWorkspace: payload.outsideWorkspace,
          }),
        { oldTabId: `file:${oldKey}`, newTabId: `file:${payload.newModelKey}` },
      ),
    );
  }

  protected onWorkspaceMonacoNavigate(payload: WorkspaceMonacoLspNavigatePayload): void {
    if (payload.absolutePath) {
      this.openFileTabInFocusedSlot({ absolutePath: payload.absolutePath, outsideWorkspace: true });
    } else {
      this.openOrFocusFileTab(payload.relativePath);
    }
    this.monacoRevealPending.set({
      relativePath: normalizePathSlashes(payload.relativePath),
      line: payload.line,
      column: payload.column,
    });
  }

  protected onMonacoOutlineChange(payload: {
    relativePath: string | null;
    symbols: readonly EditorOutlineSymbol[];
  }): void {
    this.monacoOutlineState.set({
      relativePath: payload.relativePath,
      symbols: payload.symbols,
    });
  }

  protected onMonacoDiagnosticsChange(payload: {
    relativePath: string | null;
    diagnostics: readonly LspEditorDiagnostic[];
  }): void {
    this.monacoDiagnosticsState.set({
      relativePath: payload.relativePath,
      diagnostics: payload.diagnostics,
    });
  }

  /** The `app-workspace-monaco` instance rendered in the focused grid slot. */
  private focusedWorkspaceMonaco(): WorkspaceMonacoComponent | undefined {
    const list = this.workspaceMonacos?.toArray() ?? [];
    return list.find((m) => m.focused()) ?? list[0];
  }

  protected onRevealEditorDiagnostic(d: LspEditorDiagnostic): void {
    this.focusedWorkspaceMonaco()?.revealDiagnostic(d);
  }

  protected onImageViewerNavigate(slotId: string, payload: { relativePath: string }): void {
    const newPath = normalizePathSlashes(payload.relativePath);
    if (!newPath) {
      return;
    }
    const targetSlot = slotById(this.editorGrid(), slotId);
    const oldPath = targetSlot ? editorGridSlotView(targetSlot).activeRelativePath : this.activeFileRelativePath();
    if (!oldPath || normalizePathSlashes(oldPath) === newPath) {
      return;
    }
    // Never let gallery navigation retarget a non-image (e.g. source file) tab.
    if (!isViewableImagePath(oldPath)) {
      return;
    }
    const resolvedSlotId = targetSlot ? targetSlot.id : this.ensureFocusedSlotId();
    this.updateSlotTabs(
      resolvedSlotId,
      (tabs) => retargetFileTabPath(tabs, oldPath, newPath),
      chatFileTabId({ relativePath: newPath, outsideWorkspace: false }),
    );
  }

  protected onMonacoRevealHandled(): void {
    this.monacoRevealPending.set(null);
  }

  /** Activate a tab in the focused slot (keyboard / programmatic selection). */
  protected selectMainTab(tabId: string): void {
    const focusedId = this.ensureFocusedSlotId();
    this.editorGrid.update((layout) => setActiveTab(layout, focusedId, tabId));
    if (tabId.startsWith('file:') || isTurnDiffModelKey(tabId) || isBrowserTabModelKey(tabId)) {
      // Focusing an editor file tab collapses the expanded chat overlay so the
      // selected file is actually visible.
      this.chatExpanded.set(false);
    }
  }

  protected onFileTabContextMenuItemMousedown(event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
  }

  protected async onFileTabContextMenuClose(): Promise<void> {
    const tabId = this.fileTabContextMenuTabId();
    const slotId = this.fileTabContextMenuSlotId() ?? undefined;
    this.closeFileTabContextMenu();
    if (tabId) {
      await this.tryCloseFileTabById(tabId, slotId);
    }
  }

  protected onFileTabContextMenuUnloadBrowserTab(): void {
    const tabId = this.fileTabContextMenuTabId();
    this.closeFileTabContextMenu();
    if (tabId && isBrowserTabModelKey(tabId)) {
      this.browserTabs.unloadTab(tabId.slice('browser:'.length));
    }
  }

  protected async onFileTabContextMenuCloseAll(): Promise<void> {
    const tabId = this.fileTabContextMenuTabId();
    const slotId = this.fileTabContextMenuSlotId() ?? undefined;
    const tabs = this.fileTabContextMenuTabs();
    this.closeFileTabContextMenu();
    if (!tabId) {
      return;
    }
    const tabIds = [...allFileTabIds(tabs)].reverse();
    await this.closeFileTabsInOrder(tabIds, slotId);
  }

  protected async onFileTabContextMenuCloseLeft(): Promise<void> {
    const tabId = this.fileTabContextMenuTabId();
    const slotId = this.fileTabContextMenuSlotId() ?? undefined;
    const tabs = this.fileTabContextMenuTabs();
    this.closeFileTabContextMenu();
    if (!tabId) {
      return;
    }
    const tabIds = [...fileTabIdsToLeft(tabs, tabId)].reverse();
    await this.closeFileTabsInOrder(tabIds, slotId);
  }

  protected async onFileTabContextMenuCloseRight(): Promise<void> {
    const tabId = this.fileTabContextMenuTabId();
    const slotId = this.fileTabContextMenuSlotId() ?? undefined;
    const tabs = this.fileTabContextMenuTabs();
    this.closeFileTabContextMenu();
    if (!tabId) {
      return;
    }
    const tabIds = [...fileTabIdsToRight(tabs, tabId)].reverse();
    await this.closeFileTabsInOrder(tabIds, slotId);
  }

  @HostListener('document:click', ['$event'])
  onDocumentClick(ev: MouseEvent): void {
    const path = ev.composedPath();
    if (this.fileTabContextMenuVisible()) {
      const insideFileTab = path.some(
        (n) => n instanceof HTMLElement && n.classList.contains('file-tab-context-menu'),
      );
      if (!insideFileTab) {
        this.closeFileTabContextMenu();
      }
    }
    if (this.chromeMenu()) {
      const insideChrome = path.some(
        (n) =>
          n instanceof HTMLElement &&
          (n.classList.contains('chrome-dropdown-menu') || n.classList.contains('chrome-menu-btn')),
      );
      if (!insideChrome) {
        this.closeChromeMenu();
      }
    }
  }

  @HostListener('document:keydown.escape')
  onEscapeCloseMenus(): void {
    if (this.fileTabContextMenuVisible()) {
      this.closeFileTabContextMenu();
    }
    if (this.chromeMenu()) {
      this.closeChromeMenu();
    }
  }

  /** Main stole Ctrl/Cmd+F from Chromium — open Monaco find when a file editor is on stage. */
  private onEditorFindRequested(): void {
    const tabId = this.activeMainTabId();
    if (isBrowserTabModelKey(tabId) && !this.chatShownExpanded()) {
      const views = this.browserViews?.toArray() ?? [];
      (views.find((v) => v.focused() && v.visible()) ?? views.find((v) => v.visible()))?.openFind();
      return;
    }
    if (!tabId?.startsWith('file:') || this.activeFileIsImage() || this.chatShownExpanded()) {
      return;
    }
    this.focusedWorkspaceMonaco()?.openFindWidget();
  }

  protected onWorkspaceFileOpen(payload: { absolutePath: string }): void {
    const root = this.currentWorkspacePath().trim();
    if (!root) {
      return;
    }
    const rel = workspaceRelativePathIfUnderRoot(root, payload.absolutePath);
    if (rel === null || rel === '') {
      return;
    }
    this.openOrFocusFileTab(rel);
  }

  /** Add a file or folder (from the tree context menu or a drop) to the chat reference bar. */
  protected async addChatContextPath(absolutePath: string, isDirectory?: boolean): Promise<void> {
    const root = this.currentWorkspacePath().trim();
    if (!root) {
      return;
    }
    const relRaw = workspaceRelativePathIfUnderRoot(root, absolutePath);
    if (relRaw === null) {
      return;
    }
    let isDir = isDirectory;
    if (isDir === undefined) {
      isDir = await this.electron.workspacePathIsDirectory(absolutePath);
    }
    const relativePath = relRaw === '' ? '.' : relRaw;
    const name =
      relativePath === '.'
        ? (normalizePathSlashes(root).split('/').filter(Boolean).pop() ?? 'workspace')
        : (relativePath.split('/').filter(Boolean).pop() ?? relativePath);
    let kind: ChatContextFile['kind'];
    if (isDir) {
      kind = 'folder';
    } else if (isImagePath(relativePath)) {
      kind = 'image';
    } else {
      kind = 'file';
    }
    const entry: ChatContextFile = {
      absolutePath,
      relativePath,
      name,
      kind,
      source: 'tree',
    };
    this.chatContextFiles.update((files) => {
      if (files.some((f) => chatContextFileKey(f) === chatContextFileKey(entry))) {
        return files;
      }
      return [...files, entry];
    });
  }

  /** @deprecated Use {@link addChatContextPath}. */
  protected addChatContextFile(absolutePath: string): void {
    void this.addChatContextPath(absolutePath);
  }

  protected onEditorSelectionChange(payload: EditorSelectionPayload | null): void {
    if (!payload) {
      this.editorSelectionChip.set(null);
      return;
    }
    const chip = chatContextFileFromEditorSelection(payload, false);
    const pinned = this.chatContextFiles();
    if (pinned.some((f) => chatContextFilesEqual(f, chip))) {
      this.editorSelectionChip.set(null);
      return;
    }
    this.editorSelectionChip.set(chip);
  }

  protected onTogglePinChatContextFile(file: ChatContextFile): void {
    if (file.source !== 'editor' || !file.lineRange) {
      return;
    }
    const key = chatContextFileKey(file);
    const ephemeral = this.editorSelectionChip();
    if (ephemeral && chatContextFileKey(ephemeral) === key && !file.pinned) {
      this.chatContextFiles.update((files) => {
        if (files.some((f) => chatContextFileKey(f) === key)) {
          return files;
        }
        return [...files, { ...ephemeral, pinned: true }];
      });
      this.editorSelectionChip.set(null);
      return;
    }
    if (file.pinned) {
      this.chatContextFiles.update((files) =>
        files.filter((f) => chatContextFileKey(f) !== key),
      );
      return;
    }
    this.chatContextFiles.update((files) =>
      files.map((f) => (chatContextFileKey(f) === key ? { ...f, pinned: true } : f)),
    );
  }

  protected onChatContextPathsDropped(dropped: readonly ChatContextDroppedPath[]): void {
    for (const { absolutePath, isDirectory } of dropped) {
      void this.addChatContextPath(absolutePath, isDirectory);
    }
  }

  protected removeChatContextFile(file: ChatContextFile): void {
    const key = chatContextFileKey(file);
    const ephemeral = this.editorSelectionChip();
    if (ephemeral && chatContextFileKey(ephemeral) === key) {
      this.editorSelectionChip.set(null);
      return;
    }
    this.chatContextFiles.update((files) => files.filter((f) => chatContextFileKey(f) !== key));
  }

  protected clearChatContextFiles(): void {
    this.chatContextFiles.set([]);
    this.editorSelectionChip.set(null);
  }

  protected fileTabIsUnsaved(modelKey: string): boolean {
    return this.monacoUnsavedPaths().has(modelKey);
  }

  protected fileTabIsDetached(modelKey: string): boolean {
    return this.monacoDetachedPaths().has(modelKey);
  }

  private async syncWorkspaceContext(workspacePath: string): Promise<void> {
    const convId = this.activeConversationId();
    if (!convId || !workspacePath) return;

    const syncToken = ++this.workspaceSyncToken;

    try {
      if (syncToken !== this.workspaceSyncToken || convId !== this.activeConversationId()) {
        return;
      }
      const ws = this.currentWorkspace();
      const pyId = (ws?.pythonInterpreterId ?? '').trim();
      await this.electron.setWorkspaceContext(convId, workspacePath, '', {
        workspaceId: this.currentWorkspaceId() ?? '',
        ...(pyId ? { pythonInterpreterId: pyId } : {}),
      });
    } catch (err) {
      console.error('[App] Failed to sync workspace context:', err);
    }
  }

  /** Unsaved-file and active-stream guards; aborts streams on confirm. Returns false to cancel leave. */
  private async prepareWorkspaceLeave(fromWorkspaceId: string | null): Promise<boolean> {
    const unsaved = [...this.monacoUnsavedPaths()];
    if (unsaved.length > 0) {
      const proceed = (await this.themedConfirm.open(unsavedWorkspaceSwitchPrompt(unsaved))) === 'confirm';
      if (!proceed) {
        return false;
      }
    }

    const pending = this.conversationSession.getPendingStreamIdsForWorkspace(fromWorkspaceId);
    if (pending.length > 0) {
      const proceed = (await this.themedConfirm.open(activeStreamWorkspaceSwitchPrompt(pending.length))) === 'confirm';
      if (!proceed) {
        return false;
      }
      await this.conversationSession.abortPendingStreamsForWorkspace(fromWorkspaceId);
    }

    return true;
  }

  protected toggleVoice(): void {
    const on = this.talkEnabled() && this.speechEnabled();
    const next = !on;
    this.talkEnabled.set(next);
    this.speechEnabled.set(next);
    if (next) {
      this.electron.claimVoice();
    }
  }

  protected onTalkRecordingBegan(): void {
    this.tts.onTalkRecordingBegan(this.talkEnabled(), this.speechEnabled());
  }

  protected onTalkCaptureFinished(event: { hadSpeech: boolean; userBargeIn: boolean }): void {
    this.tts.onTalkCaptureFinished(event, this.talkEnabled());
  }

  private async handleOpenWorkspace(workspacePath: string): Promise<void> {
    const normalizedPath = workspacePath.trim();
    if (!normalizedPath || this.sidecarLoading()) return;

    const existing = this.workspaces().find((workspace) => workspace.path === normalizedPath);
    if (existing) {
      await this.onWorkspaceChanged(existing.id);
      return;
    }

    const name = normalizedPath.split(/[\\/]/).pop() || 'Workspace';
    const trusted = await askWorkspaceTrust(this.themedConfirm, name, normalizedPath);
    await this.electron.addWorkspace(name, normalizedPath, { trusted });
    const config = await this.electron.loadConfig();
    this.workspaces.set(config.workspaces);
    const added = config.workspaces.find((workspace) => workspace.path === normalizedPath);
    if (added) {
      await this.onWorkspaceChanged(added.id);
    }
  }

  private async handleOpenConversation(conversationId: string): Promise<void> {
    const targetId = conversationId.trim();
    if (!targetId) return;

    if (this.activeConversationId() === targetId) {
      return;
    }

    await this.conversationSession.saveCurrentConversation();
    const skipTargetPython = this.pendingIds().has(targetId);
    const conv = await this.electron.readConversationFromDisk(targetId);

    const open = async (): Promise<void> => {
      await this.conversationSession.loadConversation(conv.id, conv.workspaceId, { skipPythonResync: skipTargetPython });
      this.chatHubView.set('activeChat');
    };
    if (conv.workspaceId === this.currentWorkspaceId()) {
      await open();
      return;
    }

    const canLeave = await this.prepareWorkspaceLeave(this.currentWorkspaceId());
    if (!canLeave) {
      return;
    }
    await this.persistOpenTabsNow(this.openTabsOwnedWorkspaceId, this.editorGrid(), this.focusedSlotId());
    await this.electron.setCurrentWorkspace(conv.workspaceId);
    const config = await this.electron.loadConfig();
    this.workspaces.set(config.workspaces);
    this.acknowledgeSessionWorkspace();
    // The chat still holds the workspace just left: cover it until the conversation loads.
    await this.conversationSession.whileWorkspaceLoads(async () => {
      this.currentWorkspaceId.set(config.currentWorkspaceId);
      const list = await this.electron.getConversations(conv.workspaceId);
      this.conversations.set(list);
      await open();
    });
  }

  protected onWindowMinimize(): void {
    this.electron.windowMinimize();
  }

  protected togglePinned(): void {
    this.pinned.set(!this.pinned());
  }

  protected onWindowToggleMaximize(): void {
    this.electron.windowToggleMaximize();
  }

  protected onWindowClose(): void {
    this.electron.windowClose();
  }

  /** A close attempt is waiting on the dialog below; a repeat attempt must not open a second one. */
  private confirmingAppClose = false;

  /**
   * The main process held a close (titlebar, File > Exit, Alt+F4) because agents are running:
   * ask, and answer either way so a declined close is not left pending.
   */
  private async confirmAppClose(runningAgents: number): Promise<void> {
    if (this.confirmingAppClose) {
      return;
    }
    this.confirmingAppClose = true;
    let proceed = false;
    try {
      proceed = (await this.themedConfirm.open(closeAppWithRunningAgentsPrompt(runningAgents))) === 'confirm';
    } finally {
      this.confirmingAppClose = false;
      this.electron.answerAppCloseConfirm(proceed);
    }
  }

  private currentTranscriptFallbackTokens(): number {
    return estimateTranscriptContextTokens({
      messages: this.messages(),
      streamingParts: this.streamingParts(),
    });
  }

  private setMeasuredPromptTokensForConversation(conversationId: string, tokens: number): void {
    if (!conversationId || tokens <= 0) {
      return;
    }
    this.measuredPromptTokensByConversation.update((prev) => ({
      ...prev,
      [conversationId]: Math.floor(tokens),
    }));
    if (conversationId === this.activeConversationId()) {
      const baseline = this.currentTranscriptFallbackTokens();
      this.measuredBaselineFallbackByConversation.update((prev) => ({
        ...prev,
        [conversationId]: baseline,
      }));
      return;
    }
    // Background conversation: only the active transcript signals are live here, so keep the
    // meter at the absolute measurement until this conversation is focused and remeasured.
    this.measuredBaselineFallbackByConversation.update((prev) => {
      if (!(conversationId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
  }

  private removeContextMetricsForConversation(conversationId: string): void {
    if (!conversationId) {
      return;
    }
    this.measuredPromptTokensByConversation.update((prev) => {
      if (!(conversationId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
    this.measuredBaselineFallbackByConversation.update((prev) => {
      if (!(conversationId in prev)) {
        return prev;
      }
      const next = { ...prev };
      delete next[conversationId];
      return next;
    });
  }
}
