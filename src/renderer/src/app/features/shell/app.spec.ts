import { importProvidersFrom } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { NgxSpinnerModule } from 'ngx-spinner';
import { afterAll, beforeAll, describe, it, expect, beforeEach, vi, type Mock, type MockInstance } from 'vitest';
import { lucideAppProviders } from '../../lucide-setup';
import { App } from './app';
import { ConversationSessionService } from './conversation-session.service';
import { WorkspaceMonacoComponent } from '../workspace/workspace-monaco/workspace-monaco';
import { WorkspaceMonacoModelStore } from '../workspace/workspace-monaco/workspace-monaco-model-store';
import {
  CONTEXT_CHAT_BLOCKED_PERCENT,
  estimateTranscriptContextTokens,
} from '../status/context-capacity/context-capacity.utils';

type DeleteConfirmHandler = (event: unknown, conversationId: string, payload: unknown) => void;

const COMPACTION_OFF = { contextCompression: { enabled: false, triggerRatio: 0.8, targetRatio: 0.5 } };

interface StubConversationFixture {
  id: string;
  title?: string;
  workspaceId?: string | null;
  messages?: Array<Record<string, unknown>>;
  /** Set by `load-conversation` when Python kept the conversation's checkpoint. */
  contextTokens?: number;
  /** The composer stored with the conversation. */
  composer?: Record<string, unknown>;
}

interface StubRefs {
  /** Captured `onMessageDeleteConfirm` callback so tests can simulate a backend delete-confirm event. */
  deleteConfirmHandler: DeleteConfirmHandler | null;
  /** Captured `onMessageTokenUsage` callback so tests can simulate backend token_usage events. */
  tokenUsageHandler: ((_event: unknown, conversationId: string, usage: unknown) => void) | null;
  /** Captured `onMessageContextCompressed` callback so tests can simulate a compaction. */
  contextCompressedHandler: ((_event: unknown, conversationId: string, payload: unknown) => void) | null;
  /** Captured `onMessageStatus` callback so tests can simulate backend status rows. */
  statusHandler: ((_event: unknown, conversationId: string, status: unknown) => void) | null;
  /** Captured `onConfigUpdated` callback so tests can simulate a main-process broadcast. */
  configUpdatedHandler: ((event: unknown, config: unknown) => void) | null;
  /** Captured `onMessageDone` callback so tests can end a turn. */
  messageDoneHandler: ((event: unknown, conversationId: string, outcome: string, editedFiles: unknown[], userMessageId: string) => void) | null;
  sendMessage: Mock;
  abortMessage: Mock;
  saveConversation: Mock;
  saveConfig: Mock;
  setConfirmMove: Mock;
  patchWorkspaceOpenTabs: Mock;
  loadedConfig: Record<string, unknown>;
}

/** Minimal `window.electronAPI` so `App.ngOnInit` does not reject (no real Electron in unit tests). */
function stubElectronApi(
  fixtures?: StubConversationFixture[],
  configOverrides?: Record<string, unknown>,
): StubRefs {
  const noop = (): void => {};
  const refs: StubRefs = {
    deleteConfirmHandler: null,
    tokenUsageHandler: null,
    contextCompressedHandler: null,
    statusHandler: null,
    configUpdatedHandler: null,
    messageDoneHandler: null,
    sendMessage: vi.fn(),
    abortMessage: vi.fn(async () => ({ ok: true })),
    saveConversation: vi.fn(async () => noop()),
    saveConfig: vi.fn(async (c: unknown) => c),
    setConfirmMove: vi.fn(async (enabled: boolean) => ({ ...defaultConfig, confirmMove: enabled !== false })),
    patchWorkspaceOpenTabs: vi.fn(async () => undefined),
    loadedConfig: {},
  };
  const defaultConfig = {
    currentWorkspaceId: null as string | null,
    lastActiveConversationByWorkspaceId: {} as Record<string, string>,
    workspaces: [] as { id: string; name: string; path: string }[],
    themeId: 'valkade-dark',
    activeLlmModelId: 'default-lmstudio',
    llmProviders: [
      {
        id: 'prov-test',
        name: 'OpenAI',
        provider: 'openai' as const,
        baseUrl: '',
        apiKey: '',
        models: [
          {
            id: 'default-openai',
            name: 'Default',
            model: 'gpt-4o-mini',
            contextWindowTokens: 128_000,
            reasoningEffort: '' as const,
            thinkingMode: 'default' as const,
            samplingPreset: 'provider-default' as const,
            architectureHint: 'auto' as const,
            temperature: 0,
            parallelToolCalls: false,
            optimizationPreset: 'generic' as const,
            maxOutputTokens: 0,
          },
        ],
      },
    ],
    audioTranscription: {
      provider: 'whisper',
      baseUrl: '',
      model: 'small',
      apiKey: '',
      ttsVoice: 'af_heart',
      ttsSpeechSpeed: 1,
    },
    workspaceTools: {
      editToolsMode: 'standard',
      maxFileReadLines: 400,
      maxSearchResults: 40,
      defaultWorkspaceEncoding: 'utf-8',
      defaultWorkspaceNewline: 'lf',
      allowStagingOverlayCommands: false,
      exposeAllWorkspaceFiles: false,
      allowWebAccess: false,
      searxngBaseUrl: '',
      extraUserPath: '',
      enableAgentFormatters: false,
    },
    contextCompression: {
      enabled: true,
      triggerRatio: 0.7,
      targetRatio: 0.55,
    },
    healthMonitor: {
      logLevel: 'info',
      metricsEnabled: false,
    },
    modelManager: {
      customModelsDir: 'C:\\models',
      huggingFaceToken: '',
    },
  };
  const now = new Date().toISOString();
  const conversationFixtures: StubConversationFixture[] = fixtures?.length
    ? fixtures
    : [{ id: 'test-conv', title: 'Test', workspaceId: null, messages: [] }];
  const conversationMetas = conversationFixtures.map((fixture) => ({
    id: fixture.id,
    title: fixture.title ?? fixture.id,
    createdAt: now,
    updatedAt: now,
    workspaceId: fixture.workspaceId ?? null,
    customTitle: false,
  }));
  const conversationById = new Map(
    conversationFixtures.map((fixture, index) => [
      fixture.id,
      {
        ...conversationMetas[index],
        messages: fixture.messages ?? [],
        themeId: 'valkade-dark',
        ...(fixture.contextTokens ? { contextTokens: fixture.contextTokens } : {}),
        ...(fixture.composer ? { composer: fixture.composer } : {}),
      },
    ]),
  );
  const fallbackConv = {
    ...conversationMetas[0],
    messages: conversationFixtures[0]?.messages ?? [],
    themeId: 'valkade-dark',
  };
  const loadedConfig = { ...defaultConfig, ...configOverrides };
  refs.loadedConfig = loadedConfig;
  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    onMessageChunk: noop,
    onMessageToolReadChunk: noop,
    onMessageClearPrimaryStream: noop,
    onMessagePromotePrimaryToNudge: noop,
    onMessageDone: (cb: NonNullable<StubRefs['messageDoneHandler']>) => {
      refs.messageDoneHandler = cb;
    },
    sendMessage: (...args: unknown[]) => refs.sendMessage(...args),
    abortMessage: (conversationId: string) => refs.abortMessage(conversationId),
    onMessageTokenUsage: (cb: (_event: unknown, conversationId: string, usage: unknown) => void) => {
      refs.tokenUsageHandler = cb;
    },
    onMessageContextCompressed: (cb: (_event: unknown, conversationId: string, payload: unknown) => void) => {
      refs.contextCompressedHandler = cb;
    },
    onMessageStatus: (cb: (_event: unknown, conversationId: string, status: unknown) => void) => {
      refs.statusHandler = cb;
    },
    onConfigUpdated: (cb: (event: unknown, config: unknown) => void) => {
      refs.configUpdatedHandler = cb;
    },
    onSettingsWindowVisibilityChanged: noop,
    onSettingsSelectTab: noop,
    notifySettingsWindowReady: noop,
    onActiveConversationChanged: noop,
    onConversationWorkspaceChanged: noop,
    onWorkspaceChanged: noop,
    onWorkspaceFilesChanged: noop,
    onOpenWorkspace: noop,
    onOpenConversation: noop,
    onScriptOutput: noop,
    onScriptComplete: noop,
    onWorkspacePtyData: noop,
    onWorkspacePtyExit: noop,
    onWorkspacePtyCwd: noop,
    workspacePtySpawn: async (_workspaceRoot: string, _cwd: string, _cols: number, _rows: number) => ({
      success: false as const,
      error: 'stub',
    }),
    workspacePtyWrite: () => {},
    workspacePtyResize: async () => ({ success: false }),
    workspacePtyKill: async () => ({ success: false }),
    workspacePtyKillAll: async () => ({ success: true }),
    onReady: noop,
    setAlwaysOnTop: noop,
    loadConfig: async () => ({ ...loadedConfig }),
    saveConfig: refs.saveConfig,
    setConfirmMove: refs.setConfirmMove,
    modelManagerListCustomModels: async () => ({ ok: true, models: [] }),
    setLastActiveConversation: async (_workspaceKey: string, _conversationId: string) => ({ ...defaultConfig }),
    patchWorkspaceMonacoScroll: async () => {},
    patchWorkspaceOpenTabs: refs.patchWorkspaceOpenTabs,
    setActiveLlmModel: async (_modelId: string) => ({ ...defaultConfig }),
    selectLlmSourceModel: async () => ({ ...defaultConfig }),
    updateConversationComposer: async () => true,
    patchHealthMonitor: async (patch: { logLevel?: string; metricsEnabled?: boolean }) => ({
      ...defaultConfig,
      healthMonitor: { ...defaultConfig.healthMonitor, ...patch },
    }),
    getConversations: async () => conversationMetas,
    readConversationFromDisk: async (id: string) => conversationById.get(id) ?? fallbackConv,
    loadConversation: async (id: string) => conversationById.get(id) ?? fallbackConv,
    saveConversation: refs.saveConversation,
    onMessageDeleteConfirm: (cb: DeleteConfirmHandler) => {
      refs.deleteConfirmHandler = cb;
    },
    maybeAutoTitleConversation: async () => ({ ok: false as const, reason: 'not_due' as const }),
    setWorkspaceContext: async () => noop(),
    listPythonInterpreters: async () => ({
      ok: true as const,
      interpreters: [],
      activeInterpreterId: null as string | null,
    }),
    applyWorkspacePythonInterpreter: async () => ({ ok: true as const }),
    ensureWorkspaceSystemPrompt: async () => ({
      ok: true as const,
      absolutePath: '/tmp/ws/.clara/system-prompt.md',
      relativePath: '.clara/system-prompt.md',
    }),
    syncAutoApplyMode: async () => ({ ok: true }),
    syncAdminElevation: async () => ({ ok: true }),
    startTtsStream: async () => ({ ok: true }),
    registerTtsStreamUrl: async () => ({ url: '' }),
    onTtsStreamPacket: noop,
    abortTtsStream: async () => ({ ok: true }),
    openSettingsWindow: () => {},
    openDocumentation: () => {},
    openHealthWindow: () => {},
    openDependenciesWindow: noop,
    openUpdaterWindow: noop,
    updaterListReleases: async () => ({ ok: true, currentVersion: '', releases: [] }),
    windowMinimize: noop,
    windowToggleMaximize: noop,
    windowClose: noop,
    appQuit: noop,
    windowIsMaximized: async () => false,
    onWindowMaximizedChanged: noop,
    onEditorFindRequested: noop,
    onMenuFileCommand: noop,
    lmStudioListModels: async () => ({ ok: false, error: 'stub' }),
    lmStudioLoadModel: async () => ({ ok: false, error: 'stub' }),
    lmStudioUnloadModel: async () => ({ ok: false, error: 'stub' }),
    setCurrentWorkspace: async () => {},
    getWorkspaceMonacoUnsavedPaths: async () => [],
    reportWorkspaceMonacoUnsavedPaths: noop,
    readWorkspaceFile: async () => ({ ok: false as const, error: 'stub' }),
  };
  return refs;
}

describe('App', () => {
  let refs: StubRefs;
  let monacoLoad: MockInstance;

  // Monaco loads slower than these tests run, and workers stay up across spec files (`isolate: false`). Its import
  // would still be going when the worker closes, which vitest reports as an unhandled error that fails the run.
  beforeAll(() => {
    const prototype = WorkspaceMonacoComponent.prototype as unknown as { bootstrapEditor(): Promise<void> };
    monacoLoad = vi.spyOn(prototype, 'bootstrapEditor').mockResolvedValue();
  });

  afterAll(() => {
    monacoLoad.mockRestore();
  });

  beforeEach(async () => {
    refs = stubElectronApi();
    await TestBed.configureTestingModule({
      imports: [App],
      providers: [provideNoopAnimations(), importProvidersFrom(NgxSpinnerModule), ...lucideAppProviders],
    }).compileComponents();
  });

  it('restores collapsed chat chrome from config and persists later toggles', async () => {
    refs = stubElectronApi(undefined, {
      chatSidebarCollapsed: true,
      chatExpandedToMainPanel: true,
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      chatCollapsed: { (): boolean; set: (value: boolean) => void };
      chatExpanded: { (): boolean; set: (value: boolean) => void };
    };
    expect(app.chatCollapsed()).toBe(true);
    expect(app.chatExpanded()).toBe(false);

    refs.saveConfig.mockClear();
    app.chatCollapsed.set(false);
    app.chatExpanded.set(true);
    await fixture.whenStable();

    expect(refs.saveConfig).toHaveBeenCalled();
    const saved = refs.saveConfig.mock.calls.at(-1)?.[0] as {
      chatSidebarCollapsed?: boolean;
      chatExpandedToMainPanel?: boolean;
    };
    expect(saved.chatSidebarCollapsed).toBe(false);
    expect(saved.chatExpandedToMainPanel).toBe(true);
  });

  describe('title-bar version button', () => {
    /** An installable release as main lists it. */
    function release(version: string) {
      return {
        version,
        tag: `v${version}`,
        name: `v${version}`,
        notes: '',
        prerelease: false,
        publishedAt: null,
        htmlUrl: '',
        installer: { fileName: `ClaraCoder-${version}.exe`, size: 1 },
      };
    }

    /** Runs the app at v0.2.0 against a release feed listing `versions`. */
    async function renderWithReleases(versions: string[]) {
      const openUpdaterWindow = vi.fn();
      Object.assign(window.electronAPI as object, {
        appVersion: async () => '0.2.0',
        openUpdaterWindow,
        updaterListReleases: async () => ({ ok: true, currentVersion: '0.2.0', releases: versions.map(release) }),
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      await new Promise<void>((resolve) => setTimeout(resolve));
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      return { host, openUpdaterWindow, version: host.querySelector<HTMLButtonElement>('button.chrome-version') };
    }

    it('replaces the Update button and opens the Updates window', async () => {
      const { host, openUpdaterWindow, version } = await renderWithReleases(['0.1.0', '0.2.0']);
      expect(host.querySelector('.chrome-update-btn')).toBeNull();
      expect(version?.textContent?.trim()).toBe('v0.2.0');
      expect(version?.classList.contains('chrome-menu-btn--attention')).toBe(false);
      expect(version?.querySelector('.chrome-version-alert')).toBeNull();
      expect(version?.getAttribute('title')).toBe('Open Updates');

      version?.click();
      expect(openUpdaterWindow).toHaveBeenCalledTimes(1);
    });

    it('shows "!" when a newer installable release exists', async () => {
      const { openUpdaterWindow, version } = await renderWithReleases(['0.2.0', '0.3.0']);
      expect(version?.classList.contains('chrome-menu-btn--attention')).toBe(true);
      expect(version?.querySelector('.chrome-version-alert')?.textContent).toBe('!');
      expect(version?.getAttribute('title')).toBe('Update available: v0.3.0 — open Updates');
      // The visible version stays the accessible name; the tooltip is its description.
      expect(version?.hasAttribute('aria-label')).toBe(false);
      expect(version?.querySelector('.chrome-version-alert')?.getAttribute('aria-hidden')).toBe('true');

      version?.click();
      expect(openUpdaterWindow).toHaveBeenCalledTimes(1);
    });
  });

  describe('while the sidecar starts', () => {
    const workspaces = [
      { id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'ws-b', name: 'B', path: 'C:/tmp/b', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    type GatedApp = {
      currentWorkspaceId: { (): string | null };
      onWorkspaceChanged(id: string | null): Promise<void>;
    };

    /** Reports `starting` until the returned function pushes another state, as the main process does. */
    function stubSidecarStarting(): (state: string) => void {
      let handler: ((event: unknown, state: string) => void) | null = null;
      Object.assign(window.electronAPI as object, {
        sidecarStartupState: async () => 'starting',
        onSidecarStartupState: (cb: (event: unknown, state: string) => void) => {
          handler = cb;
        },
        offSidecarStartupState: () => undefined,
      });
      return (state) => handler?.(null, state);
    }

    it('does not open a workspace until the sidecar is ready', async () => {
      refs = stubElectronApi(undefined, { workspaces });
      const push = stubSidecarStarting();
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as GatedApp;

      await app.onWorkspaceChanged('ws-a');
      expect(app.currentWorkspaceId()).toBeNull();

      push('ready');
      await app.onWorkspaceChanged('ws-a');
      expect(app.currentWorkspaceId()).toBe('ws-a');
    });

    it('still closes the open workspace', async () => {
      refs = stubElectronApi(undefined, { currentWorkspaceId: 'ws-b', workspaces });
      stubSidecarStarting();
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as GatedApp;

      await app.onWorkspaceChanged(null);
      expect(app.currentWorkspaceId()).toBeNull();
    });

    it('does not start a conversation from File > New Agent until the sidecar is ready', async () => {
      refs = stubElectronApi(undefined, { currentWorkspaceId: 'ws-b', workspaces });
      const push = stubSidecarStarting();
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const onNewConversation = vi.fn();
      const app = fixture.componentInstance as unknown as {
        onMenuFileCommand(command: { action: string }): void;
        onChromeNewAgent(): void;
        onNewConversation: typeof onNewConversation;
      };
      app.onNewConversation = onNewConversation;

      app.onMenuFileCommand({ action: 'new-agent' });
      app.onChromeNewAgent();
      expect(onNewConversation).not.toHaveBeenCalled();

      push('ready');
      app.onMenuFileCommand({ action: 'new-agent' });
      app.onChromeNewAgent();
      expect(onNewConversation).toHaveBeenCalledTimes(2);
    });

    it('covers the chat panel of an open workspace until the sidecar is ready', async () => {
      refs = stubElectronApi(undefined, { currentWorkspaceId: 'ws-b', workspaces });
      const push = stubSidecarStarting();
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const host = fixture.nativeElement as HTMLElement;

      expect(host.querySelector('.chat-hub__body-wrap--loading')).toBeTruthy();
      expect(host.querySelector('.chat-hub__loading-text')?.textContent).toContain('Starting backend');
      expect(host.querySelector('.chat-hub__loading-overlay app-grid-spinner')).toBeTruthy();
      expect(host.querySelector('.chat-hub__body')?.hasAttribute('inert')).toBe(true);
      expect((host.querySelector('.chat-hub__new-conv') as HTMLButtonElement).disabled).toBe(true);

      push('ready');
      await fixture.whenStable();

      expect(host.querySelector('.chat-hub__body-wrap--loading')).toBeNull();
      expect(host.querySelector('.chat-hub__loading-overlay')).toBeNull();
      expect(host.querySelector('.chat-hub__body')?.hasAttribute('inert')).toBe(false);
    });
  });

  describe('sending while Claude Code waits for background tasks', () => {
    it('restores queued attachments and preserves the current draft when editing a queued message', async () => {
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as {
        composerDraft: { (): string; set(value: string): void };
        composerContextFiles: () => unknown[];
      };
      const session = TestBed.inject(ConversationSessionService);
      session.activeConversationId.set('bg-conv');
      const file = { absolutePath: '/ws/log.txt', relativePath: 'log.txt', name: 'log.txt', kind: 'file' as const };
      session.queueMessage('bg-conv', 'Check the log', [file]);
      app.composerDraft.set('half typed');
      session.editQueuedMessage('bg-conv');
      expect(app.composerDraft()).toBe('Check the log\n\nhalf typed');
      expect(app.composerContextFiles()).toEqual([file]);
      expect(session.queuedMessages().has('bg-conv')).toBe(false);
    });

    it('queues the message instead of interrupting, and sends it when the turn ends', async () => {
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance;
      const session = TestBed.inject(ConversationSessionService);
      session.activeConversationId.set('bg-conv');
      session.addPending('bg-conv');
      session.backgroundWaitingIds.set(new Set(['bg-conv']));

      await app.onComposerMessageSent('Also add tests');
      expect(session.queuedMessages().get('bg-conv')?.text).toBe('Also add tests');
      expect(refs.abortMessage).not.toHaveBeenCalled();
      expect(refs.sendMessage).not.toHaveBeenCalled();
      expect(session.drainingConversationIds().has('bg-conv')).toBe(false);

      const send = vi.spyOn(app, 'onMessageSent').mockResolvedValue();
      refs.messageDoneHandler!({}, 'bg-conv', 'completed', [], '');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(send).toHaveBeenCalledWith('Also add tests', { attachments: [] });
      expect(session.queuedMessages().has('bg-conv')).toBe(false);
    });

    it('puts the queued message back in the composer when the user stops the turn', async () => {
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as { composerDraft: () => string; onComposerMessageSent(t: string): Promise<void> };
      const session = TestBed.inject(ConversationSessionService);
      session.activeConversationId.set('bg-conv');
      session.addPending('bg-conv');
      session.backgroundWaitingIds.set(new Set(['bg-conv']));
      await app.onComposerMessageSent('Also add tests');

      refs.messageDoneHandler!({}, 'bg-conv', 'aborted', [], '');
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(app.composerDraft()).toBe('Also add tests');
      expect(session.queuedMessages().has('bg-conv')).toBe(false);
      expect(refs.sendMessage).not.toHaveBeenCalled();
    });
  });

  describe('closing the app while an agent is running', () => {
    type Ask = (event: unknown, request: { runningAgents: number }) => void;

    /** Mounts the app with the close-confirm IPC stubbed; `ask` is the main process holding a close. */
    async function mount(): Promise<{ ask: Ask; answer: Mock; open: Mock }> {
      refs = stubElectronApi();
      let ask: Ask = () => undefined;
      const answer = vi.fn();
      Object.assign(window.electronAPI as object, {
        onAppCloseConfirmRequest: (cb: Ask) => {
          ask = cb;
        },
        answerAppCloseConfirm: answer,
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as { themedConfirm: { open: Mock } };
      const open = vi.fn(async () => 'cancel');
      app.themedConfirm.open = open;
      return { ask: (event, request) => ask(event, request), answer, open };
    }

    it('asks before closing and tells the main process to go ahead on confirm', async () => {
      const { ask, answer, open } = await mount();
      open.mockResolvedValue('confirm');

      ask(null, { runningAgents: 1 });
      await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(true));
      expect(open.mock.calls[0]![0]).toMatchObject({
        title: 'Agent still running',
        message: 'An agent is still working. Close ValkAde and stop it?',
        confirmText: 'Close and stop',
      });
    });

    it('keeps the app open when the user declines, and names how many agents would stop', async () => {
      const { ask, answer, open } = await mount();

      ask(null, { runningAgents: 3 });
      await vi.waitFor(() => expect(answer).toHaveBeenCalledWith(false));
      expect((open.mock.calls[0]![0] as { message: string }).message).toContain('3 agents are still working');
    });

    it('shows one dialog when a second close attempt arrives while it is open', async () => {
      const { ask, answer, open } = await mount();
      let choose!: (result: string) => void;
      open.mockImplementation(() => new Promise<string>((resolve) => (choose = resolve)));

      ask(null, { runningAgents: 1 });
      ask(null, { runningAgents: 1 });
      expect(open).toHaveBeenCalledTimes(1);
      choose('confirm');
      await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
    });
  });

  describe('while a workspace loads its conversation', () => {
    const workspaces = [
      { id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'ws-b', name: 'B', path: 'C:/tmp/b', createdAt: '2026-01-01T00:00:00.000Z' },
    ];

    it('hides the chat of the workspace just left behind the loading spinner', async () => {
      refs = stubElectronApi(
        [{ id: 'conv-a', title: 'From workspace A', workspaceId: 'ws-a', messages: [{ role: 'user', text: 'old prompt' }] }],
        { currentWorkspaceId: 'ws-a', workspaces },
      );
      const api = window.electronAPI as unknown as { loadConversation: (...args: unknown[]) => Promise<unknown> };
      const loadConversation = api.loadConversation;
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const host = fixture.nativeElement as HTMLElement;
      // The startup load of workspace A counts too: wait for its conversation to be on screen.
      await vi.waitFor(() => {
        fixture.detectChanges();
        expect(host.querySelector('.chat-hub__body-wrap--switching')).toBeNull();
      });
      expect(host.querySelector('.chat-hub__body')?.textContent).toContain('From workspace A');

      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      api.loadConversation = async (...args) => {
        await gate;
        return loadConversation(...args);
      };
      const app = fixture.componentInstance as unknown as {
        currentWorkspaceId: { (): string | null };
        onWorkspaceChanged(id: string | null): Promise<void>;
      };
      const switching = app.onWorkspaceChanged('ws-b');
      await vi.waitFor(() => expect(app.currentWorkspaceId()).toBe('ws-b'));
      fixture.detectChanges();

      expect(host.querySelector('.chat-hub__body-wrap--switching')).toBeTruthy();
      expect(host.querySelector('.chat-hub__loading-overlay app-grid-spinner')).toBeTruthy();
      expect(host.querySelector('.chat-hub__loading-text')?.textContent).toContain('Loading conversation');
      expect(host.querySelector('.chat-hub__body')?.hasAttribute('inert')).toBe(true);
      // With no editor tab the chat is expanded into the main panel: that copy is hidden too.
      expect(host.querySelector('.chat-area__chat-expanded-overlay--switching')).toBeTruthy();
      expect(host.querySelector('.chat-area__new-conv-loading-text')?.textContent).toContain('Loading conversation');

      release();
      await switching;
      await fixture.whenStable();
      fixture.detectChanges();

      expect(host.querySelector('.chat-hub__body-wrap--switching')).toBeNull();
      expect(host.querySelector('.chat-hub__loading-overlay')).toBeNull();
      expect(host.querySelector('.chat-area__chat-expanded-overlay--switching')).toBeNull();
      expect(host.querySelector('.chat-hub__body')?.hasAttribute('inert')).toBe(false);
    });
  });

  describe('chat locked into the main panel with no editor tab', () => {
    const workspaces = [
      { id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'ws-b', name: 'B', path: 'C:/tmp/b', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    const tabsForA = {
      'ws-a': {
        tabs: [{ relativePath: 'src/foo.ts', outsideWorkspace: false }],
        activeTabId: 'file:rel:src/foo.ts',
      },
    };
    type ChatApp = {
      chatExpanded: { (): boolean; set: (value: boolean) => void };
      chatShownExpanded: () => boolean;
      chatExpandLocked: () => boolean;
      mainStageShowsEmptyState: () => boolean;
      currentWorkspaceId: { (): string | null; set: (id: string | null) => void };
    };
    const savedExpanded = () =>
      refs.saveConfig.mock.calls.map(
        (call) => (call[0] as { chatExpandedToMainPanel?: boolean }).chatExpandedToMainPanel,
      );

    it('fills the main panel with the chat and hides the expand toggle', async () => {
      refs = stubElectronApi(undefined, { currentWorkspaceId: 'ws-b', workspaces });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      fixture.detectChanges();
      const app = fixture.componentInstance as unknown as ChatApp;
      const host = fixture.nativeElement as HTMLElement;
      expect(app.chatExpandLocked()).toBe(true);
      expect(app.chatShownExpanded()).toBe(true);
      expect(app.mainStageShowsEmptyState()).toBe(false);
      expect(host.querySelector('.chat-area__chat-expanded-overlay')).toBeTruthy();
      expect(host.querySelector('.chat-hub__expand')).toBeNull();
    });

    it('keeps the chat in the main panel when the sidebar is collapsed', async () => {
      refs = stubElectronApi(undefined, {
        currentWorkspaceId: 'ws-b',
        workspaces,
        chatSidebarCollapsed: true,
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      expect((fixture.componentInstance as unknown as ChatApp).chatShownExpanded()).toBe(true);
    });

    it('keeps the chat in the sidebar, with the toggle, when tabs are restored', async () => {
      refs = stubElectronApi(undefined, {
        currentWorkspaceId: 'ws-a',
        workspaces,
        workspaceOpenTabsByWorkspaceId: tabsForA,
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      fixture.detectChanges();
      const app = fixture.componentInstance as unknown as ChatApp;
      expect(app.chatExpandLocked()).toBe(false);
      expect(app.chatShownExpanded()).toBe(false);
      expect((fixture.nativeElement as HTMLElement).querySelector('.chat-hub__expand')).toBeTruthy();
    });

    it('follows workspace switches, and un-expanding can not take the chat out', async () => {
      refs = stubElectronApi(undefined, {
        currentWorkspaceId: 'ws-a',
        workspaces,
        workspaceOpenTabsByWorkspaceId: tabsForA,
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as ChatApp;

      app.currentWorkspaceId.set('ws-b');
      await fixture.whenStable();
      expect(app.chatShownExpanded()).toBe(true);

      app.chatExpanded.set(false);
      await fixture.whenStable();
      expect(app.chatShownExpanded()).toBe(true);

      app.currentWorkspaceId.set('ws-a');
      await fixture.whenStable();
      // Restored tabs are visible: the chat goes back to the sidebar.
      expect(app.chatShownExpanded()).toBe(false);
    });

    it('never saves the forced expand, but saves a manual one', async () => {
      refs = stubElectronApi(undefined, { currentWorkspaceId: 'ws-b', workspaces });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as ChatApp;
      expect(app.chatShownExpanded()).toBe(true);
      expect(app.chatExpanded()).toBe(false);
      expect(savedExpanded()).not.toContain(true);

      app.chatExpanded.set(true);
      await fixture.whenStable();
      expect(savedExpanded().at(-1)).toBe(true);
    });

    it('keeps a saved manual expand when the last tab closes', async () => {
      refs = stubElectronApi(undefined, {
        currentWorkspaceId: 'ws-a',
        workspaces,
        workspaceOpenTabsByWorkspaceId: tabsForA,
        chatExpandedToMainPanel: true,
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as ChatApp;
      expect(app.chatExpanded()).toBe(true);

      refs.saveConfig.mockClear();
      app.currentWorkspaceId.set('ws-b');
      await fixture.whenStable();
      expect(app.chatExpanded()).toBe(true);
      expect(savedExpanded()).not.toContain(false);
    });

    it('shows the home page once the workspace closes, then the tabs of the next one', async () => {
      refs = stubElectronApi(undefined, {
        currentWorkspaceId: 'ws-b',
        workspaces,
        workspaceOpenTabsByWorkspaceId: tabsForA,
      });
      const fixture = TestBed.createComponent(App);
      await fixture.whenStable();
      const app = fixture.componentInstance as unknown as ChatApp;
      expect(app.chatShownExpanded()).toBe(true);

      app.currentWorkspaceId.set(null);
      await fixture.whenStable();
      expect(app.chatShownExpanded()).toBe(false);
      expect(app.mainStageShowsEmptyState()).toBe(true);

      app.currentWorkspaceId.set('ws-a');
      await fixture.whenStable();
      expect(app.chatShownExpanded()).toBe(false);
    });
  });

  it('stays on the home screen when defaultHomePageOnStart is set', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      defaultHomePageOnStart: true,
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [{ relativePath: 'src/foo.ts', outsideWorkspace: false }],
          activeTabId: 'file:rel:src/foo.ts',
        },
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();

    const app = fixture.componentInstance as unknown as {
      currentWorkspaceId: () => string | null;
      defaultHomePageOnStart: () => boolean;
      fileTabs: () => Array<{ relativePath?: string }>;
    };
    expect(app.currentWorkspaceId()).toBeNull();
    expect(app.defaultHomePageOnStart()).toBe(true);
    expect(app.fileTabs()).toEqual([]);
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.app-content--no-workspace')).toBeTruthy();
    expect(compiled.querySelector('.home')).toBeTruthy();
    const checkbox = compiled.querySelector('.home__default input') as HTMLInputElement | null;
    expect(checkbox?.checked).toBe(true);
  });

  it('persists the default Home page checkbox from the welcome intro', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: null,
      defaultHomePageOnStart: false,
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();

    const checkbox = (fixture.nativeElement as HTMLElement).querySelector(
      '.home__default input',
    ) as HTMLInputElement | null;
    expect(checkbox).toBeTruthy();
    refs.saveConfig.mockClear();
    checkbox!.checked = true;
    checkbox!.dispatchEvent(new Event('change'));
    await fixture.whenStable();

    expect(refs.saveConfig).toHaveBeenCalled();
    const saved = refs.saveConfig.mock.calls.at(-1)?.[0] as { defaultHomePageOnStart?: boolean };
    expect(saved.defaultHomePageOnStart).toBe(true);
  });

  it('persists "Don\'t ask again" through the targeted confirm-move IPC', async () => {
    refs = stubElectronApi(undefined, { confirmMove: true });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      onMoveConfirmDisabled: () => Promise<void>;
      appConfig: () => { confirmMove?: boolean } | null;
    };
    refs.saveConfig.mockClear();
    await app.onMoveConfirmDisabled();

    // A whole-config save here would revert anything another window saved after this snapshot.
    expect(refs.saveConfig).not.toHaveBeenCalled();
    expect(refs.setConfirmMove).toHaveBeenCalledWith(false);
    expect(app.appConfig()?.confirmMove).toBe(false);
  });

  it('skips the confirm-move write when the prompt is already off', async () => {
    refs = stubElectronApi(undefined, { confirmMove: false });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as { onMoveConfirmDisabled: () => Promise<void> };
    await app.onMoveConfirmDisabled();

    expect(refs.setConfirmMove).not.toHaveBeenCalled();
  });

  it('does not restore the last workspace from a config broadcast after a home-on-start launch', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      defaultHomePageOnStart: true,
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      currentWorkspaceId: () => string | null;
    };
    expect(app.currentWorkspaceId()).toBeNull();

    refs.configUpdatedHandler?.({}, {
      ...refs.loadedConfig,
      currentWorkspaceId: 'ws-a',
      defaultHomePageOnStart: true,
    });
    await fixture.whenStable();
    expect(app.currentWorkspaceId()).toBeNull();
  });

  it('restores open file tabs for the current workspace from config', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [
            { relativePath: 'src/foo.ts', outsideWorkspace: false },
            { relativePath: 'src/bar.ts', outsideWorkspace: false },
          ],
          activeTabId: 'file:rel:src/bar.ts',
        },
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      fileTabs: () => Array<{ relativePath?: string }>;
      activeMainTabId: () => string | null;
    };
    expect(app.fileTabs().map((t) => t.relativePath)).toEqual(['src/foo.ts', 'src/bar.ts']);
    expect(app.activeMainTabId()).toBe('file:rel:src/bar.ts');
  });

  it('restores a persisted editor-grid layout with the focused slot driving fileTabs', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [
            { relativePath: 'src/foo.ts', outsideWorkspace: false },
            { relativePath: 'src/bar.ts', outsideWorkspace: false },
          ],
          activeTabId: 'file:rel:src/bar.ts',
          layout: {
            columns: [
              { slots: [{ tabIds: ['file:rel:src/foo.ts'], activeTabId: 'file:rel:src/foo.ts' }], rowSizes: [1] },
              {
                slots: [{ tabIds: ['file:rel:src/bar.ts', 'file:rel:src/foo.ts'], activeTabId: 'file:rel:src/bar.ts' }],
                rowSizes: [1],
              },
            ],
            columnSizes: [0.5, 0.5],
            focused: [1, 0],
          },
        },
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();

    const app = fixture.componentInstance as unknown as {
      fileTabs: () => Array<{ relativePath?: string }>;
      activeMainTabId: () => string | null;
      allFileTabs: () => Array<{ relativePath?: string }>;
      editorGrid: () => { columns: Array<{ slots: unknown[] }> };
    };
    expect(app.editorGrid().columns).toHaveLength(2);
    // Focused slot is the right column; `fileTabs` reflects only that slot.
    expect(app.fileTabs().map((t) => t.relativePath)).toEqual(['src/bar.ts', 'src/foo.ts']);
    expect(app.activeMainTabId()).toBe('file:rel:src/bar.ts');
    // The same file is open in both slots but appears once in the flat union.
    expect(app.allFileTabs().map((t) => t.relativePath)).toEqual(['src/foo.ts', 'src/bar.ts']);

    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelectorAll('app-editor-grid-tab-strip')).toHaveLength(2);
    expect(compiled.querySelectorAll('.editor-grid__gutter--column')).toHaveLength(1);
  });

  it('holds a grid-wide model claim covering every open text tab across slots', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [
            { relativePath: 'src/foo.ts', outsideWorkspace: false },
            { relativePath: 'src/bar.ts', outsideWorkspace: false },
          ],
          activeTabId: 'file:rel:src/bar.ts',
          layout: {
            columns: [
              { slots: [{ tabIds: ['file:rel:src/foo.ts'], activeTabId: 'file:rel:src/foo.ts' }], rowSizes: [1] },
              {
                slots: [{ tabIds: ['file:rel:src/bar.ts', 'file:rel:src/foo.ts'], activeTabId: 'file:rel:src/bar.ts' }],
                rowSizes: [1],
              },
            ],
            columnSizes: [0.5, 0.5],
            focused: [1, 0],
          },
        },
      },
    });
    const store = TestBed.inject(WorkspaceMonacoModelStore);
    const claim = vi.spyOn(store, 'syncGridOpenFiles');
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();

    const last = claim.mock.calls.at(-1)?.[0] ?? [];
    expect(last.map((r) => r.modelKey).sort()).toEqual(['rel:src/bar.ts', 'rel:src/foo.ts']);
  });

  it('renders full file tab names without truncating labels', async () => {
    const longName = 'very-long-workspace-component-name-that-must-stay-visible.ts';
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [
            { relativePath: `src/${longName}`, outsideWorkspace: false },
            { relativePath: 'src/another-quite-long-file-name.spec.ts', outsideWorkspace: false },
          ],
          activeTabId: `file:rel:src/${longName}`,
        },
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    const labels = [...compiled.querySelectorAll('.chat-main-tab-label')].map((el) => el.textContent?.trim());
    expect(labels).toEqual([longName, 'another-quite-long-file-name.spec.ts']);
    expect(compiled.querySelector('.chat-area__tab-strip-tabs')).toBeTruthy();
  });

  it('keeps restored open tabs after a stale config-updated broadcast', async () => {
    const workspaces = [
      { id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' },
      { id: 'ws-b', name: 'B', path: 'C:/tmp/b', createdAt: '2026-01-01T00:00:00.000Z' },
    ];
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces,
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [{ relativePath: 'src/foo.ts', outsideWorkspace: false }],
          activeTabId: 'file:rel:src/foo.ts',
        },
      },
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      fileTabs: () => Array<{ relativePath?: string }>;
      currentWorkspaceId: { (): string | null; set: (id: string | null) => void };
    };
    expect(app.fileTabs().map((t) => t.relativePath)).toEqual(['src/foo.ts']);

    refs.configUpdatedHandler?.({}, {
      ...refs.loadedConfig,
      workspaceOpenTabsByWorkspaceId: {},
    });
    await fixture.whenStable();

    app.currentWorkspaceId.set('ws-b');
    await fixture.whenStable();
    expect(app.fileTabs()).toEqual([]);

    app.currentWorkspaceId.set('ws-a');
    await fixture.whenStable();
    expect(app.fileTabs().map((t) => t.relativePath)).toEqual(['src/foo.ts']);
  });

  it('retries open-tab persist after a failed patch', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
      workspaceOpenTabsByWorkspaceId: {
        'ws-a': {
          tabs: [{ relativePath: 'src/foo.ts', outsideWorkspace: false }],
          activeTabId: 'file:rel:src/foo.ts',
        },
      },
    });
    refs.patchWorkspaceOpenTabs.mockRejectedValue(new Error('disk busy'));
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      openOrFocusFileTab: (relativePath: string) => void;
      currentWorkspaceId: { (): string | null; set: (id: string | null) => void };
    };
    refs.patchWorkspaceOpenTabs.mockClear();
    app.openOrFocusFileTab('src/bar.ts');
    await fixture.whenStable();
    expect(refs.patchWorkspaceOpenTabs).toHaveBeenCalled();

    refs.patchWorkspaceOpenTabs.mockClear();
    refs.patchWorkspaceOpenTabs.mockResolvedValue(undefined);
    app.currentWorkspaceId.set(null);
    await fixture.whenStable();
    expect(refs.patchWorkspaceOpenTabs).toHaveBeenCalled();
    const persisted = refs.patchWorkspaceOpenTabs.mock.calls.at(-1)?.[1] as {
      tabs?: Array<{ relativePath?: string }>;
    };
    expect(persisted?.tabs?.map((t) => t.relativePath)).toEqual(['src/foo.ts', 'src/bar.ts']);
  });

  it('should create the app', () => {
    const fixture = TestBed.createComponent(App);
    const app = fixture.componentInstance;
    expect(app).toBeTruthy();
  });

  it('should render the ValkAde app icon in the window chrome', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const compiled = fixture.nativeElement as HTMLElement;
    const icon = compiled.querySelector('.chrome-title-icon') as HTMLImageElement | null;
    expect(icon).toBeTruthy();
    expect(icon?.getAttribute('src')).toBe('app-icon.png');
    expect(icon?.getAttribute('alt')).toBe('ValkAde');
  });

  it('hides workspace-specific chrome when no workspace is open', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.workspace-panel')).toBeNull();
    expect(compiled.querySelector('app-workspace')).toBeNull();
    expect(compiled.querySelector('.sidebar')).toBeNull();
    expect(compiled.querySelector('app-chat-conversation-hub')).toBeNull();
    // The source picker lives in the home Runtime panel, not the (absent) status bar.
    expect(compiled.querySelector('.home__runtime app-provider-picker')).toBeTruthy();
    // No status bar on the home screen: the Runtime panel already shows model status.
    expect(compiled.querySelector('.app-status-footer')).toBeNull();
    expect(compiled.querySelector('app-workspace-terminal-dock')).toBeNull();
    expect(compiled.querySelector('.chat-area__tab-strip')).toBeNull();
    expect(compiled.querySelector('app-main-panel-empty-state')).toBeTruthy();
    expect(compiled.querySelector('.app-content--no-workspace')).toBeTruthy();
    expect(compiled.querySelector('.chat-area__tab-panel--empty.chat-area__tab-panel--hidden')).toBeNull();
  });

  it('still shows the no-workspace welcome when chat was left expanded', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: null,
      chatSidebarCollapsed: false,
      chatExpandedToMainPanel: true,
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.chat-area__tab-panel--empty.chat-area__tab-panel--hidden')).toBeNull();
    expect(compiled.querySelector('.home')).toBeTruthy();
    expect(compiled.querySelector('.home__action')?.textContent).toContain('Add workspace');
  });

  it('lists recent workspaces on the no-workspace welcome screen', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: null,
      workspaces: [
        { id: 'ws-a', name: 'Alpha', path: 'C:/tmp/alpha', createdAt: '2026-01-01T00:00:00.000Z' },
        { id: 'ws-b', name: 'Beta', path: 'C:/tmp/beta', createdAt: '2026-02-01T00:00:00.000Z' },
      ],
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    const recents = compiled.querySelector('.home__list--rows');
    expect(recents).toBeTruthy();
    expect(recents?.textContent).toContain('Alpha');
    expect(recents?.textContent).toContain('Beta');
    expect(compiled.querySelector('.home__action')?.textContent).toContain('Add workspace');
  });

  it('shows workspace-specific chrome when a workspace is open', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'A', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.workspace-panel')).toBeTruthy();
    expect(compiled.querySelector('app-workspace')).toBeTruthy();
    expect(compiled.querySelector('.sidebar')).toBeTruthy();
    expect(compiled.querySelector('app-chat-conversation-hub')).toBeTruthy();
    expect(compiled.querySelector('.app-content--no-workspace')).toBeNull();
    // The source picker sits at the start of the status bar, before the model indicator.
    const statusStart = compiled.querySelector('.app-status-footer__start');
    expect(statusStart?.firstElementChild?.querySelector('app-provider-picker')).toBeTruthy();
    expect(statusStart?.querySelector('app-llama-status-indicator')).toBeTruthy();
    expect(compiled.querySelector('app-workspace app-provider-picker')).toBeNull();
  });

  it('persists a delete-confirm for a non-active conversation so it re-surfaces on reopen', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    expect(refs.deleteConfirmHandler).toBeTruthy();

    refs.saveConversation.mockClear();
    refs.deleteConfirmHandler!(null, 'background-conv-id', {
      version: 1,
      requestId: 'req-bg-1',
      relativePath: 'tmp.txt',
      kind: 'file',
      recursive: false,
    });

    // persistArtifactToConversation runs on a background save-chain promise.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(refs.saveConversation).toHaveBeenCalledTimes(1);
    const savedConv = refs.saveConversation.mock.calls[0][0] as { messages: { role: string }[] };
    expect(savedConv.messages.some((m) => m.role === 'delete_confirm')).toBe(true);
  });

  it('takes every token_usage as the new reading, lower ones included', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    expect(refs.tokenUsageHandler).toBeTruthy();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { usedTokens: number; measuredFromApi: boolean };
      activeConversationId: () => string | null;
    };
    const convId = app.activeConversationId() ?? 'test-conv';

    // First measurement anchors the meter to the API reading.
    refs.tokenUsageHandler!({}, convId, { inputTokens: 100_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(100_000);
    expect(app.contextCapacity().measuredFromApi).toBe(true);

    // A later, lower measurement (a compaction ran before that call) lowers the meter.
    refs.tokenUsageHandler!({}, convId, { inputTokens: 20_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(20_000);

    // A higher measurement raises it.
    refs.tokenUsageHandler!({}, convId, { inputTokens: 120_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(120_000);

    // No prompt count is no reading.
    refs.tokenUsageHandler!({}, convId, { inputTokens: 0 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(120_000);
  });

  it('takes tokensAfter of a compaction as the new reading, with or without an earlier one', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    expect(refs.contextCompressedHandler).toBeTruthy();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { usedTokens: number; measuredFromApi: boolean };
      activeConversationId: () => string | null;
    };
    const convId = app.activeConversationId() ?? 'test-conv';
    expect(app.contextCapacity().measuredFromApi).toBe(false);

    // A provider that reports no usage has no earlier reading.
    refs.contextCompressedHandler!({}, convId, { tokensBefore: 90_000, tokensAfter: 30_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(30_000);
    expect(app.contextCapacity().measuredFromApi).toBe(true);

    // Absolute, not a delta: the last reading (100K) is not what the estimate started from (90K).
    refs.tokenUsageHandler!({}, convId, { inputTokens: 100_000 });
    refs.contextCompressedHandler!({}, convId, { tokensBefore: 90_000, tokensAfter: 40_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(40_000);

    // No estimate is no reading.
    refs.contextCompressedHandler!({}, convId, { tokensBefore: 40_000, tokensAfter: 0 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(40_000);
  });

  it('with compaction off, a measured reading at the limit locks the composer until it is turned on', async () => {
    refs = stubElectronApi(undefined, COMPACTION_OFF);
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { usedPercentage: number };
      contextChatBlocked: () => boolean;
      activeConversationId: () => string | null;
    };
    const convId = app.activeConversationId() ?? 'test-conv';
    expect(app.contextChatBlocked()).toBe(false);

    refs.tokenUsageHandler!({}, convId, { inputTokens: 120_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedPercentage).toBeLessThan(CONTEXT_CHAT_BLOCKED_PERCENT);
    expect(app.contextChatBlocked()).toBe(false);

    refs.tokenUsageHandler!({}, convId, { inputTokens: 125_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedPercentage).toBeGreaterThanOrEqual(CONTEXT_CHAT_BLOCKED_PERCENT);
    expect(app.contextChatBlocked()).toBe(true);

    refs.configUpdatedHandler!({}, {
      ...refs.loadedConfig,
      contextCompression: { enabled: true, triggerRatio: 0.8, targetRatio: 0.5 },
    });
    await fixture.whenStable();
    expect(app.contextChatBlocked()).toBe(false);
  });

  it('with compaction on, no reading locks the composer', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { usedPercentage: number; measuredFromApi: boolean };
      contextChatBlocked: () => boolean;
      activeConversationId: () => string | null;
    };
    refs.tokenUsageHandler!({}, app.activeConversationId() ?? 'test-conv', { inputTokens: 128_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().measuredFromApi).toBe(true);
    expect(app.contextCapacity().usedPercentage).toBe(100);
    expect(app.contextChatBlocked()).toBe(false);
  });

  it('seeds the meter from the kept checkpoint on reopen, unless this window has a reading', async () => {
    refs = stubElectronApi([
      { id: 'conv-kept', title: 'Kept', contextTokens: 42_000 },
      { id: 'conv-other', title: 'Other' },
    ]);
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { usedTokens: number; measuredFromApi: boolean };
      activeConversationId: () => string | null;
      onSelectConversation: (id: string) => Promise<void>;
    };
    expect(app.activeConversationId()).toBe('conv-kept');
    expect(app.contextCapacity().usedTokens).toBe(42_000);
    expect(app.contextCapacity().measuredFromApi).toBe(true);

    refs.tokenUsageHandler!({}, 'conv-kept', { inputTokens: 50_000 });
    await app.onSelectConversation('conv-other');
    expect(app.contextCapacity().measuredFromApi).toBe(false);
    await app.onSelectConversation('conv-kept');
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(50_000);
  });

  it('drops the reading of a failed turn, whose thread is gone, and unlocks the composer', async () => {
    refs = stubElectronApi(undefined, COMPACTION_OFF);
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    expect(refs.statusHandler).toBeTruthy();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { measuredFromApi: boolean };
      contextChatBlocked: () => boolean;
      activeConversationId: () => string | null;
    };
    const convId = app.activeConversationId() ?? 'test-conv';
    const row = { id: 'agent-graph', label: 'Agent', detail: '' };
    refs.tokenUsageHandler!({}, convId, { inputTokens: 125_000 });
    await fixture.whenStable();
    expect(app.contextChatBlocked()).toBe(true);

    // A failed tool call and a finished run keep the thread, so the reading still holds.
    refs.statusHandler!({}, convId, { ...row, id: 'call-1', label: 'read_workspace_file', state: 'error', source: 'tool' });
    refs.statusHandler!({}, convId, { ...row, state: 'complete', source: 'agent' });
    await fixture.whenStable();
    expect(app.contextCapacity().measuredFromApi).toBe(true);
    expect(app.contextChatBlocked()).toBe(true);

    refs.statusHandler!({}, convId, { ...row, id: 'agent-graph-error', state: 'error', source: 'agent' });
    await fixture.whenStable();
    expect(app.contextCapacity().measuredFromApi).toBe(false);
    expect(app.contextChatBlocked()).toBe(false);
  });

  it('drops the reading after a restore, which deleted the threads', async () => {
    refs = stubElectronApi([
      {
        id: 'conv-a',
        title: 'A',
        messages: [
          { role: 'user', id: 'u1', text: 'first' },
          { role: 'assistant', text: 'reply' },
        ],
      },
    ]);
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => { measuredFromApi: boolean };
      onRestoreConversation: (target: { userMessageId?: string; userMessageIndex: number }) => Promise<void>;
      themedConfirm: { open: (opts: unknown) => Promise<string> };
      electron: { restoreConversationTimeline: (request: unknown) => Promise<unknown> };
    };
    app.themedConfirm.open = vi.fn(async () => 'confirm');
    const restore = vi.fn(async () => ({ ok: true, messages: [] }));
    app.electron.restoreConversationTimeline = restore;

    refs.tokenUsageHandler!({}, 'conv-a', { inputTokens: 64_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().measuredFromApi).toBe(true);

    await app.onRestoreConversation({ userMessageId: 'u1', userMessageIndex: 0 });
    expect(restore).toHaveBeenCalledTimes(1);
    expect(app.contextCapacity().measuredFromApi).toBe(false);
  });

  it('with compaction off, does not lock the composer on the transcript heuristic or across chat switches', async () => {
    const fatToolBody = 'x'.repeat(500_000);
    refs = stubElectronApi(
      [
        {
          id: 'conv-fat',
          title: 'Fat',
          messages: [
            {
              role: 'chain',
              label: 'read',
              text: fatToolBody,
              state: 'complete',
              source: 'tool',
              statusId: 'read-1',
            },
          ],
        },
        { id: 'conv-other', title: 'Other', messages: [] },
      ],
      COMPACTION_OFF,
    );

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    expect(refs.tokenUsageHandler).toBeTruthy();

    const app = fixture.componentInstance as unknown as {
      contextCapacity: () => {
        usedTokens: number;
        usedPercentage: number;
        measuredFromApi: boolean;
      };
      contextChatBlocked: () => boolean;
      activeConversationId: () => string | null;
      onSelectConversation: (id: string) => Promise<void>;
    };

    expect(app.activeConversationId()).toBe('conv-fat');
    const heuristicTokens = estimateTranscriptContextTokens({
      messages: [
        {
          role: 'chain',
          label: 'read',
          text: fatToolBody,
          state: 'complete',
          source: 'tool',
          statusId: 'read-1',
        },
      ],
      streamingParts: [],
    });
    expect((heuristicTokens / 128_000) * 100).toBeGreaterThanOrEqual(CONTEXT_CHAT_BLOCKED_PERCENT);
    expect(app.contextCapacity().measuredFromApi).toBe(false);
    expect(app.contextCapacity().usedPercentage).toBeGreaterThanOrEqual(CONTEXT_CHAT_BLOCKED_PERCENT);
    expect(app.contextChatBlocked()).toBe(false);

    refs.tokenUsageHandler!({}, 'conv-fat', { inputTokens: 64_000 });
    await fixture.whenStable();
    expect(app.contextCapacity().usedTokens).toBe(64_000);
    expect(app.contextCapacity().measuredFromApi).toBe(true);
    expect(app.contextChatBlocked()).toBe(false);

    await app.onSelectConversation('conv-other');
    await fixture.whenStable();
    expect(app.activeConversationId()).toBe('conv-other');

    await app.onSelectConversation('conv-fat');
    await fixture.whenStable();
    expect(app.activeConversationId()).toBe('conv-fat');
    expect(app.contextCapacity().usedTokens).toBe(64_000);
    expect(app.contextCapacity().measuredFromApi).toBe(true);
    expect(app.contextChatBlocked()).toBe(false);
  });

  function fakeChromeMenuEvent(rect: Partial<DOMRect> = {}): MouseEvent {
    const el = document.createElement('button');
    el.getBoundingClientRect = () =>
      ({
        x: 10,
        y: 5,
        left: 10,
        right: 50,
        top: 5,
        bottom: 25,
        width: 40,
        height: 20,
        toJSON: () => ({}),
        ...rect,
      }) as DOMRect;
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'currentTarget', { value: el });
    return ev;
  }

  it('opens and toggles the titlebar File menu', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance as unknown as {
      onChromeFileMenu: (ev: MouseEvent) => void;
      chromeMenu: () => string | null;
    };
    app.onChromeFileMenu(fakeChromeMenuEvent());
    expect(app.chromeMenu()).toBe('file');
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    const items = [...compiled.querySelectorAll('.chrome-dropdown-menu-item')] as HTMLButtonElement[];
    const newAgent = items.find((el) => el.textContent?.includes('New Agent'));
    const closeWorkspace = items.find((el) => el.textContent?.includes('Close Workspace'));
    expect(newAgent?.disabled).toBe(true);
    expect(closeWorkspace).toBeTruthy();
    expect(closeWorkspace?.disabled).toBe(true);
    app.onChromeFileMenu(fakeChromeMenuEvent());
    expect(app.chromeMenu()).toBeNull();
  });

  it('keeps Open Recent open while the pointer is on the flyout', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance as unknown as {
      onChromeFileMenu: (ev: MouseEvent) => void;
      onChromeOpenRecentEnter: (ev: MouseEvent) => void;
      onChromeRecentSubmenuEnter: () => void;
      onChromeFileItemEnter: () => void;
      chromeMenu: () => string | null;
      chromeRecentMenuX: () => number;
    };
    app.onChromeFileMenu(fakeChromeMenuEvent());
    app.onChromeOpenRecentEnter(fakeChromeMenuEvent({ left: 10, right: 80, top: 40, bottom: 60 }));
    expect(app.chromeMenu()).toBe('file-recent');
    expect(app.chromeRecentMenuX()).toBe(79);
    app.onChromeFileItemEnter();
    app.onChromeRecentSubmenuEnter();
    expect(app.chromeMenu()).toBe('file-recent');
  });

  it('routes native File menu commands and ignores create actions without a workspace', async () => {
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const beginCreateFromMenu = vi.fn();
    const openNewTerminal = vi.fn();
    const onNewConversation = vi.fn();
    const appQuit = vi.fn();
    const app = fixture.componentInstance as unknown as {
      onMenuFileCommand: (command: { action: string; workspaceId?: string }) => void;
      onNewConversation: typeof onNewConversation;
      workspacePanel: { beginCreateFromMenu: typeof beginCreateFromMenu } | undefined;
      workspaceTerminalDock: { openNewTerminal: typeof openNewTerminal } | undefined;
      electron: { appQuit: () => void };
      currentWorkspaceId: { (): string | null; set: (id: string | null) => void };
    };
    app.workspacePanel = { beginCreateFromMenu };
    app.workspaceTerminalDock = { openNewTerminal };
    app.onNewConversation = onNewConversation;
    app.electron.appQuit = appQuit;

    app.onMenuFileCommand({ action: 'new-file' });
    app.onMenuFileCommand({ action: 'new-folder' });
    app.onMenuFileCommand({ action: 'new-agent' });
    app.onMenuFileCommand({ action: 'new-terminal' });
    app.onMenuFileCommand({ action: 'close-workspace' });
    expect(beginCreateFromMenu).not.toHaveBeenCalled();
    expect(onNewConversation).not.toHaveBeenCalled();
    expect(openNewTerminal).not.toHaveBeenCalled();

    app.currentWorkspaceId.set('ws-a');
    app.onMenuFileCommand({ action: 'new-file' });
    app.onMenuFileCommand({ action: 'new-folder' });
    app.onMenuFileCommand({ action: 'new-agent' });
    app.onMenuFileCommand({ action: 'new-terminal' });
    expect(beginCreateFromMenu).toHaveBeenCalledWith('file');
    expect(beginCreateFromMenu).toHaveBeenCalledWith('folder');
    expect(onNewConversation).toHaveBeenCalledTimes(1);
    expect(openNewTerminal).toHaveBeenCalledTimes(1);

    app.onMenuFileCommand({ action: 'exit' });
    expect(appQuit).toHaveBeenCalledTimes(1);
  });

  it('asks for confirmation before File → Close Workspace and then shows the welcome screen', async () => {
    refs = stubElectronApi(undefined, {
      currentWorkspaceId: 'ws-a',
      workspaces: [{ id: 'ws-a', name: 'Alpha', path: 'C:/tmp/a', createdAt: '2026-01-01T00:00:00.000Z' }],
    });
    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    const app = fixture.componentInstance as unknown as {
      closeCurrentWorkspace: () => Promise<void>;
      themedConfirm: { open: (opts: unknown) => Promise<string> };
      currentWorkspaceId: { (): string | null };
    };
    const open = vi.fn(async () => 'cancel');
    app.themedConfirm.open = open;

    await app.closeCurrentWorkspace();
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Close workspace',
        confirmText: 'Close workspace',
        message: expect.stringContaining('Alpha'),
      }),
    );
    expect(app.currentWorkspaceId()).toBe('ws-a');

    open.mockResolvedValue('confirm');
    await app.closeCurrentWorkspace();
    fixture.detectChanges();
    expect(app.currentWorkspaceId()).toBeNull();
    expect((fixture.nativeElement as HTMLElement).querySelector('.app-content--no-workspace')).toBeTruthy();
  });
  describe('each conversation keeps its own model', () => {
    const provider = (id: string, modelId: string) => ({
      id,
      name: id,
      provider: 'openai' as const,
      baseUrl: '',
      apiKey: '',
      models: [{ id: modelId, name: modelId, model: modelId, contextWindowTokens: 128_000, optimizationPreset: 'generic' }],
    });
    const TWO_MODELS = {
      activeLlmModelId: 'model-a',
      llmProviders: [provider('prov-a', 'model-a'), provider('prov-b', 'model-b')],
    };
    async function settle(fixture: { detectChanges(): void; whenStable(): Promise<unknown> }): Promise<void> {
      for (let pass = 0; pass < 3; pass += 1) {
        fixture.detectChanges();
        await fixture.whenStable();
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }
    type ModelApp = {
      onSelectConversation: (id: string) => Promise<void>;
      conversationSession: { composerFor: (id: string) => { modelId?: string } };
    };

    it("switches to an opened conversation's model and keeps a model picked while it is open", async () => {
      refs = stubElectronApi(
        [
          { id: 'on-b', composer: { draft: '', mode: 'agent', autoApply: false, admin: false, modelId: 'model-b' } },
          { id: 'never-stored' },
        ],
        TWO_MODELS,
      );
      const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
      let active = 'model-a';
      const setActiveLlmModel = vi.fn(async (modelId: string) => {
        active = modelId;
        return { ...refs.loadedConfig, activeLlmModelId: modelId };
      });
      const updateConversationComposer = vi.fn(async () => true);
      api['setActiveLlmModel'] = setActiveLlmModel;
      api['updateConversationComposer'] = updateConversationComposer;
      const fixture = TestBed.createComponent(App);
      await settle(fixture);
      const app = fixture.componentInstance as unknown as ModelApp;

      // The first conversation opens on its own model.
      expect(setActiveLlmModel).toHaveBeenCalledWith('model-b');
      expect(active).toBe('model-b');

      // One stored before models were kept takes the model the app is on, without switching.
      setActiveLlmModel.mockClear();
      await app.onSelectConversation('never-stored');
      await settle(fixture);
      expect(setActiveLlmModel).not.toHaveBeenCalled();
      expect(app.conversationSession.composerFor('never-stored').modelId).toBe('model-b');

      // Picking another model while it is open (Settings, the status bar) is kept with it.
      refs.configUpdatedHandler?.(null, { ...refs.loadedConfig, activeLlmModelId: 'model-a' });
      await settle(fixture);
      expect(app.conversationSession.composerFor('never-stored').modelId).toBe('model-a');
      expect(updateConversationComposer).toHaveBeenCalledWith('never-stored', expect.objectContaining({ modelId: 'model-a' }));
      // ...and not with the conversation left.
      expect(app.conversationSession.composerFor('on-b').modelId).toBe('model-b');

      await app.onSelectConversation('on-b');
      await settle(fixture);
      expect(setActiveLlmModel).toHaveBeenLastCalledWith('model-b');
    });

    it("goes back to the open conversation's model when a switch made for the one left lands late", async () => {
      const composer = (modelId: string) => ({ draft: '', mode: 'agent', autoApply: false, admin: false, modelId });
      refs = stubElectronApi(
        [
          { id: 'on-b', composer: composer('model-b') },
          { id: 'on-a', composer: composer('model-a') },
        ],
        TWO_MODELS,
      );
      const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
      let landSlowSwitch: (() => void) | null = null;
      const setActiveLlmModel = vi.fn(async (modelId: string) => {
        const saved = { ...refs.loadedConfig, activeLlmModelId: modelId };
        if (modelId === 'model-b' && !landSlowSwitch) {
          // The switch for on-b is slow (Python busy): it lands after on-a was opened.
          await new Promise<void>((resolve) => (landSlowSwitch = resolve));
        }
        return saved;
      });
      api['setActiveLlmModel'] = setActiveLlmModel;
      const fixture = TestBed.createComponent(App);
      await settle(fixture);
      const app = fixture.componentInstance as unknown as ModelApp;
      expect(setActiveLlmModel).toHaveBeenCalledWith('model-b');

      // on-a is stored on the model the app is still on, so opening it switches nothing...
      await app.onSelectConversation('on-a');
      await settle(fixture);
      expect(setActiveLlmModel).toHaveBeenCalledTimes(1);

      // ...until on-b's switch lands: on-a goes back to its own model and keeps it.
      (landSlowSwitch as (() => void) | null)?.();
      await settle(fixture);
      expect(setActiveLlmModel).toHaveBeenLastCalledWith('model-a');
      expect(app.conversationSession.composerFor('on-a').modelId).toBe('model-a');
      expect(app.conversationSession.composerFor('on-b').modelId).toBe('model-b');
    });

    it('stays on the model the app is on when the stored one was deleted, and keeps that instead', async () => {
      refs = stubElectronApi(
        [{ id: 'gone', composer: { draft: '', mode: 'agent', autoApply: false, admin: false, modelId: 'deleted-model' } }],
        TWO_MODELS,
      );
      const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
      const setActiveLlmModel = vi.fn(async (modelId: string) => ({ ...refs.loadedConfig, activeLlmModelId: modelId }));
      api['setActiveLlmModel'] = setActiveLlmModel;
      const fixture = TestBed.createComponent(App);
      await settle(fixture);
      const app = fixture.componentInstance as unknown as ModelApp;

      expect(setActiveLlmModel).not.toHaveBeenCalled();
      expect(app.conversationSession.composerFor('gone').modelId).toBe('model-a');
    });
  });

  it('blurs and locks the main window while the Settings modal is open', async () => {
    refs = stubElectronApi([]);
    let onVisibility: ((_event: unknown, isOpen: boolean) => void) | undefined;
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api['onSettingsWindowVisibilityChanged'] = (cb: (_event: unknown, isOpen: boolean) => void) => {
      onVisibility = cb;
    };

    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const layout = root.querySelector('.app-layout')!;
    const content = root.querySelector('.app-content')!;

    expect(layout.classList.contains('app-layout--settings-open')).toBe(false);
    expect(root.querySelector('.app-settings-backdrop')).toBeNull();
    expect(content.hasAttribute('inert')).toBe(false);

    onVisibility?.({}, true);
    fixture.detectChanges();

    expect(layout.classList.contains('app-layout--settings-open')).toBe(true);
    expect(root.querySelector('.app-settings-backdrop')).not.toBeNull();
    expect(content.hasAttribute('inert')).toBe(true);

    const openSettingsSpy = vi.fn();
    api['openSettingsWindow'] = openSettingsSpy;
    const backdrop = root.querySelector('.app-settings-backdrop') as HTMLElement;
    backdrop.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    backdrop.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(openSettingsSpy).toHaveBeenCalledTimes(1);

    onVisibility?.({}, false);
    fixture.detectChanges();

    expect(layout.classList.contains('app-layout--settings-open')).toBe(false);
    expect(root.querySelector('.app-settings-backdrop')).toBeNull();
    expect(content.hasAttribute('inert')).toBe(false);
  });

  it('retargets the emitting split slot when an unfocused image viewer navigates', async () => {
    refs = stubElectronApi([], {
      currentWorkspaceId: 'ws-1',
      workspaces: [{ id: 'ws-1', name: 'Demo', path: '/ws', createdAt: '2026-01-01T00:00:00.000Z' }],
    });
    const fixture = TestBed.createComponent(App);
    fixture.detectChanges();
    await fixture.whenStable();

    const app = fixture.componentInstance as unknown as {
      editorGrid: {
        (): { columns: Array<{ id: string; slots: Array<{ id: string; tabs: Array<{ relativePath?: string }>; activeTabId: string | null }> }> };
        set: (v: unknown) => void;
      };
      focusedSlotId: { set: (id: string) => void };
      onImageViewerNavigate: (slotId: string, payload: { relativePath: string }) => void;
    };

    app.editorGrid.set({
      columnSizes: [0.5, 0.5],
      columns: [
        {
          id: 'col-1',
          rowSizes: [1],
          slots: [
            {
              id: 'slot-1',
              tabs: [{ relativePath: 'photos/a.png', outsideWorkspace: false }],
              activeTabId: 'file:rel:photos/a.png',
            },
          ],
        },
        {
          id: 'col-2',
          rowSizes: [1],
          slots: [
            {
              id: 'slot-2',
              tabs: [{ relativePath: 'icons/logo.png', outsideWorkspace: false }],
              activeTabId: 'file:rel:icons/logo.png',
            },
          ],
        },
      ],
    });
    app.focusedSlotId.set('slot-2');

    // Navigation emitted by slot-1 must update slot-1, leaving focused slot-2 untouched.
    app.onImageViewerNavigate('slot-1', { relativePath: 'photos/b.png' });

    const layout = app.editorGrid();
    expect(layout.columns[0]!.slots[0]!.activeTabId).toBe('file:rel:photos/b.png');
    expect(layout.columns[1]!.slots[0]!.activeTabId).toBe('file:rel:icons/logo.png');
  });

  it('memoizes turnDiffByKey across streaming messages, guards rapid/closed file steps, and scopes reset notes by conversation', async () => {
    const editedFiles: Array<{
      relativePath: string;
      op: 'modify';
      additions: number;
      deletions: number;
      status: 'kept' | 'reset';
    }> = [
      { relativePath: 'src/a.ts', op: 'modify', additions: 2, deletions: 1, status: 'kept' },
      { relativePath: 'src/b.ts', op: 'modify', additions: 1, deletions: 0, status: 'kept' },
      { relativePath: 'src/c.ts', op: 'modify', additions: 3, deletions: 0, status: 'kept' },
    ];
    refs = stubElectronApi(
      [
        {
          id: 'conv-1',
          workspaceId: 'ws-1',
          messages: [
            { id: 'u1', role: 'user', text: 'Edit files' },
            { id: 'a1', role: 'assistant', text: 'Done', editedFiles },
          ],
        },
      ],
      {
        currentWorkspaceId: 'ws-1',
        lastActiveConversationByWorkspaceId: { 'ws-1': 'conv-1' },
        workspaces: [{ id: 'ws-1', name: 'Demo', path: '/ws', createdAt: '2026-01-01T00:00:00.000Z' }],
      },
    );
    const api = (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI;
    api['setLastActiveConversation'] = async () => ({ ...refs.loadedConfig });
    const pendingDiffs: Array<{ path: string; resolve: (v: unknown) => void }> = [];
    api['getTurnFileDiff'] = vi.fn(
      (_convId: string, _turnId: string, rel: string) =>
        new Promise((resolve) => {
          pendingDiffs.push({ path: rel, resolve });
        }),
    );

    const fixture = TestBed.createComponent(App);
    await fixture.whenStable();
    fixture.detectChanges();

    const session = TestBed.inject(ConversationSessionService);
    const app = fixture.componentInstance as unknown as {
      activeConversationId: () => string | null;
      currentWorkspacePath: () => string;
      messages: { (): Array<Record<string, unknown>>; set: (m: unknown[]) => void };
      turnDiffByKey: () => ReadonlyMap<string, Record<string, unknown>>;
      turnDiffContents: () => ReadonlyMap<string, Record<string, unknown>>;
      editorGrid: () => { columns: Array<{ slots: Array<{ id: string; tabs: Array<unknown>; activeTabId: string | null }> }> };
      openTurnDiffTab: (req: { userMessageId: string; relativePath: string; turnNumber: number }) => Promise<void>;
      onSelectTurnDiffFile: (
        slotId: string,
        req: { conversationId?: string; userMessageId: string; relativePath: string; turnNumber: number; replaceModelKey: string },
      ) => Promise<void>;
      onDiffFileReset: (ev: {
        conversationId?: string;
        userMessageId: string;
        turnNumber: number;
        files: typeof editedFiles;
        resetPaths: string[];
      }) => void;
    };

    expect(app.activeConversationId()).toBe('conv-1');
    expect(app.currentWorkspacePath()).toBe('/ws');

    // Open initial diff tab for src/a.ts.
    const openPromise = app.openTurnDiffTab({ userMessageId: 'u1', relativePath: 'src/a.ts', turnNumber: 1 });
    expect(pendingDiffs).toHaveLength(1);
    pendingDiffs.shift()!.resolve({
      ok: true,
      relativePath: 'src/a.ts',
      op: 'modify',
      before: 'a0',
      after: 'a1',
      beforeExisted: true,
      afterExists: true,
    });
    await openPromise;

    const keyA = 'turn-diff:u1:src/a.ts';
    const firstSnapshot = app.turnDiffByKey().get(keyA);
    expect(firstSnapshot).toBeDefined();
    expect(firstSnapshot!['turnFiles']).toEqual(['src/a.ts', 'src/b.ts', 'src/c.ts']);
    expect(firstSnapshot!['fileStatus']).toBe('kept');

    // Unrelated streaming updates in a newer turn keep the exact same diff object reference.
    app.messages.set([
      ...app.messages(),
      { id: 'u2', role: 'user', content: 'Follow up' },
      { id: 'a2', role: 'assistant', content: 'Streaming chunk 1' },
    ]);
    expect(app.turnDiffByKey().get(keyA)).toBe(firstSnapshot);

    // Rapid double-step: first request (src/b.ts) is superseded by second request (src/c.ts).
    const slotId = app.editorGrid().columns[0]!.slots[0]!.id;
    const step1 = app.onSelectTurnDiffFile(slotId, {
      conversationId: 'conv-1',
      userMessageId: 'u1',
      relativePath: 'src/b.ts',
      turnNumber: 1,
      replaceModelKey: keyA,
    });
    const step2 = app.onSelectTurnDiffFile(slotId, {
      conversationId: 'conv-1',
      userMessageId: 'u1',
      relativePath: 'src/c.ts',
      turnNumber: 1,
      replaceModelKey: keyA,
    });
    expect(pendingDiffs.map((p) => p.path)).toEqual(['src/b.ts', 'src/c.ts']);
    pendingDiffs[1]!.resolve({
      ok: true,
      relativePath: 'src/c.ts',
      op: 'modify',
      before: 'c0',
      after: 'c1',
      beforeExisted: true,
      afterExists: true,
    });
    pendingDiffs[0]!.resolve({
      ok: true,
      relativePath: 'src/b.ts',
      op: 'modify',
      before: 'b0',
      after: 'b1',
      beforeExisted: true,
      afterExists: true,
    });
    await Promise.all([step1, step2]);

    const slot = app.editorGrid().columns[0]!.slots[0]!;
    expect(slot.tabs).toHaveLength(1);
    expect(slot.activeTabId).toBe('turn-diff:u1:src/c.ts');
    expect(app.turnDiffContents().has('turn-diff:u1:src/b.ts')).toBe(false);
    expect(app.turnDiffContents().has(keyA)).toBe(false);

    // Reset emitted for a background conversation queues notes on THAT conversation, not the active one.
    app.onDiffFileReset({
      conversationId: 'conv-other',
      userMessageId: 'u1',
      turnNumber: 1,
      files: editedFiles.map((f) => (f.relativePath === 'src/c.ts' ? { ...f, status: 'reset' as const } : f)),
      resetPaths: ['src/c.ts'],
    });
    expect(session.takeWorkspaceNotes('conv-1')).toEqual([]);
    expect(session.takeWorkspaceNotes('conv-other')).toHaveLength(1);
  });
});
