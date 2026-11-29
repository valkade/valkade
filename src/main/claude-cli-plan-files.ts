/**
 * Claude Code plan files (`<config dir>/plans/*.md`) that ValkAde may show as read-only preview tabs.
 *
 * They live outside the workspace, so the editor's absolute-path IPC only serves them through this
 * check: a markdown file inside a known plans folder (the default `~/.claude/plans`, plus any folder
 * a Claude Code turn reported a plan in). Writes are always refused.
 */
import { promises as fs } from 'fs';
import { homedir } from 'os';
import path = require('path');

const plansDirs = new Set<string>();

function defaultPlansDirs(): string[] {
  const dirs = [path.join(homedir(), '.claude', 'plans')];
  const configDir = process.env['CLAUDE_CONFIG_DIR']?.trim();
  if (configDir) {
    dirs.push(path.join(configDir, 'plans'));
  }
  return dirs;
}

function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Trust the folder of a plan file a Claude Code turn reported (`ExitPlanMode` `planFilePath`). */
export function rememberClaudeCliPlanFile(planFilePath: string): void {
  const trimmed = planFilePath.trim();
  if (trimmed && path.isAbsolute(trimmed) && path.extname(trimmed).toLowerCase() === '.md') {
    plansDirs.add(path.resolve(path.dirname(trimmed)));
  }
}

/** True when `absolutePath` names a markdown file directly inside a Claude Code plans folder. */
export function isClaudeCliPlanFile(absolutePath: string): boolean {
  const trimmed = (absolutePath ?? '').trim();
  if (!trimmed || !path.isAbsolute(trimmed) || path.extname(trimmed).toLowerCase() !== '.md') {
    return false;
  }
  const parent = path.dirname(path.resolve(trimmed));
  return [...defaultPlansDirs(), ...plansDirs].some((dir) => samePath(path.resolve(dir), parent));
}

/** Real path of a Claude Code plan file, or null when it is not one (a symlink out of the folder is not). */
export async function resolveClaudeCliPlanFile(absolutePath: string): Promise<string | null> {
  if (!isClaudeCliPlanFile(absolutePath)) {
    return null;
  }
  let real: string;
  try {
    real = await fs.realpath(path.resolve(absolutePath.trim()));
  } catch {
    return null;
  }
  // Compare real paths on both sides: a plans folder may be named through a symlink or a Windows
  // short (8.3) name, and the file must still sit directly inside it once both are resolved.
  const realParent = path.dirname(real);
  for (const dir of [...defaultPlansDirs(), ...plansDirs]) {
    const realDir = await fs.realpath(path.resolve(dir)).catch(() => null);
    if (realDir && samePath(realDir, realParent)) {
      return real;
    }
  }
  return null;
}

/** Test hook: forget remembered plans folders. */
export function resetClaudeCliPlanFilesForTests(): void {
  plansDirs.clear();
}
