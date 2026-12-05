/**
 * Heuristics for Claude Code commands running in a ValkAde terminal: which commands will probably
 * ask the user something, and when a running command is waiting for input.
 */

import { createPlainTextStream } from './terminal-plain-text';

// ── Predicting interactive commands ──────────────────────────────────────────────────────────────

/** One simple command of a shell line: leading `VAR=value` assignments and `sudo`-style wrappers dropped. */
function commandWords(segment: string): string[] {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
    words.shift();
  }
  // `env FOO=1 cmd`, `time cmd`, `command cmd`, `exec cmd`, `npx --yes cmd` keep the real command first.
  while (words.length > 0 && /^(?:env|time|command|exec|nohup)$/.test(words[0])) {
    words.shift();
    while (words.length > 0 && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) || /^-/.test(words[0]))) {
      words.shift();
    }
  }
  return words.map((w) => w.replace(/^['"]|['"]$/g, ''));
}

/** Split a shell line into its simple commands (`&&`, `||`, `;`, `|`, newlines). Quotes are not parsed. */
function shellSegments(command: string): string[] {
  return command
    .split(/&&|\|\||[;|\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

const REPL_PROGRAMS = new Set([
  'python',
  'python3',
  'py',
  'ipython',
  'node',
  'deno',
  'bun',
  'irb',
  'pry',
  'ghci',
  'lua',
  'php',
  'R',
  'julia',
  'scala',
  'sbt',
  'clojure',
  'clj',
  'iex',
  'erl',
  'ocaml',
  'swift',
  'pwsh',
  'powershell',
  'bash',
  'zsh',
  'sh',
  'fish',
]);

const DB_SHELLS = new Set(['psql', 'mysql', 'mariadb', 'sqlite3', 'mongosh', 'mongo', 'redis-cli', 'sqlcmd', 'duckdb']);

const LOGIN_COMMANDS: readonly RegExp[] = [
  /^(?:gh|glab)\s+auth\s+login\b/,
  /^(?:docker|podman|helm|oras)\s+(?:registry\s+)?login\b/,
  /^(?:npm|pnpm|yarn)\s+(?:login|adduser)\b/,
  /^az\s+login\b/,
  /^gcloud\s+(?:auth\s+)?(?:application-default\s+)?login\b/,
  // Only the login (and bare `aws configure`): `vercel deploy`, `wrangler dev`, `aws configure get …` do not ask.
  /^(?:firebase|vercel|netlify|heroku|railway|fly|flyctl|wrangler|supabase|aws\s+sso)\s+login\b/,
  /^aws\s+configure(?:\s+sso)?(?:\s+--\S+(?:\s+[^-\s]\S*)?)*\s*$/,
  /^gh\s+repo\s+create\s*$/,
  /^ssh-keygen\b/,
  /^ssh-add\b/,
  /^passwd\b/,
];

function hasFlag(words: readonly string[], ...flags: string[]): boolean {
  return words.some((w) => flags.includes(w) || flags.some((f) => f.startsWith('--') && w.startsWith(`${f}=`)));
}

function segmentIsInteractive(words: string[]): boolean {
  if (words.length === 0) {
    return false;
  }
  const [cmd, ...rest] = words;
  const program = cmd.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  const line = [program, ...rest].join(' ');

  if (LOGIN_COMMANDS.some((re) => re.test(line))) {
    return true;
  }
  if (program === 'sudo') {
    return !hasFlag(rest, '-n', '--non-interactive') && rest.length > 0;
  }
  if (program === 'ssh' || program === 'sftp' || program === 'telnet' || program === 'mosh') {
    return !rest.some((w) => /BatchMode=yes/i.test(w));
  }
  if (program === 'scp' || program === 'rsync') {
    return rest.some((w) => /^[^/\\:]+@[^:]+:/.test(w) || /^[a-z][\w.-]*:[^\\]/i.test(w)) && !rest.some((w) => /BatchMode=yes/i.test(w));
  }
  // `npm init`, `npm create vite`, `pnpm create`, `yarn create`, `npx create-…`, `bun create` without a yes flag.
  if (/^(?:npm|pnpm|yarn|bun)$/.test(program) && /^(?:init|create)$/.test(rest[0] ?? '')) {
    return !hasFlag(rest, '-y', '--yes', '--defaults');
  }
  if (/^(?:npx|pnpx|bunx)$/.test(program) || (program === 'pnpm' && rest[0] === 'dlx') || (program === 'yarn' && rest[0] === 'dlx')) {
    const target = rest.find((w) => !w.startsWith('-') && w !== 'dlx') ?? '';
    return /(?:^|\/)create-|^@[^/]+\/create/.test(target) && !hasFlag(rest, '-y', '--yes', '--defaults');
  }
  if (program === 'git') {
    const sub = rest[0] ?? '';
    if (sub === 'commit') {
      return !hasFlag(rest, '-m', '--message', '-F', '--file', '--no-edit', '-C', '--reuse-message', '--fixup', '--squash') &&
        !rest.some((w) => /^-[a-zA-Z]*m$/.test(w));
    }
    if (sub === 'rebase') {
      return hasFlag(rest, '-i', '--interactive');
    }
    if (sub === 'add') {
      return hasFlag(rest, '-p', '--patch', '-i', '--interactive');
    }
    if (sub === 'merge' || sub === 'tag') {
      return false;
    }
    return false;
  }
  if (REPL_PROGRAMS.has(program)) {
    // A bare interpreter (no script, no `-c`/`-e`) is a REPL; `python -i script.py` too.
    if (hasFlag(rest, '-i', '--interactive')) {
      return true;
    }
    return rest.filter((w) => !w.startsWith('-')).length === 0 && !hasFlag(rest, '-c', '-e', '--eval', '-p', '--print', '-m', '-Command', '-File', '-EncodedCommand', '--version', '-V', '--help', '-h');
  }
  if (DB_SHELLS.has(program)) {
    return !hasFlag(rest, '-c', '--command', '-e', '--execute', '-f', '--file', '--eval', '-Q', '-i', '--version', '--help');
  }
  // POSIX `read` and PowerShell prompts.
  if (program === 'read' || program === 'select') {
    return true;
  }
  if (/^Read-Host$/i.test(program) || /^Get-Credential$/i.test(program)) {
    return true;
  }
  return false;
}

/**
 * True when `command` (a Bash or PowerShell line) will probably stop and ask the user something:
 * scaffolders without `--yes`, logins, `ssh`/`sudo`, `git commit` without a message, bare REPLs…
 */
export function predictInteractiveCommand(command: string): boolean {
  const text = command.trim();
  if (!text) {
    return false;
  }
  if (/\bRead-Host\b|\$Host\.UI\.Prompt|\bGet-Credential\b/i.test(text)) {
    return true;
  }
  return shellSegments(text).some((segment) => segmentIsInteractive(commandWords(segment)));
}

// ── Detecting a command that waits for input ─────────────────────────────────────────────────────

/** Why a command looks like it is waiting for the user. */
export type InputWaitReason = 'prompt' | 'fullscreen';

export interface InputWaitDetector {
  /** Feed terminal output as it arrives. */
  output(chunk: string, now: number): void;
  /** The user typed into the terminal. */
  input(now: number): void;
  /** Re-evaluate at `now`; returns why the command is waiting, or `null` while it is busy. */
  poll(now: number): InputWaitReason | null;
}

/** Quiet time after a prompt-shaped unfinished line before it counts as waiting. */
export const PROMPT_QUIET_MS = 700;
/** Quiet time after a full-screen / line-editing mode switch before it counts as waiting. */
export const FULLSCREEN_QUIET_MS = 400;

/**
 * True when the unfinished last line reads like a question: `Name: `, `Continue? `, `[y/N]`,
 * `(yes/no)`, `Password:`, `>>> `, `mysql> `, `postgres=# `, `Press any key`, inquirer's `? Pick one ›`…
 * Lines a build prints while it works (`Compiling (3/9)`, `Fetching <pkg>`) must not match.
 */
export function isPromptLine(line: string): boolean {
  const text = line.trimEnd();
  if (!text.trim()) {
    return false;
  }
  const trailingSpace = line.length > text.length;
  if (/[[(](?:y\/n|yes\/no)[\])]/i.test(text) || /\bpress (?:any key|enter|return)\b/i.test(text)) {
    return true;
  }
  if (/[?:]$/.test(text) || /[›❯»]$/.test(text) || /^\s*[?✔✖❯›]\s/.test(text)) {
    return true;
  }
  // A question with its default shown after it: `package name: (demo) `, `Use TypeScript? [Y/n]`.
  if (/[?:]\s*[([][^)\]]*[)\]]$/.test(text)) {
    return true;
  }
  if (/^\.\.\.$/.test(text)) {
    // Python's continuation prompt, not `Loading...`.
    return trailingSpace;
  }
  if (/(?:>>>|=#|=>|-#)$/.test(text)) {
    return trailingSpace || text.length <= 40;
  }
  // Shell and REPL prompts (`$ `, `# `, `> `, `mysql>`, `irb(main):001:0>`, `PS C:\work>`): followed by a
  // space, a single word, or PowerShell's. `Fetching <pkg>` or `Downloading 45%` are not.
  if (/[>$#]$/.test(text)) {
    return trailingSpace || !/\s/.test(text.trim()) || /^PS [^>]*>$/.test(text.trim());
  }
  return false;
}

/**
 * What a terminal emulator sends by itself when a program queries it: cursor position and status
 * reports, device attributes, mode and colour reports, focus in/out. xterm.js delivers them through the
 * same channel as keystrokes, but nobody typed them.
 */
const TERMINAL_AUTO_REPLY_RE =
  /^(?:\x1b\[\??[\d;]*R|\x1b\[[?>][\d;]*c|\x1b\[\??[\d;]*\$y|\x1b\[\d*n|\x1b\[[IO]|\x1b\][\d;]+[^\x07\x1b]*(?:\x07|\x1b\\)|\x1bP[^\x1b]*\x1b\\)+$/;

/** True when `data` written to a terminal holds only the emulator's automatic replies (no keystrokes). */
export function isTerminalAutoReply(data: string): boolean {
  return TERMINAL_AUTO_REPLY_RE.test(data);
}

/** Modes programs switch on to read keys themselves: alternate screen, bracketed paste, app cursor keys. */
const INTERACTIVE_MODE_ON_RE = /\x1b\[\?(?:1049|1047|47|2004|1)h/;
const INTERACTIVE_MODE_OFF_RE = /\x1b\[\?(?:1049|1047|47|2004|1)l/;

export function createInputWaitDetector(): InputWaitDetector {
  const text = createPlainTextStream();
  let lastOutputAt = 0;
  let lastInputAt = -1;
  let interactiveMode = false;
  /** Output arrived since the user last typed (an answer echo alone does not count as a new prompt). */
  let outputSinceInput = false;
  let escapeTail = '';

  return {
    output(chunk: string, now: number): void {
      if (!chunk) {
        return;
      }
      lastOutputAt = now;
      outputSinceInput = true;
      text.push(chunk);
      // Mode switches can be split across chunks: look at the joined tail.
      const scan = escapeTail + chunk;
      const lastOn = scan.search(INTERACTIVE_MODE_ON_RE) >= 0 ? lastIndexOfRe(scan, INTERACTIVE_MODE_ON_RE) : -1;
      const lastOff = scan.search(INTERACTIVE_MODE_OFF_RE) >= 0 ? lastIndexOfRe(scan, INTERACTIVE_MODE_OFF_RE) : -1;
      if (lastOn > lastOff) {
        interactiveMode = true;
      } else if (lastOff > lastOn) {
        interactiveMode = false;
      }
      escapeTail = scan.slice(-16);
    },
    input(now: number): void {
      lastInputAt = now;
      outputSinceInput = false;
    },
    poll(now: number): InputWaitReason | null {
      if (lastOutputAt === 0) {
        return null;
      }
      const quiet = now - lastOutputAt;
      if (lastInputAt >= lastOutputAt) {
        // The user answered and nothing new has been printed yet.
        return null;
      }
      if (interactiveMode && quiet >= FULLSCREEN_QUIET_MS) {
        return 'fullscreen';
      }
      if (!outputSinceInput) {
        return null;
      }
      const line = text.currentLine();
      if (quiet >= PROMPT_QUIET_MS && isPromptLine(line)) {
        return 'prompt';
      }
      return null;
    },
  };
}

function lastIndexOfRe(text: string, re: RegExp): number {
  const global = new RegExp(re.source, 'g');
  let last = -1;
  let m = global.exec(text);
  while (m) {
    last = m.index;
    m = global.exec(text);
  }
  return last;
}
