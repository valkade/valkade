import {
  Component,
  DestroyRef,
  OnDestroy,
  ViewEncapsulation,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import type { LspEditorDiagnostic } from '@shared/index';
import { claudeTtyTabId, isClaudeTtyTabId, isRunCommandStreamTag } from '@shared/index';
import type { ClaudeTtySessionInfo, ClaudeTtyStateEvent } from '@shared/index';
import { ElectronService } from '../../core/electron.service';
import { ThemedConfirmDialogService } from '../../shared/themed-confirm-dialog/themed-confirm-dialog.service';
import { activeTerminalClosePrompt } from '../../shared/themed-confirm-dialog/format-unsaved-workspace-detail';
import { buildXtermThemeFromCssVars, invalidateTerminalPaletteCache } from './xterm-theme-from-css';
import { consumeOsc7CwdChunk, ptyTabTitleFromCwd } from './terminal-tab-title';
import { EditorProblemsComponent } from '../workspace/editor-problems/editor-problems';
import { ToolSpinnerComponent } from '../chat/chat-box/tool-spinner/tool-spinner';
import { ClaudeTtyRevealService } from './claude-tty-reveal.service';

/** Prefix for read-only agent ``run_command`` output tabs. */
const AGENT_COMMAND_TAB_PREFIX = 'agent-command-tab';
const AGENT_COMMAND_XTERM_SESSION_PREFIX = 'agent-command';
/** Fixed tab id for the unclosable Problems panel. */
export const PROBLEMS_TAB_ID = 'editor-problems-tab';

interface PtyTerminalTab {
  readonly id: string;
  sessionId: string | null;
  title: string;
  /** Last known filesystem cwd for this shell (drives the tab label). */
  cwd?: string;
  /** Set when the main process could not start a PTY for this tab. */
  spawnError?: string;
  /** True while ``workspace-pty-spawn`` is in flight (shows a "starting" placeholder). */
  spawning?: boolean;
  /** True after the shell process exited; relaunch only via Retry. */
  exited?: boolean;
}

interface MergedTab {
  readonly id: string;
  kind: 'pty';
  sessionId: string | null;
  title: string;
  cwd?: string;
}

interface AgentCommandTab {
  readonly id: string;
  readonly commandId: string;
  readonly conversationId: string;
  readonly streamTag: string;
  title: string;
  status: 'running' | 'exited' | 'killed';
}

/** A Claude Code command running in a terminal tab (interactive: the user can type into it). */
export interface ClaudeTerminalTab {
  readonly id: string;
  readonly sessionId: string;
  readonly info: ClaudeTtySessionInfo;
  title: string;
}

/** Live Claude terminal states (the process is still running). */
function isLiveClaudeState(state: ClaudeTtySessionInfo['state']): boolean {
  return state === 'running' || state === 'waiting' || state === 'detached';
}

/** Tab title: Claude's short description of the command, else its first line. */
export function claudeTerminalTitle(info: Pick<ClaudeTtySessionInfo, 'command' | 'description'>): string {
  const desc = info.description?.trim();
  if (desc) {
    return desc.length > 40 ? `${desc.slice(0, 39)}…` : desc;
  }
  const first = info.command.trim().split(/\r?\n/)[0] ?? '';
  return first.length > 40 ? `${first.slice(0, 39)}…` : first || 'Command';
}

interface XtermInstance {
  readonly terminal: Terminal;
  readonly fit: FitAddon;
  sessionId: string;
}

@Component({
  selector: 'app-workspace-terminal-dock',
  standalone: true,
  imports: [EditorProblemsComponent, ToolSpinnerComponent],
  templateUrl: './workspace-terminal-dock.html',
  styleUrl: './workspace-terminal-dock.css',
  encapsulation: ViewEncapsulation.None,
})
export class WorkspaceTerminalDockComponent implements OnDestroy {
  private readonly electron = inject(ElectronService);
  private readonly themedConfirm = inject(ThemedConfirmDialogService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly xterms = new Map<string, XtermInstance>();
  /** PTY session id → shell tab id (avoids scanning every chunk). */
  private readonly ptySessionToTabId = new Map<string, string>();
  /** Pending run_command bytes keyed by agent tab id until xterm mounts. */
  private readonly agentCommandBacklogByTab = new Map<string, string>();
  /** run_command tabs the user selected themselves (auto-focus on open does not count). */
  private readonly userSelectedAgentCommandTabIds = new Set<string>();
  /** PTY bytes keyed by tab id until xterm mounts. */
  private readonly ptyBacklogByTab = new Map<string, string>();
  /** run_command bytes that arrived before backgroundCommandOpen created the tab. */
  private readonly agentPreOpenBacklog = new Map<string, string>();
  /** Incomplete OSC 7 prefix per PTY session (sequences can split across IPC chunks). */
  private readonly osc7RemainderBySession = new Map<string, string>();
  private readonly spawningTabs = new Set<string>();
  /** Claude terminals that closed or completed: late state events / replays for them are ignored. */
  private readonly closedClaudeSessionIds = new Set<string>();
  private static readonly CLOSED_CLAUDE_IDS_MAX = 500;
  /** Last keystroke into an editable field outside the dock (the chat composer, the editor…). */
  private lastOutsideTypingAt = 0;
  private readonly claudeReveal = inject(ClaudeTtyRevealService);
  private readonly boundWindowKeydown = (e: KeyboardEvent) => this.onWindowKeydown(e);
  private resizeObserver: ResizeObserver | null = null;
  private themeObserver: MutationObserver | null = null;
  private resizeRaf = 0;
  private panelDrag: { startY: number; startH: number } | null = null;
  private panelDragListenersActive = false;
  private destroyed = false;
  /** Cap, in characters, on output buffered for a tab whose xterm is not mounted yet. */
  private static readonly BACKLOG_MAX = 400_000;

  private readonly boundPanelDragMove = (e: MouseEvent) => this.onResizeHandleMove(e);
  private readonly boundPanelDragUp = () => this.endPanelDrag();

  readonly workspacePath = input<string>('');
  /** Active chat conversation (session id) for filtering agent command tabs. */
  readonly conversationId = input<string>('');
  /** LSP diagnostics for the active Monaco editor tab. */
  readonly editorDiagnostics = input<readonly LspEditorDiagnostic[]>([]);
  /** Relative path of the file whose diagnostics are shown. */
  readonly editorDiagnosticsRelativePath = input<string | null>(null);

  readonly revealEditorDiagnostic = output<LspEditorDiagnostic>();

  readonly expanded = signal(false);
  readonly panelResizing = signal(false);
  readonly panelHeightPx = signal(260);
  readonly ptyTabs = signal<PtyTerminalTab[]>([]);
  readonly agentCommandTabs = signal<AgentCommandTab[]>([]);
  readonly activeTabId = signal<string | null>(null);
  /** Agent command tabs opened while the dock was collapsed (or for another chat), newest last. */
  readonly unseenAgentCommandTabIds = signal<readonly string[]>([]);
  /** Live Claude Code commands in terminals (every conversation), oldest first. */
  readonly claudeSessions = signal<ClaudeTtySessionInfo[]>([]);
  /** Claude terminal tabs opened while the dock was collapsed, newest last. */
  readonly unseenClaudeTabIds = signal<readonly string[]>([]);

  /** Exposed for template bindings. */
  readonly problemsTabId = PROBLEMS_TAB_ID;

  readonly hasWorkspace = computed(() => this.workspacePath().trim().length > 0);

  readonly agentCommandTabsForConversation = computed(() => {
    const cid = this.conversationId().trim();
    if (!cid) {
      return [];
    }
    return this.agentCommandTabs().filter((t) => t.conversationId === cid);
  });

  /** Unseen agent command tab ids for the active conversation (bar label badge). */
  readonly unseenAgentCommandTabIdsForConversation = computed(() => {
    const visible = new Set(this.agentCommandTabsForConversation().map((t) => t.id));
    return this.unseenAgentCommandTabIds().filter((id) => visible.has(id));
  });

  /** Live Claude terminals shown directly in the tab strip alongside normal shell tabs. */
  readonly claudeTabs = computed((): ClaudeTerminalTab[] =>
    this.claudeSessions()
      .filter((s) => isLiveClaudeState(s.state))
      .map((info) => ({ id: claudeTtyTabId(info.sessionId), sessionId: info.sessionId, info, title: claudeTerminalTitle(info) })),
  );

  readonly unseenAgentCommandCount = computed(
    () => this.unseenAgentCommandTabIdsForConversation().length + this.unseenClaudeTabIds().length,
  );

  readonly unseenAgentCommandLabel = computed(() => {
    const n = this.unseenAgentCommandCount();
    return `${n} new ${n === 1 ? 'command' : 'commands'}`;
  });

  /** A Claude terminal is waiting for the user (the bar shows it even while collapsed). */
  readonly claudeWaitingCount = computed(() => this.claudeTabs().filter((t) => t.info.state === 'waiting').length);

  readonly hasDockPanelContent = computed(
    () =>
      this.hasWorkspace()
      || this.ptyTabs().length > 0
      || this.agentCommandTabs().length > 0
      || this.claudeTabs().length > 0,
  );

  readonly showProblemsTab = computed(() => this.hasWorkspace());

  readonly problemsTabCount = computed(() => (this.editorDiagnostics().length > 0 ? this.editorDiagnostics().length : null));

  /** Shell tabs as rendered in the tab strip. */
  readonly ptyDisplayTabs = computed((): MergedTab[] =>
    this.ptyTabs().map((t) => ({
      id: t.id,
      kind: 'pty' as const,
      sessionId: t.sessionId,
      title: t.title,
      cwd: t.cwd,
    })),
  );

  readonly tabStripCount = computed(() => {
    return (
      this.ptyTabs().length
      + this.agentCommandTabsForConversation().length
      + this.claudeTabs().length
      + (this.showProblemsTab() ? 1 : 0)
    );
  });

  readonly allManagedTabIds = computed((): string[] => {
    const ids: string[] = [];
    if (this.showProblemsTab()) {
      ids.push(PROBLEMS_TAB_ID);
    }
    ids.push(...this.ptyTabs().map((t) => t.id));
    ids.push(...this.agentCommandTabsForConversation().map((t) => t.id));
    ids.push(...this.claudeTabs().map((t) => t.id));
    return ids;
  });

  constructor() {
    this.electron.workspacePtyData$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((msg) => {
      if (this.destroyed || this.closedClaudeSessionIds.has(msg.sessionId)) {
        return;
      }
      const osc = consumeOsc7CwdChunk(this.osc7RemainderBySession.get(msg.sessionId) ?? '', msg.data);
      if (osc.remainder) {
        this.osc7RemainderBySession.set(msg.sessionId, osc.remainder);
      } else {
        this.osc7RemainderBySession.delete(msg.sessionId);
      }
      if (osc.cwd) {
        this.applyPtyCwdTitle(msg.sessionId, osc.cwd);
      }
      const tabId = this.resolvePtyTabIdForSession(msg.sessionId);
      const inst = tabId ? this.xterms.get(tabId) : undefined;
      if (inst && inst.sessionId === msg.sessionId) {
        inst.terminal.write(msg.data);
        return;
      }
      if (tabId) {
        this.appendCappedBacklog(this.ptyBacklogByTab, tabId, msg.data);
      }
    });

    this.electron.workspacePtyExit$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((msg) => {
      if (this.destroyed) {
        return;
      }
      this.osc7RemainderBySession.delete(msg.sessionId);
      const tabIdHint = this.ptySessionToTabId.get(msg.sessionId);
      const preferred = tabIdHint != null ? this.xterms.get(tabIdHint) : undefined;
      const entry =
        preferred?.sessionId === msg.sessionId
          ? ([tabIdHint!, preferred] as const)
          : [...this.xterms.entries()].find(([, inst]) => inst.sessionId === msg.sessionId);
      if (entry) {
        const [tabId, inst] = entry;
        inst.terminal.writeln('');
        inst.terminal.writeln(`\x1b[90m[Exit code ${msg.exitCode}]\x1b[0m`);
        inst.sessionId = '';
        this.ptySessionToTabId.delete(msg.sessionId);
        this.ptyBacklogByTab.delete(tabId);
      } else if (this.isClaudeSession(msg.sessionId)) {
        this.appendCappedBacklog(
          this.ptyBacklogByTab,
          claudeTtyTabId(msg.sessionId),
          `\r\n\x1b[90m[Exit code ${msg.exitCode}]\x1b[0m\r\n`,
        );
      }
      this.ptyTabs.update((list) =>
        list.map((t) => {
          if (t.sessionId !== msg.sessionId) {
            return t;
          }
          return {
            ...t,
            sessionId: null,
            exited: true,
            title: ptyTabTitleFromCwd(t.cwd ?? t.title.replace(/ \(exited\)$/, ''), true),
          };
        }),
      );
    });

    this.electron.workspacePtyCwd$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((msg) => {
      if (this.destroyed) {
        return;
      }
      this.applyPtyCwdTitle(msg.sessionId, msg.cwd);
    });

    this.electron.backgroundCommandOpen$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((msg) => {
      if (this.destroyed) {
        return;
      }
      this.openAgentCommandTab(msg);
    });

    this.electron.toolExecChunk$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((msg) => {
      if (this.destroyed || !isRunCommandStreamTag(msg.streamTag)) {
        return;
      }
      const tab = this.findAgentCommandTabByStreamTag(msg.conversationId, msg.streamTag ?? '');
      if (!tab) {
        this.appendCappedBacklog(
          this.agentPreOpenBacklog,
          this.agentPreOpenKey(msg.conversationId, msg.streamTag ?? ''),
          msg.delta,
        );
        return;
      }
      this.writeAgentCommandChunk(tab.id, msg.delta);
    });

    this.electron.toolExecComplete$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((msg) => {
      if (this.destroyed || !isRunCommandStreamTag(msg.streamTag)) {
        return;
      }
      const tab = this.findAgentCommandTabByStreamTag(msg.conversationId, msg.streamTag ?? '');
      if (!tab) {
        return;
      }
      // A clean exit nobody is looking at needs no tab; failures and kills stay for review.
      if (msg.exitCode === 0 && !this.isAgentCommandTabWatched(tab)) {
        this.dismissAgentCommandTab(tab.id);
        return;
      }
      this.markAgentCommandComplete(tab.id, msg.exitCode ?? null);
    });

    this.electron.claudeTtyState$?.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((ev) => {
      if (!this.destroyed) {
        this.onClaudeTtyState(ev);
      }
    });

    this.claudeReveal.requests$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((sessionId) => {
      if (!this.destroyed) {
        this.showClaudeSession(sessionId);
      }
    });

    window.addEventListener('keydown', this.boundWindowKeydown, true);
    void this.loadClaudeSessions();

    this.electron.config$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      if (!this.destroyed) {
        invalidateTerminalPaletteCache();
        this.applyXtermThemes();
      }
    });

    this.themeObserver = new MutationObserver(() => {
      if (!this.destroyed) {
        invalidateTerminalPaletteCache();
        this.applyXtermThemes();
      }
    });
    this.themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });

    effect(() => {
      const ex = this.expanded();
      const dock = this.hasDockPanelContent();
      this.ptyTabs();
      this.claudeTabs();
      this.activeTabId();
      if (!ex || !dock) {
        if (!ex) {
          untracked(() => this.teardownResizeTracking());
        }
        return;
      }
      untracked(() => {
        const path = this.workspacePath().trim();
        const showingNonPty = this.isNonPtyTabSelected();
        if (this.ptyTabs().length === 0 && path && !showingNonPty) {
          this.addTab();
        }
        this.mountAgentCommandXtermsIfNeeded();
        this.mountClaudeXtermsIfNeeded();
        void this.ensureActiveTabSession();
        this.queueSafe(() => {
          this.observeActiveHostResize();
          this.applyXtermThemes();
          this.fitActive();
        });
      });
    });

    effect(() => {
      // An open dock shows the active chat's command tabs in its strip, so they count as seen.
      if (!this.expanded()) {
        return;
      }
      const seen = this.unseenAgentCommandTabIdsForConversation();
      if (seen.length > 0) {
        untracked(() => this.forgetUnseenAgentCommandTabs(seen));
      }
      if (this.unseenClaudeTabIds().length > 0) {
        untracked(() => this.unseenClaudeTabIds.set([]));
      }
    });

    effect(() => {
      const ids = this.allManagedTabIds();
      const cur = this.activeTabId();
      if (cur && !ids.includes(cur)) {
        untracked(() => this.activeTabId.set(ids[0] ?? null));
      }
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    window.removeEventListener('keydown', this.boundWindowKeydown, true);
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.endPanelDrag();
    this.teardownResizeTracking();
    this.spawningTabs.clear();
    void this.notifyAllAgentCommandTabsClosed();
    const sessionIds = this.collectActiveSessionIds();
    for (const sid of sessionIds) {
      void this.electron.workspacePtyKill(sid);
    }
    for (const tabId of [...this.xterms.keys()]) {
      this.disposeXterm(tabId);
    }
  }

  private queueSafe(fn: () => void): void {
    queueMicrotask(() => {
      if (!this.destroyed) {
        fn();
      }
    });
  }

  private collectActiveSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const t of this.ptyTabs()) {
      if (t.sessionId) {
        ids.add(t.sessionId);
      }
    }
    for (const inst of this.xterms.values()) {
      if (inst.sessionId && !inst.sessionId.startsWith(AGENT_COMMAND_XTERM_SESSION_PREFIX)) {
        ids.add(inst.sessionId);
      }
    }
    // Claude terminals belong to Claude's turn: they outlive the dock (it reloads them when it mounts).
    for (const info of this.claudeSessions()) {
      ids.delete(info.sessionId);
    }
    return ids;
  }

  private teardownResizeTracking(): void {
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.resizeRaf !== 0) {
      cancelAnimationFrame(this.resizeRaf);
      this.resizeRaf = 0;
    }
  }

  private endPanelDrag(): void {
    if (!this.panelDragListenersActive) {
      this.panelDrag = null;
      return;
    }
    window.removeEventListener('mousemove', this.boundPanelDragMove);
    window.removeEventListener('mouseup', this.boundPanelDragUp);
    this.panelDragListenersActive = false;
    this.panelDrag = null;
    this.panelResizing.set(false);
    if (!this.destroyed) {
      this.fitActive();
    }
  }

  toggleExpanded(): void {
    this.expanded.update((v) => !v);
    if (this.expanded()) {
      const waiting = this.claudeTabs().find((t) => t.info.state === 'waiting');
      const newestClaude = waiting?.id ?? this.unseenClaudeTabIds().at(-1);
      if (newestClaude) {
        this.selectTab(newestClaude);
        return;
      }
      const newestUnseen = this.unseenAgentCommandTabIdsForConversation().at(-1);
      if (newestUnseen) {
        if (this.ptyTabs().length === 0 && this.hasWorkspace()) {
          this.addTab();
        }
        this.selectTab(newestUnseen);
      } else if (this.ptyTabs().length === 0 && this.claudeTabs().length > 0) {
        const cur = this.activeTabId();
        const existingClaude = cur && this.claudeTabs().some((t) => t.id === cur) ? cur : this.claudeTabs()[0]!.id;
        this.selectTab(existingClaude);
      } else if (this.ptyTabs().length === 0 && this.hasWorkspace()) {
        this.addTab();
      } else if (
        this.ptyTabs().length === 0
        && this.agentCommandTabsForConversation().length > 0
      ) {
        this.activeTabId.set(this.agentCommandTabsForConversation()[0]!.id);
      }
    }
  }

  openNewTerminal(): void {
    if (!this.hasWorkspace()) {
      return;
    }
    this.addTab();
    this.expanded.set(true);
  }

  addTab(): void {
    const id = crypto.randomUUID();
    const cwd = this.workspacePath().trim();
    this.ptyTabs.update((list) => [
      ...list,
      { id, sessionId: null, title: ptyTabTitleFromCwd(cwd), cwd: cwd || undefined, spawnError: undefined },
    ]);
    this.activeTabId.set(id);
    if (this.expanded() && this.hasWorkspace()) {
      this.queueSafe(() => void this.ensureActiveTabSession());
    }
  }

  async closeTab(tabId: string, ev?: Event): Promise<void> {
    ev?.stopPropagation();
    if (tabId === PROBLEMS_TAB_ID) {
      return;
    }
    if (isClaudeTtyTabId(tabId)) {
      await this.closeClaudeTab(tabId);
      return;
    }
    if (this.isAgentCommandTabId(tabId)) {
      const agentTab = this.agentCommandTabs().find((t) => t.id === tabId);
      if (agentTab?.status === 'running') {
        const choice = await this.themedConfirm.open(activeTerminalClosePrompt(agentTab.title));
        if (choice !== 'confirm') {
          return;
        }
      }
      await this.closeAgentCommandTab(tabId);
      return;
    }
    const tab = this.ptyTabs().find((t) => t.id === tabId);
    if (tab?.sessionId) {
      const choice = await this.themedConfirm.open(activeTerminalClosePrompt(tab.title));
      if (choice !== 'confirm') {
        return;
      }
      await this.electron.workspacePtyKill(tab.sessionId);
    }
    this.disposeXterm(tabId);
    const wasActive = this.activeTabId() === tabId;
    const remaining = this.ptyTabs().filter((t) => t.id !== tabId);
    if (remaining.length === 0) {
      const agentTabs = this.agentCommandTabsForConversation();
      const claudeTabs = this.claudeTabs();
      if (!wasActive && this.activeTabId()) {
        this.ptyTabs.set([]);
        return;
      }
      if (agentTabs.length > 0) {
        this.ptyTabs.set([]);
        this.activeTabId.set(agentTabs[0]!.id);
        this.queueSafe(() => {
          this.observeActiveHostResize();
          this.mountAgentCommandXtermsIfNeeded();
          this.fitActive();
        });
        return;
      }
      if (claudeTabs.length > 0) {
        this.ptyTabs.set([]);
        this.activeTabId.set(claudeTabs[0]!.id);
        this.queueSafe(() => {
          this.observeActiveHostResize();
          this.mountClaudeXtermsIfNeeded();
          this.fitActive();
        });
        return;
      }
      if (this.hasWorkspace() && this.showProblemsTab()) {
        this.teardownResizeTracking();
        this.ptyTabs.set([]);
        this.activeTabId.set(PROBLEMS_TAB_ID);
        return;
      }
      this.teardownResizeTracking();
      this.ptyTabs.set([]);
      this.activeTabId.set(null);
      this.expanded.set(false);
      return;
    }
    this.ptyTabs.set(remaining);
    if (wasActive) {
      this.activeTabId.set(remaining[0]?.id ?? null);
    }
    this.queueSafe(() => {
      this.observeActiveHostResize();
      void this.ensureActiveTabSession();
      this.fitActive();
    });
  }

  selectTab(tabId: string): void {
    this.activeTabId.set(tabId);
    if (this.isAgentCommandTabId(tabId)) {
      this.userSelectedAgentCommandTabIds.add(tabId);
    }
    if (isClaudeTtyTabId(tabId)) {
      this.unseenClaudeTabIds.update((ids) => ids.filter((id) => id !== tabId));
    }
    this.queueSafe(() => {
      if (tabId === PROBLEMS_TAB_ID) {
        this.teardownResizeTracking();
        return;
      }
      this.observeActiveHostResize();
      void this.ensureActiveTabSession();
      this.mountAgentCommandXtermsIfNeeded();
      this.mountClaudeXtermsIfNeeded();
      this.fitActive();
      const inst = this.xterms.get(tabId);
      if (inst && !this.isAgentCommandTabId(tabId)) {
        inst.terminal.focus();
      }
      this.applyXtermThemes();
    });
  }

  /** Clears a failed spawn or exited shell and tries again (same workspace cwd). */
  retryPtySpawn(tabId: string): void {
    this.ptyTabs.update((list) =>
      list.map((t) =>
        t.id === tabId ? { ...t, spawnError: undefined, exited: false } : t,
      ),
    );
    if (this.activeTabId() === tabId) {
      void this.ensureActiveTabSession();
    }
  }

  onResizeHandleDown(ev: MouseEvent): void {
    if (!this.expanded()) {
      return;
    }
    ev.preventDefault();
    this.endPanelDrag();
    this.panelDrag = { startY: ev.clientY, startH: this.panelHeightPx() };
    this.panelDragListenersActive = true;
    this.panelResizing.set(true);
    window.addEventListener('mousemove', this.boundPanelDragMove);
    window.addEventListener('mouseup', this.boundPanelDragUp);
  }

  private onResizeHandleMove(ev: MouseEvent): void {
    if (this.destroyed) {
      return;
    }
    const drag = this.panelDrag;
    if (!drag) {
      return;
    }
    const delta = drag.startY - ev.clientY;
    const next = Math.min(560, Math.max(120, drag.startH + delta));
    this.panelHeightPx.set(next);
    this.scheduleFit();
  }

  private scheduleFit(): void {
    if (this.destroyed) {
      return;
    }
    if (this.resizeRaf !== 0) {
      cancelAnimationFrame(this.resizeRaf);
    }
    this.resizeRaf = requestAnimationFrame(() => {
      this.resizeRaf = 0;
      if (!this.destroyed) {
        this.fitActive();
      }
    });
  }

  /** Kill Python background run_command jobs when their UI tabs are torn down without closeTab. */
  private async notifyAllAgentCommandTabsClosed(): Promise<void> {
    const tabs = this.agentCommandTabs();
    if (tabs.length === 0) {
      return;
    }
    await Promise.all(
      tabs.map((tab) =>
        this.electron.notifyBackgroundCommandTerminalClosed(tab.conversationId, tab.commandId),
      ),
    );
  }

  private applyPtyCwdTitle(sessionId: string, cwd: string): void {
    const nextCwd = cwd.trim();
    if (!nextCwd) {
      return;
    }
    this.ptyTabs.update((list) =>
      list.map((t) => {
        if (t.sessionId !== sessionId) {
          return t;
        }
        return {
          ...t,
          cwd: nextCwd,
          title: ptyTabTitleFromCwd(nextCwd, !!t.exited),
        };
      }),
    );
  }

  private async ensureActiveTabSession(): Promise<void> {
    if (this.destroyed || !this.expanded() || !this.hasDockPanelContent() || !this.electron.isElectron) {
      return;
    }
    this.queueSafe(() => this.mountAgentCommandXtermsIfNeeded());
    const tabId = this.activeTabId();
    if (!tabId || tabId === PROBLEMS_TAB_ID) {
      return;
    }
    if (this.isAgentCommandTabId(tabId)) {
      return;
    }
    if (isClaudeTtyTabId(tabId)) {
      this.queueSafe(() => this.mountClaudeXtermsIfNeeded());
      return;
    }
    const path = this.workspacePath().trim();
    if (!path) {
      return;
    }
    const tab = this.ptyTabs().find((t) => t.id === tabId);
    if (!tab?.sessionId) {
      if (this.spawningTabs.has(tabId)) {
        return;
      }
      // Do not auto-retry after a failed spawn or a natural exit; require Retry / Relaunch.
      if (tab?.spawnError || tab?.exited) {
        return;
      }
      this.spawningTabs.add(tabId);
      this.ptyTabs.update((list) =>
        list.map((t) => (t.id === tabId ? { ...t, spawnError: undefined, spawning: true } : t)),
      );
      const cols = 80;
      const rows = 24;
      try {
        const workspaceRoot = path;
        const cwd = path;
        console.log('[workspace-terminal] spawn requested', { tabId, workspaceRoot, cwd });
        let spawnTimedOut = false;
        let spawnTimeoutId: ReturnType<typeof setTimeout> | undefined;
        const spawnPromise = this.electron.workspacePtySpawn(workspaceRoot, cwd, cols, rows).then((spawnRes) => {
          if (spawnTimedOut && spawnRes.success) {
            void this.electron.workspacePtyKill(spawnRes.sessionId);
          }
          return spawnRes;
        });
        const timeoutPromise = new Promise<{ success: false; error: string }>((resolve) => {
          spawnTimeoutId = setTimeout(
            () => {
              spawnTimedOut = true;
              resolve({
                success: false as const,
                error:
                  'Timed out waiting for the main process to start a shell after 10s. ' +
                  'Check the Electron main-process console for [workspace-pty] errors.',
              });
            },
            10_000,
          );
        });
        const res = await Promise.race([spawnPromise, timeoutPromise]);
        if (spawnTimeoutId !== undefined) {
          clearTimeout(spawnTimeoutId);
        }
        if (this.destroyed) {
          if (res.success) {
            void this.electron.workspacePtyKill(res.sessionId);
          }
          return;
        }
        if (!res.success) {
          const err = 'error' in res ? res.error : 'Could not start shell.';
          console.warn('[workspace-terminal] spawn failed', { tabId, error: err });
          this.ptyTabs.update((list) =>
            list.map((t) => (t.id === tabId ? { ...t, spawnError: err, spawning: false } : t)),
          );
          return;
        }
        console.log('[workspace-terminal] spawn ok', { tabId, sessionId: res.sessionId });
        const still = this.ptyTabs().find((t) => t.id === tabId);
        if (!still || still.sessionId !== null) {
          void this.electron.workspacePtyKill(res.sessionId);
          return;
        }
        this.ptyTabs.update((list) =>
          list.map((t) =>
            t.id === tabId
              ? {
                  ...t,
                  sessionId: res.sessionId,
                  spawnError: undefined,
                  spawning: false,
                  exited: false,
                  cwd: path,
                  title: ptyTabTitleFromCwd(path),
                }
              : t,
          ),
        );
      } finally {
        this.spawningTabs.delete(tabId);
        this.ptyTabs.update((list) =>
          list.map((t) => (t.id === tabId && t.spawning ? { ...t, spawning: false } : t)),
        );
      }
    }
    if (this.destroyed) {
      return;
    }
    const updated = this.ptyTabs().find((t) => t.id === tabId);
    if (updated?.sessionId) {
      this.queueSafe(() => this.attachOrMountPtyXterm(tabId, updated.sessionId!));
    }
  }

  private attachOrMountPtyXterm(tabId: string, sessionId: string): void {
    const existing = this.xterms.get(tabId);
    if (existing) {
      existing.sessionId = sessionId;
      this.ptySessionToTabId.set(sessionId, tabId);
      this.flushPtyBacklog(tabId, existing);
      return;
    }
    this.mountPtyXtermIfNeeded(tabId, sessionId);
  }

  private flushPtyBacklog(tabId: string, inst: XtermInstance): void {
    const backlog = this.ptyBacklogByTab.get(tabId);
    if (backlog) {
      inst.terminal.write(backlog);
      this.ptyBacklogByTab.delete(tabId);
    }
  }

  private mountPtyXtermIfNeeded(tabId: string, sessionId: string): void {
    if (this.destroyed) {
      return;
    }
    const tab = this.ptyTabs().find((t) => t.id === tabId);
    if (!tab || tab.sessionId !== sessionId) {
      return;
    }
    const host = document.getElementById(this.hostDomId(tabId));
    if (!host) {
      console.warn('[workspace-terminal] mount skipped: host element missing', { tabId });
      // Try once more on the next animation frame in case Angular has not flushed yet.
      requestAnimationFrame(() => {
        if (!this.destroyed && !this.xterms.has(tabId)) {
          const retryHost = document.getElementById(this.hostDomId(tabId));
          const retryTab = this.ptyTabs().find((t) => t.id === tabId);
          if (retryHost && retryTab?.sessionId === sessionId) {
            this.mountPtyXtermIfNeeded(tabId, sessionId);
          }
        }
      });
      return;
    }
    if (this.xterms.has(tabId)) {
      this.attachOrMountPtyXterm(tabId, sessionId);
      return;
    }
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
      fontSize: 13,
      theme: buildXtermThemeFromCssVars(getComputedStyle(document.documentElement)),
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    this.bindXtermCtrlShiftCopy(terminal);
    terminal.open(host);
    terminal.onData((data) => {
      if (this.destroyed) {
        return;
      }
      const live = this.xterms.get(tabId);
      if (!live?.sessionId) {
        return;
      }
      this.electron.workspacePtyWrite(live.sessionId, data);
    });
    if (this.destroyed) {
      terminal.dispose();
      return;
    }
    const inst = { terminal, fit, sessionId };
    this.xterms.set(tabId, inst);
    this.ptySessionToTabId.set(sessionId, tabId);
    this.flushPtyBacklog(tabId, inst);
    try {
      fit.fit();
    } catch {
      /* host may have zero size before layout settles */
    }
    const dims = fit.proposeDimensions();
    if (dims?.cols && dims?.rows) {
      void this.electron.workspacePtyResize(sessionId, dims.cols, dims.rows);
    }
  }

  private disposeXterm(tabId: string): void {
    const inst = this.xterms.get(tabId);
    if (inst) {
      if (inst.sessionId && !inst.sessionId.startsWith(AGENT_COMMAND_XTERM_SESSION_PREFIX)) {
        this.ptySessionToTabId.delete(inst.sessionId);
      }
      inst.terminal.dispose();
      this.xterms.delete(tabId);
    }
    this.ptyBacklogByTab.delete(tabId);
    if (this.isAgentCommandTabId(tabId)) {
      this.agentCommandBacklogByTab.delete(tabId);
    }
  }

  private fitActive(): void {
    if (this.destroyed) {
      return;
    }
    const tabId = this.activeTabId();
    if (!tabId || tabId === PROBLEMS_TAB_ID) {
      return;
    }
    const inst = this.xterms.get(tabId);
    if (!inst) {
      return;
    }
    try {
      inst.fit.fit();
      const dims = inst.fit.proposeDimensions();
      if (dims?.cols && dims?.rows && inst.sessionId && !this.isAgentCommandTabId(tabId)) {
        void this.electron.workspacePtyResize(inst.sessionId, dims.cols, dims.rows);
      }
    } catch {
      /* host may be hidden */
    }
  }

  private applyXtermThemes(): void {
    if (this.destroyed) {
      return;
    }
    const theme = buildXtermThemeFromCssVars(getComputedStyle(document.documentElement));
    for (const inst of this.xterms.values()) {
      inst.terminal.options.theme = theme;
    }
  }

  private observeActiveHostResize(): void {
    if (this.destroyed) {
      return;
    }
    this.resizeObserver?.disconnect();
    const tabId = this.activeTabId();
    if (!tabId) {
      this.resizeObserver = null;
      return;
    }
    const host = document.getElementById(this.hostDomId(tabId));
    if (!host) {
      this.resizeObserver = null;
      return;
    }
    this.resizeObserver = new ResizeObserver(() => {
      if (!this.destroyed) {
        this.scheduleFit();
      }
    });
    this.resizeObserver.observe(host);
  }

  private isAgentCommandTabId(tabId: string): boolean {
    return tabId.startsWith(`${AGENT_COMMAND_TAB_PREFIX}-`);
  }

  private agentCommandTabId(commandId: string): string {
    return `${AGENT_COMMAND_TAB_PREFIX}-${commandId}`;
  }

  private resolvePtyTabIdForSession(sessionId: string): string | undefined {
    const mapped = this.ptySessionToTabId.get(sessionId);
    if (mapped) {
      return mapped;
    }
    if (this.isClaudeSession(sessionId)) {
      return claudeTtyTabId(sessionId);
    }
    return this.ptyTabs().find((t) => t.sessionId === sessionId)?.id;
  }

  private appendCappedBacklog(store: Map<string, string>, key: string, data: string): void {
    if (!key || !data) {
      return;
    }
    const pending = store.get(key) ?? '';
    store.set(key, (pending + data).slice(-WorkspaceTerminalDockComponent.BACKLOG_MAX));
  }

  private agentPreOpenKey(conversationId: string, streamTag: string): string {
    return `${conversationId.trim()}\0${streamTag.trim()}`;
  }

  private findAgentCommandTabByStreamTag(conversationId: string, streamTag: string): AgentCommandTab | undefined {
    const cid = conversationId.trim();
    const tag = streamTag.trim();
    if (!cid || !tag) {
      return undefined;
    }
    return this.agentCommandTabs().find((t) => t.conversationId === cid && t.streamTag === tag);
  }

  private openAgentCommandTab(msg: {
    conversationId: string;
    commandId: string;
    commandText: string;
    cwdLabel: string;
    label: string;
    streamTag: string;
  }): void {
    const conversationId = msg.conversationId.trim();
    const commandId = msg.commandId.trim();
    if (!conversationId || !commandId) {
      return;
    }
    const tabId = this.agentCommandTabId(commandId);
    const title = (msg.label || commandId).trim() || commandId;
    const existing = this.agentCommandTabs().find((t) => t.id === tabId);
    if (!existing) {
      const streamTag = msg.streamTag.trim() || `run-command:${commandId}`;
      this.agentCommandTabs.update((list) => [
        ...list,
        {
          id: tabId,
          commandId,
          conversationId,
          streamTag,
          title,
          status: 'running',
        },
      ]);
      const preOpenKey = this.agentPreOpenKey(conversationId, streamTag);
      const preOpen = this.agentPreOpenBacklog.get(preOpenKey);
      if (preOpen) {
        this.agentPreOpenBacklog.delete(preOpenKey);
      }
      this.queueSafe(() => {
        this.mountAgentCommandXtermsIfNeeded();
        this.withAgentCommandTerminal(tabId, (inst) => {
          inst.terminal.writeln(`\x1b[90m[run_command ${commandId}]\x1b[0m`);
          // Multi-line commands: xterm needs CRLF, and continuation lines get a `>` prompt.
          inst.terminal.writeln(`\x1b[36m$ ${msg.commandText.replace(/\r?\n/g, '\r\n> ')}\x1b[0m`);
          inst.terminal.writeln(`\x1b[90m(cwd: ${msg.cwdLabel || '.'})\x1b[0m`);
          inst.terminal.writeln('');
          if (preOpen) {
            inst.terminal.write(preOpen);
          }
        });
        if (preOpen && !this.xterms.has(tabId)) {
          this.appendCappedBacklog(this.agentCommandBacklogByTab, tabId, preOpen);
        }
      });
    }
    // Don't pop the dock open: a collapsed dock (or another chat's command) gets a badge instead.
    if (!this.expanded() || this.conversationId().trim() !== conversationId) {
      this.unseenAgentCommandTabIds.update((ids) => [...ids.filter((id) => id !== tabId), tabId]);
      return;
    }
    this.activeTabId.set(tabId);
    this.queueSafe(() => {
      this.observeActiveHostResize();
      this.fitActive();
    });
  }

  private forgetUnseenAgentCommandTabs(tabIds: readonly string[]): void {
    const drop = new Set(tabIds);
    this.unseenAgentCommandTabIds.update((ids) => ids.filter((id) => !drop.has(id)));
  }

  private writeAgentCommandChunk(tabId: string, data: string): void {
    if (!data) {
      return;
    }
    const inst = this.xterms.get(tabId);
    if (inst) {
      inst.terminal.write(data);
      return;
    }
    const pending = this.agentCommandBacklogByTab.get(tabId) ?? '';
    this.agentCommandBacklogByTab.set(
      tabId,
      (pending + data).slice(-WorkspaceTerminalDockComponent.BACKLOG_MAX),
    );
  }

  private markAgentCommandComplete(tabId: string, exitCode: number | null): void {
    const status: AgentCommandTab['status'] = exitCode === null ? 'killed' : 'exited';
    this.agentCommandTabs.update((list) =>
      list.map((t) => {
        if (t.id !== tabId) {
          return t;
        }
        const base = t.title.replace(/ \((exited|killed)\)$/, '');
        return {
          ...t,
          status,
          title: `${base} (${status})`,
        };
      }),
    );
    this.withAgentCommandTerminal(tabId, (inst) => {
      inst.terminal.writeln('');
      if (status === 'killed') {
        inst.terminal.writeln('\x1b[31m[Process killed]\x1b[0m');
      } else {
        inst.terminal.writeln(`\x1b[90m[Exit code ${exitCode}]\x1b[0m`);
      }
    });
  }

  private async closeAgentCommandTab(tabId: string): Promise<void> {
    const tab = this.agentCommandTabs().find((t) => t.id === tabId);
    if (!tab) {
      return;
    }
    await this.electron.notifyBackgroundCommandTerminalClosed(tab.conversationId, tab.commandId);
    const wasActive = this.activeTabId() === tabId;
    this.settleDockAfterAgentCommandTabRemoved(this.removeAgentCommandTab(tabId), wasActive);
  }

  /**
   * True while the expanded dock shows this tab for the active chat and the user picked it.
   * A tab the agent auto-focused on open is not watched until the user selects it.
   */
  private isAgentCommandTabWatched(tab: AgentCommandTab): boolean {
    return (
      this.expanded()
      && this.activeTabId() === tab.id
      && this.userSelectedAgentCommandTabIds.has(tab.id)
      && this.conversationId().trim() === tab.conversationId
    );
  }

  /**
   * Drops a run_command tab without telling the backend: the job stays tracked so the agent can
   * still read its output, and no "user closed the tab" note is queued for the agent.
   */
  private dismissAgentCommandTab(tabId: string): void {
    const wasActive = this.activeTabId() === tabId;
    const remainingVisible = this.removeAgentCommandTab(tabId);
    // An auto-focused tab can be dismissed while showing; a background one leaves the dock as is.
    if (wasActive) {
      this.settleDockAfterAgentCommandTabRemoved(remainingVisible, true);
    }
  }

  /** Picks the next tab after a run_command tab is removed, or settles an emptied dock. */
  private settleDockAfterAgentCommandTabRemoved(
    remainingVisible: readonly AgentCommandTab[],
    wasActive: boolean,
  ): void {
    if (wasActive) {
      this.activeTabId.set(this.fallbackTabIdAfterAgentClose(remainingVisible));
    }
    if (this.ptyTabs().length === 0 && remainingVisible.length === 0 && this.claudeTabs().length === 0) {
      if (this.hasWorkspace() && this.showProblemsTab()) {
        this.teardownResizeTracking();
        this.activeTabId.set(PROBLEMS_TAB_ID);
        return;
      }
      this.teardownResizeTracking();
      this.expanded.set(false);
      this.activeTabId.set(null);
      return;
    }
    this.queueSafe(() => {
      this.observeActiveHostResize();
      void this.ensureActiveTabSession();
      this.fitActive();
    });
  }

  /** Disposes a run_command tab's UI state; returns the active chat's remaining command tabs. */
  private removeAgentCommandTab(tabId: string): AgentCommandTab[] {
    this.disposeXterm(tabId);
    this.agentCommandBacklogByTab.delete(tabId);
    this.userSelectedAgentCommandTabIds.delete(tabId);
    this.forgetUnseenAgentCommandTabs([tabId]);
    const remainingAll = this.agentCommandTabs().filter((t) => t.id !== tabId);
    this.agentCommandTabs.set(remainingAll);
    return remainingAll.filter((t) => t.conversationId === this.conversationId().trim());
  }

  private fallbackTabIdAfterAgentClose(remainingVisible: readonly AgentCommandTab[]): string | null {
    return (
      this.ptyTabs()[0]?.id
      ?? remainingVisible[0]?.id
      ?? this.claudeTabs()[0]?.id
      ?? (this.showProblemsTab() ? PROBLEMS_TAB_ID : null)
    );
  }

  private mountAgentCommandXtermsIfNeeded(): void {
    if (this.destroyed) {
      return;
    }
    for (const tab of this.agentCommandTabs()) {
      const host = document.getElementById(this.hostDomId(tab.id));
      if (!host || this.xterms.has(tab.id)) {
        continue;
      }
      const terminal = new Terminal({
        cursorBlink: false,
        disableStdin: true,
        convertEol: true,
        fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
        fontSize: 13,
        theme: buildXtermThemeFromCssVars(getComputedStyle(document.documentElement)),
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      this.bindXtermCtrlShiftCopy(terminal);
      terminal.open(host);
      if (this.destroyed) {
        terminal.dispose();
        return;
      }
      this.xterms.set(tab.id, {
        terminal,
        fit,
        sessionId: `${AGENT_COMMAND_XTERM_SESSION_PREFIX}:${tab.commandId}`,
      });
      fit.fit();
      const backlog = this.agentCommandBacklogByTab.get(tab.id);
      if (backlog) {
        terminal.write(backlog);
        this.agentCommandBacklogByTab.delete(tab.id);
      }
    }
  }

  private withAgentCommandTerminal(tabId: string, fn: (inst: XtermInstance) => void): void {
    const inst = this.xterms.get(tabId);
    if (inst) {
      fn(inst);
      return;
    }
    this.mountAgentCommandXtermsIfNeeded();
    const retry = this.xterms.get(tabId);
    if (retry) {
      fn(retry);
    }
  }

  // ── Claude terminals ──────────────────────────────────────────────────────────────────────────

  /** Live Claude terminal states, for the template. */
  isLiveClaude(tab: ClaudeTerminalTab): boolean {
    return isLiveClaudeState(tab.info.state);
  }

  /** Short state label for a Claude terminal tab. */
  claudeStateLabel(info: ClaudeTtySessionInfo): string {
    switch (info.state) {
      case 'waiting':
        return 'Waiting for your input';
      case 'running':
        return 'Running';
      case 'detached':
        return 'Running (Claude stopped waiting)';
      case 'exited':
        return info.exitCode === 0 ? 'Done' : `Exit code ${info.exitCode ?? '?'}`;
      case 'killed':
        return 'Stopped';
      default:
        return 'Could not start';
    }
  }

  /** Tooltip: the whole command, where it ran, and who ran it. */
  claudeTabTooltip(tab: ClaudeTerminalTab): string {
    const info = tab.info;
    const who = info.subagentName ? `Claude Code (${info.subagentName})` : 'Claude Code';
    const other = info.conversationId !== this.conversationId().trim() ? '\nFrom another conversation' : '';
    return `${who}: ${info.command}\n${info.cwd}\n${this.claudeStateLabel(info)}${other}`;
  }

  isClaudeFromOtherConversation(tab: ClaudeTerminalTab): boolean {
    const cid = this.conversationId().trim();
    return Boolean(cid) && tab.info.conversationId !== cid;
  }

  /** The Stop button on a running Claude terminal (Claude is told the user stopped it). */
  async stopClaudeTab(tabId: string, ev?: Event): Promise<void> {
    ev?.stopPropagation();
    const tab = this.claudeTabs().find((t) => t.id === tabId);
    if (tab && this.isLiveClaude(tab)) {
      await this.electron.claudeTtyKill(tab.sessionId);
    }
  }

  /** Show a live Claude terminal (e.g. from the chat "Open terminal" button), without forcing focus. */
  showClaudeSession(sessionId: string): void {
    const session = this.claudeSessions().find((s) => s.sessionId === sessionId);
    if (!session || !isLiveClaudeState(session.state)) {
      return;
    }
    this.revealClaudeTab(sessionId, false);
  }

  /** Pop the dock open on a Claude terminal (it needs the user). */
  revealClaudeTab(sessionId: string, focus = true): void {
    const tabId = claudeTtyTabId(sessionId);
    if (!this.claudeTabs().some((t) => t.id === tabId)) {
      return;
    }
    this.unseenClaudeTabIds.update((ids) => ids.filter((id) => id !== tabId));
    // A dock dragged down to a sliver would hide the prompt.
    if (this.panelHeightPx() < 160) {
      this.panelHeightPx.set(260);
    }
    this.activeTabId.set(tabId);
    this.expanded.set(true);
    this.queueSafe(() => this.settleRevealedClaudeTab(tabId, focus, 0));
  }

  /**
   * Mount, fit and (maybe) focus a revealed Claude tab. A tab that only just became visible has no pane
   * until the next render, so retry for a few frames.
   */
  private settleRevealedClaudeTab(tabId: string, focus: boolean, attempt: number): void {
    if (this.destroyed || this.activeTabId() !== tabId) {
      return;
    }
    this.mountClaudeXtermsIfNeeded();
    const inst = this.xterms.get(tabId);
    if (!inst) {
      if (attempt < 10) {
        requestAnimationFrame(() => this.settleRevealedClaudeTab(tabId, focus, attempt + 1));
      }
      return;
    }
    this.observeActiveHostResize();
    this.applyXtermThemes();
    this.fitActive();
    // Do not pull the keyboard away from someone typing elsewhere (the tab still opens and pulses).
    const typingElsewhere = Date.now() - this.lastOutsideTypingAt < 2_000;
    if (focus && !typingElsewhere) {
      inst.terminal.focus();
    }
  }

  private isClaudeSession(sessionId: string): boolean {
    return this.claudeSessions().some((s) => s.sessionId === sessionId);
  }

  private isNonPtyTabSelected(): boolean {
    const id = this.activeTabId();
    return Boolean(id && (isClaudeTtyTabId(id) || this.isAgentCommandTabId(id) || id === PROBLEMS_TAB_ID));
  }

  private onWindowKeydown(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    if (!target || target.closest('.workspace-terminal-dock')) {
      return;
    }
    if (target.isContentEditable || target.tagName === 'TEXTAREA' || target.tagName === 'INPUT') {
      this.lastOutsideTypingAt = Date.now();
    }
  }

  private rememberClosedClaudeSession(sessionId: string): void {
    this.closedClaudeSessionIds.delete(sessionId);
    this.closedClaudeSessionIds.add(sessionId);
    if (this.closedClaudeSessionIds.size > WorkspaceTerminalDockComponent.CLOSED_CLAUDE_IDS_MAX) {
      const oldest = this.closedClaudeSessionIds.values().next().value;
      if (oldest !== undefined) {
        this.closedClaudeSessionIds.delete(oldest);
      }
    }
  }

  /** A dock that mounts after commands started (app reload, workspace reopened) picks live ones up again. */
  private async loadClaudeSessions(): Promise<void> {
    if (!this.electron.isElectron || !this.electron.claudeTtyList) {
      return;
    }
    const sessions = await this.electron.claudeTtyList();
    if (this.destroyed) {
      return;
    }
    for (const info of sessions) {
      if (!isLiveClaudeState(info.state)) {
        void this.electron.claudeTtyForget?.(info.sessionId);
        continue;
      }
      if (this.isClaudeSession(info.sessionId) || this.closedClaudeSessionIds.has(info.sessionId)) {
        continue;
      }
      const replay = await this.electron.claudeTtyReplay(info.sessionId);
      if (this.destroyed || this.isClaudeSession(info.sessionId) || this.closedClaudeSessionIds.has(info.sessionId)) {
        continue;
      }
      const visibleInfo: ClaudeTtySessionInfo = info.visible ? info : { ...info, visible: true };
      this.appendCappedBacklog(
        this.ptyBacklogByTab,
        claudeTtyTabId(visibleInfo.sessionId),
        this.claudeHeader(visibleInfo) + replay,
      );
      this.claudeSessions.update((list) => [...list, visibleInfo]);
    }
    // A command that was already waiting for the user when the dock came back still needs them.
    const waiting = this.claudeTabs().find((t) => t.info.state === 'waiting');
    if (waiting) {
      this.revealClaudeTab(waiting.sessionId);
    }
  }

  /** What the tab shows above the output: who ran which command, and where. */
  private claudeHeader(info: ClaudeTtySessionInfo): string {
    const who = info.subagentName ? `Claude Code · ${info.subagentName}` : 'Claude Code';
    const command = info.command.replace(/\r?\n/g, '\r\n> ');
    return `\x1b[90m[${who}]\x1b[0m\r\n\x1b[36m$ ${command}\x1b[0m\r\n\x1b[90m(cwd: ${info.cwd})\x1b[0m\r\n\r\n`;
  }

  private onClaudeTtyState(ev: ClaudeTtyStateEvent): void {
    const incoming = ev.session;
    const sessionId = incoming.sessionId;
    if (this.closedClaudeSessionIds.has(sessionId)) {
      return;
    }
    const tabId = claudeTtyTabId(sessionId);
    // Auto-close completed runs so finished Claude terminals do not pile up in the tab strip.
    if (!isLiveClaudeState(incoming.state)) {
      this.autoCloseClaudeSession(sessionId);
      return;
    }
    const prev = this.claudeSessions().find((s) => s.sessionId === sessionId);
    const info: ClaudeTtySessionInfo = incoming.visible ? incoming : { ...incoming, visible: true };
    if (!prev) {
      this.appendCappedBacklog(this.ptyBacklogByTab, tabId, this.claudeHeader(info));
      this.claudeSessions.update((list) => [...list, info]);
    } else {
      this.claudeSessions.update((list) => list.map((s) => (s.sessionId === sessionId ? info : s)));
    }

    if (ev.reveal) {
      this.revealClaudeTab(sessionId);
      return;
    }
    if (!prev) {
      if (!this.expanded()) {
        this.unseenClaudeTabIds.update((ids) => [...ids.filter((id) => id !== tabId), tabId]);
      }
      this.queueSafe(() => this.mountClaudeXtermsIfNeeded());
    }
  }

  private autoCloseClaudeSession(sessionId: string): void {
    const tabId = claudeTtyTabId(sessionId);
    const wasActive = this.activeTabId() === tabId;
    this.rememberClosedClaudeSession(sessionId);
    this.disposeXterm(tabId);
    this.osc7RemainderBySession.delete(sessionId);
    this.unseenClaudeTabIds.update((ids) => ids.filter((id) => id !== tabId));
    this.claudeSessions.update((list) => list.filter((s) => s.sessionId !== sessionId));
    void this.electron.claudeTtyForget?.(sessionId);
    if (wasActive) {
      this.settleDockAfterClaudeTabRemoved(false);
    }
  }

  private async closeClaudeTab(tabId: string): Promise<void> {
    const tab = this.claudeTabs().find((t) => t.id === tabId);
    if (!tab) {
      return;
    }
    if (this.isLiveClaude(tab)) {
      const choice = await this.themedConfirm.open(activeTerminalClosePrompt(tab.title));
      if (choice !== 'confirm' || this.destroyed || !this.isClaudeSession(tab.sessionId)) {
        return;
      }
      // Mark closed before killing so the `killed` state event emitted during kill does not race
      // `autoCloseClaudeSession` against this explicit close (which wants focus on the next tab).
      this.rememberClosedClaudeSession(tab.sessionId);
      // Ends the command; Claude is told the user closed its terminal.
      await this.electron.workspacePtyKill(tab.sessionId);
      if (this.destroyed) {
        return;
      }
    } else {
      this.rememberClosedClaudeSession(tab.sessionId);
    }
    // Main drops it too (a running one once it has exited), so a dock that mounts again does not bring it back.
    void this.electron.claudeTtyForget?.(tab.sessionId);
    const wasActive = this.activeTabId() === tabId;
    this.disposeXterm(tabId);
    this.osc7RemainderBySession.delete(tab.sessionId);
    this.unseenClaudeTabIds.update((ids) => ids.filter((id) => id !== tabId));
    this.claudeSessions.update((list) => list.filter((s) => s.sessionId !== tab.sessionId));
    if (wasActive) {
      this.settleDockAfterClaudeTabRemoved(true);
    }
  }

  private settleDockAfterClaudeTabRemoved(focusNext: boolean): void {
    const next = this.ptyTabs()[0]?.id ?? this.claudeTabs()[0]?.id ?? this.agentCommandTabsForConversation()[0]?.id;
    if (next) {
      if (focusNext) {
        this.selectTab(next);
        return;
      }
      this.activeTabId.set(next);
      this.queueSafe(() => {
        if (!this.expanded()) {
          return;
        }
        this.observeActiveHostResize();
        void this.ensureActiveTabSession();
        this.mountAgentCommandXtermsIfNeeded();
        this.mountClaudeXtermsIfNeeded();
        this.fitActive();
        this.applyXtermThemes();
      });
    } else if (this.hasWorkspace() && this.showProblemsTab()) {
      this.teardownResizeTracking();
      this.activeTabId.set(PROBLEMS_TAB_ID);
    } else {
      this.teardownResizeTracking();
      this.activeTabId.set(null);
      this.expanded.set(false);
    }
  }

  /** Interactive xterms for Claude terminals whose pane exists (output buffered until then). */
  private mountClaudeXtermsIfNeeded(): void {
    if (this.destroyed) {
      return;
    }
    for (const tab of this.claudeTabs()) {
      const host = document.getElementById(this.hostDomId(tab.id));
      if (!host) {
        continue;
      }
      const mounted = this.xterms.get(tab.id);
      if (mounted) {
        // Re-attach the xterm element if Angular recreated its host node.
        const el = mounted.terminal.element;
        if (el && el.parentElement !== host) {
          host.appendChild(el);
        }
        continue;
      }
      const terminal = new Terminal({
        cursorBlink: true,
        fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
        fontSize: 13,
        theme: buildXtermThemeFromCssVars(getComputedStyle(document.documentElement)),
      });
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      this.bindXtermCtrlShiftCopy(terminal);
      terminal.open(host);
      const tabId = tab.id;
      terminal.onData((data) => {
        if (this.destroyed) {
          return;
        }
        const live = this.xterms.get(tabId);
        if (live?.sessionId) {
          this.electron.workspacePtyWrite(live.sessionId, data);
        }
      });
      const live = isLiveClaudeState(tab.info.state);
      const inst: XtermInstance = { terminal, fit, sessionId: live ? tab.sessionId : '' };
      this.xterms.set(tabId, inst);
      if (live) {
        this.ptySessionToTabId.set(tab.sessionId, tabId);
      }
      this.flushPtyBacklog(tabId, inst);
      if (this.activeTabId() === tabId && this.expanded()) {
        try {
          fit.fit();
          const dims = fit.proposeDimensions();
          if (live && dims?.cols && dims?.rows) {
            void this.electron.workspacePtyResize(tab.sessionId, dims.cols, dims.rows);
          }
        } catch {
          /* host not laid out yet */
        }
      }
    }
  }

  hostDomId(tabId: string): string {
    return `workspace-term-host-${tabId}`;
  }

  isProblemsTabId(tabId: string): boolean {
    return tabId === PROBLEMS_TAB_ID;
  }

  protected onRevealEditorDiagnostic(d: LspEditorDiagnostic): void {
    this.revealEditorDiagnostic.emit(d);
  }

  /**
   * Ctrl+Shift+C copies the current selection (terminal-style); does not forward the chord to the PTY.
   */
  private bindXtermCtrlShiftCopy(terminal: Terminal): void {
    terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      if (e.type !== 'keydown') {
        return true;
      }
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) {
        return true;
      }
      if (e.code !== 'KeyC' && e.key !== 'c' && e.key !== 'C') {
        return true;
      }
      e.preventDefault();
      const text = terminal.getSelection();
      if (text) {
        void navigator.clipboard.writeText(text).catch(() => {});
      }
      return false;
    });
  }
}
