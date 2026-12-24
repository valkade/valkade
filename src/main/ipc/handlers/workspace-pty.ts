import { existsSync } from 'fs';
import { randomUUID } from 'crypto';
import { ipcMain } from 'electron';
import * as path from 'path';
import * as pty from 'node-pty';
import { assertTrustedMainRenderer } from '../assert-trusted-renderer';
import { pythonLogIngestFetch } from '../../python/http-client';
import { mainState } from '../../state';
import { envForChildProcess } from '../../utils/filter-sensitive-env';
import { readPtyProcessCwd } from '../../utils/pty-process-cwd';
import { isSameWorkspaceRootPath } from '../../utils/workspace-entry-transfer';
import { validateWorkspacePtyCwd } from '../../utils/workspace-pty-cwd';
import { notifyWorkspaceTreeRefresh } from '../../workspace/emit-files-changed';

const sessions = new Map<string, pty.IPty>();
/** PTY session id → workspace root (for debounced file-tree refresh after shell output). */
const sessionWorkspaceRoots = new Map<string, string>();
/** Last known filesystem cwd per session (tab titles follow the base folder). */
const sessionLastCwd = new Map<string, string>();
/** Shell binary and dimensions per session (for sidecar re-sync after restart). */
const sessionMeta = new Map<
  string,
  { shell: string; cols: number; rows: number; label?: string; owner?: 'claude' }
>();
/** Incomplete OSC 7 prefix per PTY session (sequences can split across chunks). */
const osc7RemainderBySession = new Map<string, string>();
const ptyTreeRefreshTimers = new Map<string, NodeJS.Timeout>();
/** Main-owned sessions (Claude terminals): callbacks for their output, exit and the user's keystrokes. */
const externalSessionHooks = new Map<string, ExternalPtySessionHooks>();
export const PTY_TREE_REFRESH_IDLE_MS = 1_500;
export const PTY_CWD_POLL_MS = 750;
let cwdPollTimer: NodeJS.Timeout | null = null;

const OSC7_RE = /\x1b\]7;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
const OSC7_REMAINDER_MAX = 2_048;

function cwdFromOsc7Payload(payload: string): string | null {
  const trimmed = payload.trim();
  if (!trimmed.startsWith('file:')) {
    return null;
  }
  try {
    const url = new URL(trimmed);
    let pathname = decodeURIComponent(url.pathname);
    if (/^\/[A-Za-z]:/.test(pathname)) {
      pathname = pathname.slice(1);
    }
    return pathname.trim() || null;
  } catch {
    const m = trimmed.match(/^file:\/\/[^/]*(\/.*)$/);
    if (!m?.[1]) {
      return null;
    }
    try {
      return decodeURIComponent(m[1]);
    } catch {
      return m[1];
    }
  }
}

function incompleteOsc7Remainder(tail: string): string {
  const start = tail.lastIndexOf('\x1b]7;');
  if (start >= 0) {
    return tail.slice(start, start + OSC7_REMAINDER_MAX);
  }
  if (tail.endsWith('\x1b]7')) {
    return '\x1b]7';
  }
  if (tail.endsWith('\x1b]')) {
    return '\x1b]';
  }
  if (tail.endsWith('\x1b')) {
    return '\x1b';
  }
  return '';
}

function consumeOsc7CwdChunk(
  remainder: string,
  chunk: string,
): { cwd: string | null; remainder: string } {
  const combined = `${remainder}${chunk}`;
  if (!combined.includes('\x1b')) {
    return { cwd: null, remainder: '' };
  }
  OSC7_RE.lastIndex = 0;
  let last: string | null = null;
  let lastCompleteEnd = 0;
  let match: RegExpExecArray | null = OSC7_RE.exec(combined);
  while (match) {
    const cwd = cwdFromOsc7Payload(match[1] ?? '');
    if (cwd) {
      last = cwd;
    }
    lastCompleteEnd = match.index + match[0].length;
    match = OSC7_RE.exec(combined);
  }
  return { cwd: last, remainder: incompleteOsc7Remainder(combined.slice(lastCompleteEnd)) };
}

function postWorkspacePtyToPython(urlPath: string, body: Record<string, unknown>): void {
  void pythonLogIngestFetch(urlPath, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {
    /* ignore sidecar offline / startup race */
  });
}

function isCurrentWatchedWorkspace(workspaceRoot: string): boolean {
  const watched = mainState.activeWorkspaceWatcher?.workspacePath?.trim() ?? '';
  if (!watched || !workspaceRoot.trim()) {
    return false;
  }
  return isSameWorkspaceRootPath(watched, workspaceRoot.trim());
}

function schedulePtyWorkspaceTreeRefresh(sessionId: string, workspaceRoot: string): void {
  const root = workspaceRoot.trim();
  if (!root || !isCurrentWatchedWorkspace(root)) {
    return;
  }
  const existing = ptyTreeRefreshTimers.get(sessionId);
  if (existing) {
    clearTimeout(existing);
  }
  ptyTreeRefreshTimers.set(
    sessionId,
    setTimeout(() => {
      ptyTreeRefreshTimers.delete(sessionId);
      void notifyWorkspaceTreeRefresh(root);
    }, PTY_TREE_REFRESH_IDLE_MS),
  );
}

function clearPtyWorkspaceTreeRefresh(sessionId: string): void {
  sessionWorkspaceRoots.delete(sessionId);
  sessionLastCwd.delete(sessionId);
  sessionMeta.delete(sessionId);
  osc7RemainderBySession.delete(sessionId);
  const timer = ptyTreeRefreshTimers.get(sessionId);
  if (timer) {
    clearTimeout(timer);
    ptyTreeRefreshTimers.delete(sessionId);
  }
}

/** Re-register live user PTY sessions with the Python sidecar after a sidecar restart. */
export function resyncWorkspacePtySessionsToPython(): void {
  for (const [sessionId, term] of sessions) {
    const workspaceRoot = sessionWorkspaceRoots.get(sessionId) ?? '';
    const cwd = sessionLastCwd.get(sessionId) ?? workspaceRoot;
    const meta = sessionMeta.get(sessionId);
    postWorkspacePtyToPython('/workspace-pty/register', {
      sessionId,
      workspaceRoot,
      cwd,
      shell: meta?.shell ?? '',
      pid: typeof term.pid === 'number' ? term.pid : null,
      cols: meta?.cols ?? 80,
      rows: meta?.rows ?? 24,
      ...(meta?.label ? { label: meta.label } : {}),
      ...(meta?.owner ? { owner: meta.owner } : {}),
    });
  }
}

function pollPtySessionCwds(): void {
  for (const [sessionId, term] of sessions) {
    const cwd = readPtyProcessCwd(term.pid);
    if (!cwd || sessionLastCwd.get(sessionId) === cwd) {
      continue;
    }
    sessionLastCwd.set(sessionId, cwd);
    sendToMainRenderer('workspace-pty-cwd', { sessionId, cwd });
    postWorkspacePtyToPython('/workspace-pty/cwd', { sessionId, cwd });
  }
}

function ensureCwdPoller(): void {
  if (cwdPollTimer) {
    return;
  }
  cwdPollTimer = setInterval(() => {
    pollPtySessionCwds();
  }, PTY_CWD_POLL_MS);
  cwdPollTimer.unref();
}

function stopCwdPollerIfIdle(): void {
  if (sessions.size > 0) {
    return;
  }
  if (cwdPollTimer) {
    clearInterval(cwdPollTimer);
    cwdPollTimer = null;
  }
}

function envForPtyChild(): NodeJS.ProcessEnv {
  return envForChildProcess();
}

/**
 * Candidate shells to try, in order. The first that exists on disk wins. Returning a list lets
 * us fall back to ``cmd.exe`` if PowerShell is missing (which is common on Windows Server / Nano).
 */
function candidateShells(): Array<{ file: string; args: string[] }> {
  if (process.platform === 'win32') {
    const windir = (process.env.SystemRoot || process.env.windir || 'C:\\Windows').trim();
    return [
      {
        file: path.join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        args: ['-NoLogo'],
      },
      { file: path.join(windir, 'System32', 'cmd.exe'), args: [] },
      { file: 'powershell.exe', args: ['-NoLogo'] },
      { file: 'cmd.exe', args: [] },
    ];
  }
  const shell = process.env.SHELL?.trim();
  const candidates: Array<{ file: string; args: string[] }> = [];
  if (shell && path.isAbsolute(shell)) {
    candidates.push({ file: shell, args: [] });
  }
  for (const file of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    if (!candidates.some((c) => c.file === file)) {
      candidates.push({ file, args: [] });
    }
  }
  if (shell && !path.isAbsolute(shell)) {
    candidates.push({ file: shell, args: [] });
  }
  if (candidates.length === 0) {
    candidates.push({ file: '/bin/bash', args: [] });
  }
  return candidates;
}

function pickShell(): { file: string; args: string[] } {
  const candidates = candidateShells();
  for (const c of candidates) {
    if (path.isAbsolute(c.file)) {
      if (existsSync(c.file)) {
        return c;
      }
    } else {
      // Bare command: trust PATH at spawn time.
      return c;
    }
  }
  return candidates[candidates.length - 1];
}

/** Sessions torn down by kill-all — skip renderer IPC (window may already be destroyed). */
const disposingSessionIds = new Set<string>();

function sendToMainRenderer(channel: string, payload: unknown): void {
  const win = mainState.mainWindow;
  if (!win || win.isDestroyed()) {
    return;
  }
  try {
    win.webContents.send(channel, payload);
  } catch {
    /* window tearing down */
  }
}

function sendData(sessionId: string, data: string): void {
  sendToMainRenderer('workspace-pty-data', { sessionId, data });
}

function sendExit(sessionId: string, exitCode: number, signal: number | null): void {
  sendToMainRenderer('workspace-pty-exit', { sessionId, exitCode, signal });
}

/** Kill every workspace PTY (app quit or workspace switch). */
export function killAllWorkspacePtySessions(): void {
  const hadSessions = sessions.size > 0;
  for (const [sessionId] of sessions) {
    disposingSessionIds.add(sessionId);
    clearPtyWorkspaceTreeRefresh(sessionId);
  }
  for (const [, term] of sessions) {
    try {
      term.kill();
    } catch {
      /* ignore */
    }
  }
  sessions.clear();
  stopCwdPollerIfIdle();
  if (hadSessions) {
    postWorkspacePtyToPython('/workspace-pty/clear-all', {});
  }
}

/**
 * Kill the shells the user opened in the terminal dock (its window closed for good; the renderer
 * cannot attach to them again). Claude terminals stay: a turn may be using them, and the dock of a
 * new window lists and replays them.
 */
export function killUserWorkspacePtySessions(): void {
  for (const [sessionId, term] of [...sessions]) {
    if (externalSessionHooks.has(sessionId)) {
      continue;
    }
    disposingSessionIds.add(sessionId);
    clearPtyWorkspaceTreeRefresh(sessionId);
    sessions.delete(sessionId);
    try {
      term.kill();
    } catch {
      /* already dying */
    }
    postWorkspacePtyToPython('/workspace-pty/exit', { sessionId, exitCode: null, removed: true });
  }
  stopCwdPollerIfIdle();
}

/** Callbacks for a PTY session that Electron main started itself (not from a dock request). */
export interface ExternalPtySessionHooks {
  onData?: (data: string) => void;
  /** `removed`: ended by `workspace-pty-kill` (tab closed) or kill-all rather than exiting on its own. */
  onExit?: (exitCode: number | null, signal: number | null, removed: boolean) => void;
  /** The user typed into the session's tab. */
  onWrite?: (data: string) => void;
}

interface PtySessionMeta {
  workspaceRoot: string;
  cwd: string;
  shell: string;
  cols: number;
  rows: number;
  /** Shown by `check_user_terminals` (e.g. `Claude: npm init`). */
  label?: string;
  /** Who started the session; omitted for the user's own shells. */
  owner?: 'claude';
}

/** Spawn a PTY with ValkAde's platform options. */
export function spawnPtyProcess(
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; cols: number; rows: number },
): pty.IPty {
  const baseOpts: pty.IPtyForkOptions = {
    name: 'xterm-256color',
    cols: Math.max(2, Math.floor(opts.cols)),
    rows: Math.max(1, Math.floor(opts.rows)),
    cwd: opts.cwd,
    env: opts.env,
  };
  // ConPTY builds use a fork (`conpty_console_list_agent`) on `kill()` to enumerate child PIDs via
  // `AttachConsole`. During app shutdown that often throws **AttachConsole failed** and crashes the
  // helper as an uncaught exception (electronmon picks it up). WinPTY skips that path; trade-off is a
  // slightly older PTY backend, which is acceptable for integrated shells until node-pty ships a fix.
  // `useConptyDll: true` would still require bundled `conpty.dll` (absent here → spawn errors).
  return process.platform === 'win32'
    ? pty.spawn(file, args, { ...baseOpts, useConpty: false })
    : pty.spawn(file, args, baseOpts);
}

/** Track a live PTY: renderer data/exit events, cwd polling, file-tree refresh and the Python mirror. */
function wirePtySession(sessionId: string, term: pty.IPty, meta: PtySessionMeta): void {
  const wr = meta.workspaceRoot;
  sessions.set(sessionId, term);
  sessionWorkspaceRoots.set(sessionId, wr);
  sessionLastCwd.set(sessionId, meta.cwd);
  sessionMeta.set(sessionId, { shell: meta.shell, cols: meta.cols, rows: meta.rows, label: meta.label, owner: meta.owner });
  ensureCwdPoller();
  postWorkspacePtyToPython('/workspace-pty/register', {
    sessionId,
    workspaceRoot: wr,
    cwd: meta.cwd,
    shell: meta.shell,
    pid: typeof term.pid === 'number' ? term.pid : null,
    cols: meta.cols,
    rows: meta.rows,
    ...(meta.label ? { label: meta.label } : {}),
    ...(meta.owner ? { owner: meta.owner } : {}),
  });
  term.onData((data) => {
    const osc = consumeOsc7CwdChunk(osc7RemainderBySession.get(sessionId) ?? '', data);
    osc7RemainderBySession.set(sessionId, osc.remainder);
    if (osc.cwd) {
      sessionLastCwd.set(sessionId, osc.cwd);
    }
    sendData(sessionId, data);
    postWorkspacePtyToPython('/workspace-pty/output', {
      sessionId,
      data,
      ...(osc.cwd ? { cwd: osc.cwd } : {}),
    });
    externalSessionHooks.get(sessionId)?.onData?.(data);
  });
  term.onExit(({ exitCode, signal }) => {
    const quiet = disposingSessionIds.delete(sessionId);
    const hooks = externalSessionHooks.get(sessionId);
    externalSessionHooks.delete(sessionId);
    sessions.delete(sessionId);
    clearPtyWorkspaceTreeRefresh(sessionId);
    stopCwdPollerIfIdle();
    hooks?.onExit?.(exitCode, signal ?? null, quiet);
    if (quiet) {
      return;
    }
    sendExit(sessionId, exitCode, signal ?? null);
    postWorkspacePtyToPython('/workspace-pty/exit', {
      sessionId,
      exitCode,
      removed: false,
    });
    if (isCurrentWatchedWorkspace(wr)) {
      void notifyWorkspaceTreeRefresh(wr);
    }
  });
}

/**
 * Track a PTY that Electron main started itself (a Claude terminal). The dock talks to it through the
 * usual `workspace-pty-*` channels once it knows the session id.
 */
export function attachExternalPtySession(
  sessionId: string,
  term: pty.IPty,
  meta: PtySessionMeta,
  hooks: ExternalPtySessionHooks,
): void {
  externalSessionHooks.set(sessionId, hooks);
  wirePtySession(sessionId, term, meta);
}

/** True while `sessionId` is a live PTY. */
export function hasWorkspacePtySession(sessionId: string): boolean {
  return sessions.has(sessionId);
}

/** Kill one PTY from Electron main (same bookkeeping as the dock's `workspace-pty-kill`). */
export function killWorkspacePtySession(sessionId: string): boolean {
  const term = sessions.get(sessionId);
  if (!term) {
    return false;
  }
  try {
    term.kill();
  } catch {
    /* already dying: its exit event still runs the bookkeeping */
  }
  return true;
}

/** Resize a PTY from Electron main. */
export function resizeWorkspacePtySession(sessionId: string, cols: number, rows: number): void {
  try {
    sessions.get(sessionId)?.resize(Math.max(2, Math.floor(cols)), Math.max(1, Math.floor(rows)));
  } catch {
    /* session dying */
  }
}

/** Registers IPC for the workspace terminal dock (node-pty in main). */
export function registerWorkspacePtyIpc(): void {
  ipcMain.handle(
    'workspace-pty-spawn',
    async (event, workspaceRoot: unknown, cwd: unknown, cols: unknown, rows: unknown) => {
      try {
        assertTrustedMainRenderer(event);
      } catch {
        return { success: false as const, error: 'Forbidden' };
      }
      const wr = typeof workspaceRoot === 'string' ? workspaceRoot : '';
      const cw = typeof cwd === 'string' ? cwd : '';
      const validated = await validateWorkspacePtyCwd(wr, cw);
      if (!validated.ok) {
        return { success: false as const, error: validated.error };
      }
      const cwdReal = validated.cwdReal;
      const colN = typeof cols === 'number' && Number.isFinite(cols) ? cols : 80;
      const rowN = typeof rows === 'number' && Number.isFinite(rows) ? rows : 24;
      const sessionId = `pty-${randomUUID()}`;
      const { file, args } = pickShell();
      console.log('[workspace-pty] spawn', { sessionId, workspaceRoot: wr.trim(), cwd: cwdReal, file, args });
      try {
        const safeCols = Math.max(2, Math.floor(colN));
        const safeRows = Math.max(1, Math.floor(rowN));
        const term = spawnPtyProcess(file, args, {
          cwd: cwdReal,
          env: envForPtyChild(),
          cols: safeCols,
          rows: safeRows,
        });
        wirePtySession(sessionId, term, {
          workspaceRoot: wr.trim(),
          cwd: cwdReal,
          shell: file,
          cols: safeCols,
          rows: safeRows,
        });
        console.log('[workspace-pty] spawn ok', { sessionId, pid: term.pid });
        return { success: true as const, sessionId };
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        console.error('[workspace-pty] spawn failed', { sessionId, file, error: message });
        return { success: false as const, error: `${message} (shell: ${file})` };
      }
    },
  );

  ipcMain.on('workspace-pty-write', (event, sessionId: unknown, data: unknown) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return;
    }
    const id = typeof sessionId === 'string' ? sessionId : '';
    const chunk = typeof data === 'string' ? data : '';
    const term = sessions.get(id);
    if (!term) {
      return;
    }
    try {
      term.write(chunk);
      externalSessionHooks.get(id)?.onWrite?.(chunk);
      const root = sessionWorkspaceRoots.get(id);
      if (root && (chunk.includes('\r') || chunk.includes('\n'))) {
        schedulePtyWorkspaceTreeRefresh(id, root);
      }
    } catch {
      /* session already dying */
    }
  });

  ipcMain.handle('workspace-pty-resize', async (event, sessionId: unknown, cols: unknown, rows: unknown) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return { success: false as const, error: 'Forbidden' };
    }
    const id = typeof sessionId === 'string' ? sessionId : '';
    const term = sessions.get(id);
    if (!term) {
      return { success: false as const, error: 'Session not found' };
    }
    const colN = typeof cols === 'number' && Number.isFinite(cols) ? Math.max(2, Math.floor(cols)) : 80;
    const rowN = typeof rows === 'number' && Number.isFinite(rows) ? Math.max(1, Math.floor(rows)) : 24;
    try {
      term.resize(colN, rowN);
      return { success: true as const };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return { success: false as const, error: message };
    }
  });

  ipcMain.handle('workspace-pty-kill', async (event, sessionId: unknown) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return { success: false as const, error: 'Forbidden' };
    }
    const id = typeof sessionId === 'string' ? sessionId : '';
    const term = sessions.get(id);
    if (!term) {
      return { success: false as const, error: 'Session not found' };
    }
    disposingSessionIds.add(id);
    try {
      term.kill();
      sessions.delete(id);
      clearPtyWorkspaceTreeRefresh(id);
      stopCwdPollerIfIdle();
      postWorkspacePtyToPython('/workspace-pty/exit', {
        sessionId: id,
        exitCode: null,
        removed: true,
      });
      return { success: true as const };
    } catch (err: unknown) {
      disposingSessionIds.delete(id);
      sessions.delete(id);
      clearPtyWorkspaceTreeRefresh(id);
      stopCwdPollerIfIdle();
      postWorkspacePtyToPython('/workspace-pty/exit', {
        sessionId: id,
        exitCode: null,
        removed: true,
      });
      const message = err instanceof Error ? err.message : String(err);
      return { success: false as const, error: message };
    }
  });

  ipcMain.handle('workspace-pty-kill-all', async (event) => {
    try {
      assertTrustedMainRenderer(event);
    } catch {
      return { success: false as const, error: 'Forbidden' };
    }
    killAllWorkspacePtySessions();
    return { success: true as const };
  });
}
