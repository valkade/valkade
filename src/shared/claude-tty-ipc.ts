/**
 * Claude Code commands running in a ValkAde terminal ("Claude terminals").
 *
 * Electron main runs each approved Bash / PowerShell command in a real terminal (node-pty) that the
 * dock shows as an interactive tab; a small helper process hands the output and exit code back to
 * Claude Code. These are the main → renderer messages about those terminals. Their output and the
 * user's keystrokes use the ordinary workspace PTY channels (`workspace-pty-data` / `-write` / …).
 */

export type ClaudeTtyShellKind = 'bash' | 'powershell';

/**
 * - `running`: the command is working (or quiet but not asking anything);
 * - `waiting`: it looks like it is waiting for the user to type something;
 * - `exited`: it finished (see `exitCode`);
 * - `detached`: Claude stopped waiting for it (Stop, a timeout, the end of the turn) and it keeps running;
 * - `killed`: ValkAde or the user ended it;
 * - `failed`: the terminal could not start.
 */
export type ClaudeTtyState = 'running' | 'waiting' | 'exited' | 'detached' | 'killed' | 'failed';

export interface ClaudeTtySessionInfo {
  /** Workspace PTY session id (shared with `workspace-pty-data` / `workspace-pty-write`). */
  sessionId: string;
  /** Conversation whose Claude Code turn ran the command. */
  conversationId: string;
  /** Claude Code `tool_use` id of the Bash / PowerShell call. */
  toolUseId: string;
  /** Claude Code's own sub-agent that ran it, when not the main agent. */
  subagentName?: string;
  command: string;
  /** Claude's short description of the command (`description` input), when given. */
  description?: string;
  cwd: string;
  shellKind: ClaudeTtyShellKind;
  /** Started with `run_in_background`. */
  background: boolean;
  state: ClaudeTtyState;
  exitCode?: number | null;
  /** Shown in the dock's tab strip (hidden sessions appear only in the recent list). */
  visible: boolean;
  /** The user typed into it. */
  interacted: boolean;
  /** Claude stopped waiting for it (Stop, a timeout, the end of the turn); it keeps running here. */
  detached: boolean;
  createdAt: number;
}

export interface ClaudeTtyStateEvent {
  session: ClaudeTtySessionInfo;
  /** Open the terminal section on this tab now (it is waiting for input, or will). */
  reveal?: boolean;
}

/** Dock tab id prefix for Claude terminals. */
export const CLAUDE_TTY_TAB_ID_PREFIX = 'claude-tty-';

export function claudeTtyTabId(sessionId: string): string {
  return `${CLAUDE_TTY_TAB_ID_PREFIX}${sessionId}`;
}

export function isClaudeTtyTabId(tabId: string): boolean {
  return tabId.startsWith(CLAUDE_TTY_TAB_ID_PREFIX);
}

/** Helper → main `POST /run` body. */
export interface ClaudeTtyRunRequest {
  callKey: string;
  cwd: string;
  env: Record<string, string>;
}

/** Main → helper NDJSON stream lines. */
export type ClaudeTtyRunMessage =
  | { type: 'out'; text: string }
  | { type: 'result'; exitCode: number; note?: string }
  /** Run the command the plain way (no terminal) — e.g. the call is unknown or no window can show it. */
  | { type: 'fallback'; reason: string };
