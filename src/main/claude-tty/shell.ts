/**
 * Shells for Claude terminals: the program that runs Claude's original command inside the PTY, the
 * script file it runs, and the replacement command Claude Code's own shell runs instead (the helper).
 *
 * Every command runs from a script file (not `bash -c <text>`) so quoting never passes through a
 * Windows command line. The script records its final working directory in a small file that the
 * replacement command `cd`s to afterwards, so a `cd` inside the command still carries over to
 * Claude's next command the way it does in Claude's own shell.
 */
import { existsSync } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { ClaudeTtyShellKind } from '../../shared';
import { getWindowsBashPath } from '../utils/script-launch';

export interface ShellLaunch {
  file: string;
  args: string[];
}

/** Files for one call (all in the OS temp folder, removed when the call ends). */
export interface CallFiles {
  /** The script the PTY (or the helper's fallback) runs. */
  scriptPath: string;
  /** `{file, args, scriptPath, cwdFile}` JSON for the helper's no-terminal fallback. */
  metaPath: string;
  /** The working directory the command ended in (written by the script, read by the wrapper). */
  cwdFile: string;
}

function findOnPath(names: readonly string[], envPath: string | undefined): string | null {
  for (const dir of (envPath ?? '').split(path.delimiter)) {
    if (!dir.trim()) {
      continue;
    }
    for (const name of names) {
      const candidate = path.join(dir.trim(), name);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/** The shell kind Claude's tool runs commands in. */
export function shellKindForTool(toolName: string): ClaudeTtyShellKind | null {
  if (toolName === 'Bash') {
    return 'bash';
  }
  if (toolName === 'PowerShell') {
    return 'powershell';
  }
  return null;
}

/**
 * Bash for Claude's Bash tool: on Windows the Git Bash Claude Code itself uses; elsewhere the user's
 * zsh or bash (Claude Code runs commands in the user's shell), falling back to `/bin/bash`.
 */
export function resolveBashShell(env: NodeJS.ProcessEnv = process.env): ShellLaunch | null {
  if (process.platform === 'win32') {
    const fromClaude = env.CLAUDE_CODE_GIT_BASH_PATH?.trim();
    const bash = fromClaude && existsSync(fromClaude) ? fromClaude : getWindowsBashPath();
    return bash ? { file: bash, args: ['--noprofile', '--norc'] } : null;
  }
  const userShell = env.SHELL?.trim() ?? '';
  if (userShell && path.isAbsolute(userShell) && existsSync(userShell)) {
    const base = path.basename(userShell);
    if (base === 'zsh') {
      return { file: userShell, args: ['-f'] };
    }
    if (base === 'bash') {
      return { file: userShell, args: ['--noprofile', '--norc'] };
    }
  }
  for (const bash of ['/bin/bash', '/usr/bin/bash', '/usr/local/bin/bash']) {
    if (existsSync(bash)) {
      return { file: bash, args: ['--noprofile', '--norc'] };
    }
  }
  return null;
}

/** PowerShell for Claude's PowerShell tool: PowerShell 7 (`pwsh`) when installed, else Windows PowerShell. */
export function resolvePowerShell(env: NodeJS.ProcessEnv = process.env): ShellLaunch | null {
  const pwsh = findOnPath(process.platform === 'win32' ? ['pwsh.exe'] : ['pwsh'], env.PATH ?? env.Path);
  if (pwsh) {
    return { file: pwsh, args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'] };
  }
  if (process.platform === 'win32') {
    const windir = (env.SystemRoot || env.windir || 'C:\\Windows').trim();
    const winPs = path.join(windir, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    return { file: existsSync(winPs) ? winPs : 'powershell.exe', args: ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'] };
  }
  return null;
}

export function resolveShell(kind: ClaudeTtyShellKind, env?: NodeJS.ProcessEnv): ShellLaunch | null {
  return kind === 'bash' ? resolveBashShell(env) : resolvePowerShell(env);
}

/** Forward slashes on Windows: Git Bash and PowerShell both accept `C:/…`, and no backslash escaping is needed. */
export function portablePath(p: string): string {
  return process.platform === 'win32' ? p.replace(/\\/g, '/') : p;
}

/** POSIX single-quoted word. */
export function shQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** PowerShell single-quoted string. */
export function psQuote(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

export function callFilePaths(dir: string, callKey: string, kind: ClaudeTtyShellKind): CallFiles {
  const base = path.join(dir, `valkade-tty-${callKey}`);
  return {
    scriptPath: `${base}${kind === 'bash' ? '.sh' : '.ps1'}`,
    metaPath: `${base}.json`,
    cwdFile: `${base}.cwd`,
  };
}

/** The script that runs `command` and records the directory it ends in. */
export function buildCommandScript(kind: ClaudeTtyShellKind, command: string, cwdFile: string): string {
  if (kind === 'bash') {
    // An EXIT trap also runs when the command itself calls `exit`.
    return `trap 'pwd > ${shQuote(portablePath(cwdFile)).replace(/'/g, `'\\''`)} 2>/dev/null' EXIT\n${command}\n`;
  }
  return [
    '$global:__vtFailed = $false',
    'try {',
    command,
    '  if (-not $?) { $global:__vtFailed = $true }',
    '} catch {',
    '  $global:__vtFailed = $true',
    '  Write-Error $_',
    '} finally {',
    `  try { (Get-Location).ProviderPath | Set-Content -LiteralPath ${psQuote(cwdFile)} -Encoding UTF8 } catch { }`,
    '}',
    'if ($LASTEXITCODE) { exit $LASTEXITCODE }',
    'if ($global:__vtFailed) { exit 1 }',
    'exit 0',
    '',
  ].join('\n');
}

/** How the PTY (or the helper's fallback) runs the script. */
export function scriptLaunch(kind: ClaudeTtyShellKind, shell: ShellLaunch, scriptPath: string): ShellLaunch {
  if (kind === 'bash') {
    return { file: shell.file, args: [...shell.args, portablePath(scriptPath)] };
  }
  return { file: shell.file, args: [...shell.args, '-File', scriptPath] };
}

/** Write the script and the fallback metadata for one call. */
export async function writeCallFiles(
  files: CallFiles,
  kind: ClaudeTtyShellKind,
  command: string,
  launch: ShellLaunch,
): Promise<void> {
  const script = buildCommandScript(kind, command, files.cwdFile);
  // Windows PowerShell 5.1 reads a BOM-less script as the ANSI code page.
  const scriptBytes = kind === 'powershell' ? `\ufeff${script.replace(/\r?\n/g, '\r\n')}` : script;
  await fs.writeFile(files.scriptPath, scriptBytes, { encoding: 'utf8', mode: 0o600 });
  await fs.writeFile(
    files.metaPath,
    JSON.stringify({ file: launch.file, args: launch.args, scriptPath: files.scriptPath, cwdFile: files.cwdFile }),
    { encoding: 'utf8', mode: 0o600 },
  );
}

export async function removeCallFiles(files: CallFiles, opts: { keepCwdFile?: boolean } = {}): Promise<void> {
  const targets = [files.scriptPath, files.metaPath, ...(opts.keepCwdFile ? [] : [files.cwdFile])];
  await Promise.all(targets.map((p) => fs.unlink(p).catch(() => undefined)));
}

/**
 * The command Claude Code's own shell runs in place of the original: start the helper, then follow the
 * command's final working directory and return its exit code.
 */
export function buildWrappedCommand(
  kind: ClaudeTtyShellKind,
  opts: { execPath: string; helperPath: string; callKey: string; files: CallFiles },
): string {
  const { execPath, helperPath, callKey, files } = opts;
  if (kind === 'bash') {
    const cwdFile = shQuote(portablePath(files.cwdFile));
    return [
      `ELECTRON_RUN_AS_NODE=1 ${shQuote(portablePath(execPath))} ${shQuote(portablePath(helperPath))} ${shQuote(callKey)} ${shQuote(portablePath(files.metaPath))}`,
      '__vt_ec=$?',
      `if [ -s ${cwdFile} ]; then cd -- "$(cat ${cwdFile})" 2>/dev/null; fi`,
      `rm -f ${cwdFile}`,
      '(exit $__vt_ec)',
    ].join('; ');
  }
  const cwdFile = psQuote(files.cwdFile);
  return [
    "$env:ELECTRON_RUN_AS_NODE = '1'",
    // Pipe through `Write-Output` so Windows PowerShell waits for GUI-subsystem Electron binaries
    // (`ValkAde.exe` / `electron.exe`), streams stdout (including under redirection), and sets `$LASTEXITCODE`.
    `& ${psQuote(execPath)} ${psQuote(helperPath)} ${psQuote(callKey)} ${psQuote(files.metaPath)} | Write-Output`,
    '$__vtEc = $LASTEXITCODE',
    'Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue',
    `if (Test-Path -LiteralPath ${cwdFile}) { $__vtCwd = (Get-Content -LiteralPath ${cwdFile} -Raw); if ($__vtCwd) { Set-Location -LiteralPath $__vtCwd.Trim() }; Remove-Item -LiteralPath ${cwdFile} -ErrorAction SilentlyContinue }`,
    'if ($__vtEc) { exit $__vtEc }',
  ].join('; ');
}
