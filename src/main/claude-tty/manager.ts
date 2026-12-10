/**
 * Claude terminals: Claude Code's approved Bash / PowerShell commands run in real terminals that the
 * dock can show and the user can type into.
 *
 * How a command gets here (see `docs` in `intercept.ts`): when ValkAde approves a Bash / PowerShell call
 * it answers Claude Code with a replacement command ({@link ClaudeTtyManager.prepareCall}). That runs a
 * small helper (`helper/valkade-tty.ts`) inside Claude's own shell; the helper calls the loopback
 * broker, which hands the call to {@link ClaudeTtyManager.run}. The original command runs in a PTY here;
 * its output (as plain text) and exit code stream back to the helper, so Claude sees an ordinary result.
 *
 * The terminal starts hidden. It is shown in the tab strip when it runs for a while or in the
 * background, and the dock pops open on it whenever it seems to wait for input. If Claude stops
 * waiting for it (Stop, a timeout, the end of the turn), the command keeps running in its tab.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { IPty } from 'node-pty';
import {
  createInputWaitDetector,
  createPlainTextStream,
  isTerminalAutoReply,
  predictInteractiveCommand,
  type ClaudeCliInteractiveTerminalMode,
  type ClaudeTtyRunMessage,
  type ClaudeTtySessionInfo,
  type ClaudeTtyShellKind,
  type ClaudeTtyStateEvent,
  type InputWaitDetector,
  type PlainTextStream,
} from '../../shared';
import type { ExternalPtySessionHooks } from '../ipc/handlers/workspace-pty';
import {
  buildWrappedCommand,
  callFilePaths,
  removeCallFiles,
  scriptLaunch,
  shellKindForTool,
  writeCallFiles,
  type CallFiles,
  type ShellLaunch,
} from './shell';

/** Terminal size before the dock shows (and fits) it; wide so long lines are not wrapped for Claude. */
export const HIDDEN_COLS = 220;
export const HIDDEN_ROWS = 40;
/** Raw output kept per session for the dock (oldest dropped first). */
export const REPLAY_MAX_CHARS = 512 * 1024;
/** A hidden command still running after this long gets a tab (with an unseen badge, not popped open). */
export const SHOW_AFTER_MS = 10_000;
/** How often a running command is checked for "waiting for input". */
export const WAIT_POLL_MS = 250;
/** Finished sessions stay in the recent list (and replayable) this long. */
export const RECENT_TTL_MS = 10 * 60 * 1000;
/** Unclaimed calls (Claude never ran the replacement command) are dropped after this long. */
export const UNCLAIMED_CALL_TTL_MS = 15 * 60 * 1000;

export const USER_INTERACTED_NOTE = '[ValkAde] The user typed into this command in its terminal tab.';
export const USER_CLOSED_NOTE = "[ValkAde] The user closed this command's terminal tab, which ended it.";
export const USER_STOPPED_NOTE = '[ValkAde] The user stopped this command from its terminal tab.';

/** What the helper connection receives; the broker writes it out as NDJSON. */
export interface RunSink {
  send(message: ClaudeTtyRunMessage): void;
  end(): void;
}

export interface ClaudeTtyDeps {
  spawn(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number }): IPty;
  attach(
    sessionId: string,
    term: IPty,
    meta: { workspaceRoot: string; cwd: string; shell: string; cols: number; rows: number; label?: string; owner?: 'claude' },
    hooks: ExternalPtySessionHooks,
  ): void;
  kill(sessionId: string): boolean;
  /** Tell the renderer about a session change. */
  notify(event: ClaudeTtyStateEvent): void;
  /** A command needs the user: draw attention to the window if it is not focused. */
  attention(): void;
  now(): number;
  tmpDir(): string;
  execPath(): string;
  /** Path of the compiled helper script, or `null` if it is missing (the feature then stays off). */
  helperPath(): string | null;
  resolveShell(kind: ClaudeTtyShellKind): ShellLaunch | null;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface ClaudeTtyTurnOptions {
  conversationId: string;
  workspaceRoot: string;
  mode: ClaudeCliInteractiveTerminalMode;
}

interface Turn extends ClaudeTtyTurnOptions {
  callKeys: Set<string>;
}

interface PendingCall {
  turnKey: string;
  conversationId: string;
  workspaceRoot: string;
  toolUseId: string;
  kind: ClaudeTtyShellKind;
  command: string;
  description?: string;
  background: boolean;
  /** Recorded when Claude reports a background task id before the helper connects to `/claude-tty/run`. */
  backgroundId?: string;
  subagentName?: string;
  predicted: boolean;
  files: CallFiles;
  launch: ShellLaunch;
  createdAt: number;
}

interface Session {
  info: ClaudeTtySessionInfo;
  files: CallFiles;
  replay: string[];
  replayChars: number;
  detector: InputWaitDetector;
  text: PlainTextStream;
  sink: RunSink | null;
  pollTimer: unknown;
  showTimer: unknown;
  disposeTimer: unknown;
  backgroundId?: string;
  /** Ended from the dock's Stop button (not by closing the tab, not by Claude). */
  stoppedByUser?: boolean;
  /** The dock closed its tab while it was running: drop it as soon as it has exited. */
  forgetOnExit?: boolean;
}

function commandLabel(command: string): string {
  const firstLine = command.trim().split(/\r?\n/)[0] ?? '';
  return firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine;
}

/** Claude's command environment for the terminal, minus the helper's own variables. */
export function terminalEnv(env: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') {
      continue;
    }
    const upper = key.toUpperCase();
    if (upper === 'ELECTRON_RUN_AS_NODE' || upper.startsWith('VALKADE_TTY_')) {
      continue;
    }
    out[key] = value;
  }
  out['TERM'] = 'xterm-256color';
  // Claude cannot page through `less`; keep pagers out of its way. Editors still open (the user can use them).
  out['PAGER'] = 'cat';
  out['GIT_PAGER'] = 'cat';
  return out;
}

export class ClaudeTtyManager {
  private readonly turns = new Map<string, Turn>();
  private readonly calls = new Map<string, PendingCall>();
  /** Unclaimed call keys stopped via `TaskStop` before the helper connected (mapped to cancelledAt). */
  private readonly cancelledCalls = new Map<string, number>();
  private readonly sessions = new Map<string, Session>();
  /** `${conversationId}\0${backgroundId}` → session id. */
  private readonly backgroundSessions = new Map<string, string>();
  /** `tool_use` id → session id. */
  private readonly toolUseSessions = new Map<string, string>();

  constructor(private readonly deps: ClaudeTtyDeps) {}

  /** Start routing a Claude Code turn's commands to terminals. Returns the turn key. */
  beginTurn(opts: ClaudeTtyTurnOptions): string {
    const turnKey = randomBytes(12).toString('hex');
    this.turns.set(turnKey, { ...opts, callKeys: new Set() });
    return turnKey;
  }

  /** The turn ended: drop calls Claude never ran. Running terminals keep going. */
  endTurn(turnKey: string): void {
    const turn = this.turns.get(turnKey);
    if (!turn) {
      return;
    }
    this.turns.delete(turnKey);
    for (const callKey of turn.callKeys) {
      const call = this.calls.get(callKey);
      if (call) {
        this.calls.delete(callKey);
        void removeCallFiles(call.files);
      }
    }
  }

  hasTurn(turnKey: string): boolean {
    return this.turns.has(turnKey);
  }

  /** True while at least one prepared call from `turnKey` has not yet connected via the helper. */
  hasPendingCalls(turnKey: string): boolean {
    return (this.turns.get(turnKey)?.callKeys.size ?? 0) > 0;
  }

  /**
   * Replacement input for an approved Bash / PowerShell call, or `null` to let Claude Code run it
   * itself (feature off for this command, unknown shell, helper missing…).
   */
  async prepareCall(
    turnKey: string,
    call: { toolName: string; input: unknown; toolUseId: string; subagentName?: string },
  ): Promise<Record<string, unknown> | null> {
    const turn = this.turns.get(turnKey);
    const kind = shellKindForTool(call.toolName);
    if (!turn || !kind || turn.mode === 'off') {
      return null;
    }
    const input = call.input && typeof call.input === 'object' && !Array.isArray(call.input) ? (call.input as Record<string, unknown>) : null;
    const command = typeof input?.['command'] === 'string' ? input['command'] : '';
    if (!input || !command.trim()) {
      return null;
    }
    const predicted = predictInteractiveCommand(command);
    if (turn.mode === 'interactive' && !predicted) {
      return null;
    }
    const helperPath = this.deps.helperPath();
    const shell = this.deps.resolveShell(kind);
    if (!helperPath || !shell) {
      return null;
    }
    this.pruneUnclaimedCalls();
    const callKey = randomBytes(12).toString('hex');
    const files = callFilePaths(this.deps.tmpDir(), callKey, kind);
    const launch = scriptLaunch(kind, shell, files.scriptPath);
    try {
      await writeCallFiles(files, kind, command, launch);
    } catch (err) {
      console.warn('[claude-tty] could not write the command script; Claude runs it itself:', err);
      void removeCallFiles(files);
      return null;
    }
    const description = typeof input['description'] === 'string' ? input['description'].trim() : '';
    this.calls.set(callKey, {
      turnKey,
      conversationId: turn.conversationId,
      workspaceRoot: turn.workspaceRoot,
      toolUseId: call.toolUseId,
      kind,
      command,
      ...(description ? { description } : {}),
      background: input['run_in_background'] === true,
      ...(call.subagentName ? { subagentName: call.subagentName } : {}),
      predicted,
      files,
      launch,
      createdAt: this.deps.now(),
    });
    turn.callKeys.add(callKey);
    return {
      ...input,
      command: buildWrappedCommand(kind, { execPath: this.deps.execPath(), helperPath, callKey, files }),
    };
  }

  /** The helper asked to run `callKey`: start the terminal and stream to `sink` until it exits. */
  run(callKey: string, request: { cwd: string; env: Record<string, string> }, sink: RunSink): { sessionId: string } | null {
    if (this.cancelledCalls.delete(callKey)) {
      // `TaskStop` cancelled this call before the helper connected: return an interrupted result
      // instead of `fallback`, which would otherwise race `removeCallFiles` and run the command plain.
      sink.send({ type: 'result', exitCode: 130 });
      sink.end();
      return null;
    }
    const call = this.calls.get(callKey);
    if (!call) {
      sink.send({ type: 'fallback', reason: 'unknown call' });
      sink.end();
      return null;
    }
    this.calls.delete(callKey);
    this.turns.get(call.turnKey)?.callKeys.delete(callKey);

    const cwd = request.cwd && existsSync(request.cwd) ? request.cwd : call.workspaceRoot;
    const sessionId = `cpty-${randomBytes(9).toString('hex')}`;
    let term: IPty;
    try {
      term = this.deps.spawn(call.launch.file, call.launch.args, {
        cwd,
        env: terminalEnv(request.env),
        cols: HIDDEN_COLS,
        rows: HIDDEN_ROWS,
      });
    } catch (err) {
      console.warn('[claude-tty] terminal failed to start; Claude runs the command itself:', err);
      sink.send({ type: 'fallback', reason: 'terminal failed to start' });
      sink.end();
      return null;
    }

    const now = this.deps.now();
    const show = call.predicted || call.background;
    const session: Session = {
      info: {
        sessionId,
        conversationId: call.conversationId,
        toolUseId: call.toolUseId,
        ...(call.subagentName ? { subagentName: call.subagentName } : {}),
        command: call.command,
        ...(call.description ? { description: call.description } : {}),
        cwd,
        shellKind: call.kind,
        background: call.background,
        state: 'running',
        visible: show,
        interacted: false,
        detached: false,
        createdAt: now,
      },
      files: call.files,
      replay: [],
      replayChars: 0,
      detector: createInputWaitDetector(),
      text: createPlainTextStream(),
      sink,
      pollTimer: null,
      showTimer: null,
      disposeTimer: null,
    };
    this.sessions.set(sessionId, session);
    this.toolUseSessions.set(call.toolUseId, sessionId);
    if (call.backgroundId) {
      session.backgroundId = call.backgroundId;
      this.backgroundSessions.set(`${call.conversationId}\0${call.backgroundId}`, sessionId);
    }

    // Tell the dock first: the PTY's first output follows on the same channel.
    this.deps.notify({ session: { ...session.info }, ...(call.predicted ? { reveal: true } : {}) });
    if (call.predicted) {
      this.deps.attention();
    }

    this.deps.attach(
      sessionId,
      term,
      {
        workspaceRoot: call.workspaceRoot,
        cwd,
        shell: call.launch.file,
        cols: HIDDEN_COLS,
        rows: HIDDEN_ROWS,
        label: `Claude: ${commandLabel(call.command)}`,
        owner: 'claude',
      },
      {
        onData: (data) => this.onData(session, data),
        onWrite: (data) => {
          // The dock's terminal answers a program's queries (cursor position…) by itself: not the user.
          if (!isTerminalAutoReply(data)) {
            this.onUserInput(session);
          }
        },
        onExit: (exitCode, _signal, removed) => this.onExit(session, exitCode, removed),
      },
    );

    session.pollTimer = this.deps.setInterval(() => this.pollWaiting(session), WAIT_POLL_MS);
    if (!show) {
      session.showTimer = this.deps.setTimeout(() => {
        session.showTimer = null;
        if (this.isLive(session) && !session.info.visible) {
          this.update(session, { visible: true });
        }
      }, SHOW_AFTER_MS);
    }
    return { sessionId };
  }

  /** The helper's connection closed before the command finished (Claude stopped waiting for it). */
  helperClosed(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || !session.sink) {
      return;
    }
    session.sink = null;
    if (this.isLive(session)) {
      // A command waiting at its prompt keeps waiting: only the user can answer it now.
      this.update(session, {
        detached: true,
        visible: true,
        ...(session.info.state === 'waiting' ? {} : { state: 'detached' as const }),
      });
    }
  }

  /** Claude reported the background id of a command (`run_in_background`, or moved there by its timeout). */
  setBackgroundId(conversationId: string, toolUseId: string, backgroundId: string): void {
    if (!backgroundId || !toolUseId) {
      return;
    }
    const sessionId = this.toolUseSessions.get(toolUseId);
    const session = sessionId ? this.sessions.get(sessionId) : undefined;
    if (session) {
      session.backgroundId = backgroundId;
      this.backgroundSessions.set(`${conversationId}\0${backgroundId}`, session.info.sessionId);
      if (this.isLive(session) && !session.info.visible) {
        this.update(session, { visible: true });
      }
      return;
    }
    // `run_in_background: true` reports its task id immediately, before the helper finishes booting
    // and connects to `/claude-tty/run`: stash it on the pending call so `run()` binds it on arrival.
    for (const call of this.calls.values()) {
      if (call.toolUseId === toolUseId && call.conversationId === conversationId) {
        call.backgroundId = backgroundId;
        call.background = true;
        return;
      }
    }
  }

  /** Claude stopped a background task (`TaskStop`): end its terminal too. */
  killBackground(conversationId: string, backgroundId: string): boolean {
    const key = `${conversationId}\0${backgroundId}`;
    const sessionId = this.backgroundSessions.get(key);
    if (sessionId) {
      this.backgroundSessions.delete(key);
      return this.kill(sessionId);
    }
    for (const [callKey, call] of this.calls) {
      if (call.conversationId === conversationId && call.backgroundId === backgroundId) {
        this.calls.delete(callKey);
        this.turns.get(call.turnKey)?.callKeys.delete(callKey);
        this.cancelledCalls.set(callKey, this.deps.now());
        void removeCallFiles(call.files);
        return true;
      }
    }
    return false;
  }

  /** End a running command; `byUser` when the user pressed Stop on its tab (Claude is told). */
  kill(sessionId: string, byUser = false): boolean {
    const session = this.sessions.get(sessionId);
    if (!session || !this.isLive(session)) {
      return false;
    }
    if (byUser) {
      session.stoppedByUser = true;
    }
    return this.deps.kill(sessionId);
  }

  /** Raw output for a dock tab that mounts after the command started. */
  replay(sessionId: string): string {
    return this.sessions.get(sessionId)?.replay.join('') ?? '';
  }

  /** Every session the dock may show: running, detached, or finished within {@link RECENT_TTL_MS}. */
  list(): ClaudeTtySessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info })).sort((a, b) => a.createdAt - b.createdAt);
  }

  /** The user opened a hidden session from the recent list. */
  markVisible(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session && !session.info.visible) {
      this.update(session, { visible: true });
    }
  }

  /**
   * The dock closed a session's tab: forget it. A running one (its close also ends it) is forgotten when
   * it exits, so a dock that mounts again does not bring back a tab the user closed.
   */
  forget(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    if (this.isLive(session)) {
      session.forgetOnExit = true;
      return;
    }
    this.dispose(session);
  }

  /** App quit: the PTYs die with workspace-pty's kill-all; drop timers and temp files. */
  shutdown(): void {
    for (const session of [...this.sessions.values()]) {
      this.stopTimers(session);
      void removeCallFiles(session.files);
    }
    for (const call of this.calls.values()) {
      void removeCallFiles(call.files);
    }
    this.sessions.clear();
    this.calls.clear();
    this.cancelledCalls.clear();
    this.turns.clear();
    this.backgroundSessions.clear();
    this.toolUseSessions.clear();
  }

  // ── internals ──────────────────────────────────────────────────────────────────────────────────

  private isLive(session: Session): boolean {
    const s = session.info.state;
    return s === 'running' || s === 'waiting' || s === 'detached';
  }

  private update(session: Session, patch: Partial<ClaudeTtySessionInfo>, reveal = false): void {
    session.info = { ...session.info, ...patch };
    this.deps.notify({ session: { ...session.info }, ...(reveal ? { reveal: true } : {}) });
  }

  private onData(session: Session, data: string): void {
    session.replay.push(data);
    session.replayChars += data.length;
    while (session.replayChars > REPLAY_MAX_CHARS && session.replay.length > 1) {
      session.replayChars -= session.replay.shift()!.length;
    }
    session.detector.output(data, this.deps.now());
    const text = session.text.push(data);
    if (text && session.sink) {
      session.sink.send({ type: 'out', text });
    }
  }

  private onUserInput(session: Session): void {
    session.detector.input(this.deps.now());
    const patch: Partial<ClaudeTtySessionInfo> = {};
    if (!session.info.interacted) {
      patch.interacted = true;
    }
    if (session.info.state === 'waiting') {
      patch.state = session.sink ? 'running' : 'detached';
    }
    if (Object.keys(patch).length > 0) {
      this.update(session, patch);
    }
  }

  private pollWaiting(session: Session): void {
    if (session.info.state !== 'running' && session.info.state !== 'waiting' && session.info.state !== 'detached') {
      return;
    }
    const waiting = session.detector.poll(this.deps.now()) !== null;
    if (waiting && session.info.state !== 'waiting') {
      // Always pop the dock open on it: the command is stuck until someone answers.
      this.update(session, { state: 'waiting', visible: true }, true);
      this.deps.attention();
    } else if (!waiting && session.info.state === 'waiting') {
      this.update(session, { state: session.sink ? 'running' : 'detached' });
    }
  }

  private onExit(session: Session, exitCode: number | null, removed: boolean): void {
    this.stopTimers(session);
    const tail = session.text.end();
    const sink = session.sink;
    session.sink = null;
    const ended = removed || session.stoppedByUser === true;
    const code = ended ? 130 : exitCode ?? 1;
    if (sink) {
      if (tail) {
        sink.send({ type: 'out', text: `${tail}\n` });
      }
      const notes = [
        removed ? USER_CLOSED_NOTE : session.stoppedByUser ? USER_STOPPED_NOTE : '',
        session.info.interacted ? USER_INTERACTED_NOTE : '',
      ].filter(Boolean);
      sink.send({ type: 'result', exitCode: code, ...(notes.length > 0 ? { note: notes.join('\n') } : {}) });
      sink.end();
    }
    this.update(session, { state: ended ? 'killed' : 'exited', exitCode: ended ? null : exitCode });
    // The replacement command reads the cwd file after the helper exits; nobody will when it is gone.
    void removeCallFiles(session.files, { keepCwdFile: Boolean(sink) });
    if (session.forgetOnExit) {
      this.dispose(session);
      return;
    }
    session.disposeTimer = this.deps.setTimeout(() => this.dispose(session), RECENT_TTL_MS);
  }

  private stopTimers(session: Session): void {
    if (session.pollTimer !== null) {
      this.deps.clearInterval(session.pollTimer);
      session.pollTimer = null;
    }
    if (session.showTimer !== null) {
      this.deps.clearTimeout(session.showTimer);
      session.showTimer = null;
    }
  }

  private dispose(session: Session): void {
    this.stopTimers(session);
    if (session.disposeTimer !== null) {
      this.deps.clearTimeout(session.disposeTimer);
      session.disposeTimer = null;
    }
    const id = session.info.sessionId;
    this.sessions.delete(id);
    if (this.toolUseSessions.get(session.info.toolUseId) === id) {
      this.toolUseSessions.delete(session.info.toolUseId);
    }
    if (session.backgroundId) {
      this.backgroundSessions.delete(`${session.info.conversationId}\0${session.backgroundId}`);
    }
  }

  private pruneUnclaimedCalls(): void {
    const cutoff = this.deps.now() - UNCLAIMED_CALL_TTL_MS;
    for (const [key, call] of this.calls) {
      if (call.createdAt < cutoff) {
        this.calls.delete(key);
        this.turns.get(call.turnKey)?.callKeys.delete(key);
        void removeCallFiles(call.files);
      }
    }
    for (const [key, cancelledAt] of this.cancelledCalls) {
      if (cancelledAt < cutoff) {
        this.cancelledCalls.delete(key);
      }
    }
  }
}
