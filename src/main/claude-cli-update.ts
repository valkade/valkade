/**
 * Claude Code CLI updates: finds the newest version the installed copy can actually get, and installs it.
 *
 * Each install method has its own release source, and they disagree (WinGet and Homebrew trail the
 * native channel by days), so "latest" is read from the source that would serve the update.
 * `claude update` only installs for native and npm copies. For WinGet and Homebrew it prints the
 * upgrade command and exits 0, so those run their package manager here. An update counts as done only
 * when `claude --version` reports a newer version, never from the exit code.
 */
import { promises as fs } from 'fs';
import { homedir } from 'os';
import path = require('path');
import type { ClaudeCliInstallKind, ClaudeCliUpdateState } from '../shared';
import { compareAppVersions, versionFromReleaseTag } from '../shared/app-updater';
import {
  buildClaudeCliEnv,
  defaultExecFile,
  expandTildePath,
  parseClaudeVersion,
  resetClaudeCliStatusCache,
  resolveClaudeCliExecutable,
} from './claude-cli-status';
import { fetchPinned, readLimitedText, type FetchLike } from './updater/pinned-fetch';

const LATEST_TTL_MS = 30 * 60_000;
const VERSION_TIMEOUT_MS = 8_000;
const LOOKUP_TIMEOUT_MS = 20_000;
/** The CLI is a few hundred MB, so allow for slow connections. */
const UPDATE_TIMEOUT_MS = 15 * 60_000;
const UPDATE_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const LOOKUP_MAX_BYTES = 1024 * 1024;

const WINGET_ID = 'Anthropic.ClaudeCode';
const LATEST_HOSTS: ReadonlySet<string> = new Set([
  'downloads.claude.ai',
  'registry.npmjs.org',
  'formulae.brew.sh',
]);

type ExecFn = typeof defaultExecFile;

interface ClaudeInstall {
  cliPath: string;
  kind: ClaudeCliInstallKind;
  channel: 'latest' | 'stable';
  /** Homebrew only: `claude-code` or `claude-code@latest`. */
  cask: string;
  brewPath: string;
  updatesDisabled: boolean;
}

const IDLE_STATE: ClaudeCliUpdateState = {
  phase: 'idle',
  installKind: 'managed',
  currentVersion: '',
  latestVersion: '',
  updateAvailable: false,
  updateCommand: '',
  error: '',
};

let execFn: ExecFn = defaultExecFile;
let fetchFn: FetchLike = (url, init) => fetch(url, init);
let realpathFn: (p: string) => Promise<string> = (p) => fs.realpath(p);
let state: ClaudeCliUpdateState = { ...IDLE_STATE };
let stateListener: ((state: ClaudeCliUpdateState) => void) | null = null;
let latestCache: { key: string; at: number; version: string } | null = null;

/** Test hook: inject the process runner, fetch and realpath, and forget all state. */
export function configureClaudeCliUpdateForTests(opts: {
  exec?: ExecFn;
  fetch?: FetchLike;
  realpath?: (p: string) => Promise<string>;
}): void {
  execFn = opts.exec ?? defaultExecFile;
  fetchFn = opts.fetch ?? ((url, init) => fetch(url, init));
  realpathFn = opts.realpath ?? ((p) => fs.realpath(p));
  state = { ...IDLE_STATE };
  latestCache = null;
}

/** Called with every state change so all windows show the same thing. */
export function setClaudeCliUpdateListener(listener: ((state: ClaudeCliUpdateState) => void) | null): void {
  stateListener = listener;
}

export function isClaudeCliUpdating(): boolean {
  return state.phase === 'updating';
}

function setState(next: ClaudeCliUpdateState): ClaudeCliUpdateState {
  state = next;
  stateListener?.(next);
  return next;
}

/** How a `claude` executable (symlinks resolved) was installed. */
export function detectClaudeInstallKind(realPath: string): ClaudeCliInstallKind {
  const p = realPath.replace(/\\/g, '/');
  if (/\/node_modules\/@anthropic-ai\//i.test(p)) {
    return 'npm';
  }
  if (/\/Microsoft\/WinGet\/(Packages|Links)\//i.test(p)) {
    return 'winget';
  }
  if (/\/Caskroom\/[^/]+\//.test(p)) {
    return 'homebrew';
  }
  if (/\/\.local\/(bin|share\/claude)\//i.test(p)) {
    return 'native';
  }
  return 'managed';
}

/** Version from `winget show`. Field labels are localized, so take the first field that is only a version. */
export function parseWingetShowVersion(raw: string): string {
  return /^\S[^\r\n]{0,40}?[::]\s*(\d+\.\d+\.\d+)\s*$/m.exec(raw)?.[1] ?? '';
}

function isTruthyFlag(v: unknown): boolean {
  return ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());
}

/** The Claude Code user settings that steer updates: release channel and the `DISABLE_UPDATES` block. */
async function readUpdateSettings(configDir: string): Promise<Pick<ClaudeInstall, 'channel' | 'updatesDisabled'>> {
  let settings: { autoUpdatesChannel?: unknown; env?: Record<string, unknown> } = {};
  try {
    const dir = expandTildePath(configDir) || path.join(homedir(), '.claude');
    const parsed: unknown = JSON.parse(await fs.readFile(path.join(dir, 'settings.json'), 'utf-8'));
    if (parsed && typeof parsed === 'object') {
      settings = parsed;
    }
  } catch {
    // No settings file: defaults apply.
  }
  return {
    channel: settings.autoUpdatesChannel === 'stable' ? 'stable' : 'latest',
    updatesDisabled:
      isTruthyFlag(process.env['DISABLE_UPDATES']) || isTruthyFlag(settings.env?.['DISABLE_UPDATES']),
  };
}

async function resolveInstall(configDir: string): Promise<ClaudeInstall | null> {
  const cliPath = await resolveClaudeCliExecutable();
  if (!cliPath) {
    return null;
  }
  const real = await realpathFn(cliPath).catch(() => cliPath);
  const brew = /^(.*)\/Caskroom\/([^/]+)\//.exec(real);
  return {
    cliPath,
    kind: detectClaudeInstallKind(real),
    cask: brew?.[2] ?? 'claude-code',
    // Apps started from the desktop often lack Homebrew on PATH.
    brewPath: brew ? `${brew[1]}/bin/brew` : 'brew',
    ...(await readUpdateSettings(configDir)),
  };
}

function wingetPath(): string {
  const local = process.env['LOCALAPPDATA'];
  return local ? path.join(local, 'Microsoft', 'WindowsApps', 'winget.exe') : 'winget';
}

/** What the update button runs, as the user would type it. */
function updateCommand(install: ClaudeInstall): string {
  switch (install.kind) {
    case 'winget':
      return `winget upgrade ${WINGET_ID}`;
    case 'homebrew':
      return `brew upgrade --cask ${install.cask}`;
    case 'managed':
      return '';
    default:
      return 'claude update';
  }
}

async function installedVersion(cliPath: string, configDir: string): Promise<string> {
  const res = await execFn(cliPath, ['--version'], buildClaudeCliEnv(configDir), VERSION_TIMEOUT_MS);
  return res.exitCode === 0 ? (versionFromReleaseTag(parseClaudeVersion(res.stdout)) ?? '') : '';
}

async function fetchText(url: string): Promise<string> {
  const res = await fetchPinned(url, {
    fetchImpl: fetchFn,
    userAgent: 'ValkAde',
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    hosts: LATEST_HOSTS,
  });
  return readLimitedText(res, LOOKUP_MAX_BYTES);
}

async function lookUpLatest(install: ClaudeInstall): Promise<string> {
  switch (install.kind) {
    case 'winget': {
      const res = await execFn(
        wingetPath(),
        ['show', '--id', WINGET_ID, '--exact', '--source', 'winget', '--disable-interactivity'],
        process.env,
        LOOKUP_TIMEOUT_MS,
      );
      return res.exitCode === 0 ? parseWingetShowVersion(res.stdout) : '';
    }
    case 'homebrew': {
      const text = await fetchText(`https://formulae.brew.sh/api/cask/${encodeURIComponent(install.cask)}.json`);
      return String((JSON.parse(text) as { version?: unknown }).version ?? '');
    }
    case 'npm': {
      const text = await fetchText('https://registry.npmjs.org/-/package/@anthropic-ai/claude-code/dist-tags');
      return String((JSON.parse(text) as Record<string, unknown>)[install.channel] ?? '');
    }
    case 'native':
      return (await fetchText(`https://downloads.claude.ai/claude-code-releases/${install.channel}`)).trim();
    default:
      return '';
  }
}

/** Newest version for this install, or '' when it can't be determined. Only successful lookups are cached. */
async function latestVersion(install: ClaudeInstall, refresh: boolean): Promise<string> {
  const key = `${install.kind}|${install.channel}|${install.cask}`;
  if (!refresh && latestCache?.key === key && Date.now() - latestCache.at < LATEST_TTL_MS) {
    return latestCache.version;
  }
  try {
    const version = versionFromReleaseTag(await lookUpLatest(install)) ?? '';
    if (version) {
      latestCache = { key, at: Date.now(), version };
    }
    return version;
  } catch (err) {
    console.warn('[claude-cli] Checking for a Claude Code update failed:', err);
    return '';
  }
}

/** Compares the installed CLI with its release source. While an update runs, returns the running state. */
export async function checkClaudeCliUpdate(opts: {
  configDir: string;
  refresh?: boolean;
}): Promise<ClaudeCliUpdateState> {
  if (isClaudeCliUpdating()) {
    return state;
  }
  const install = await resolveInstall(opts.configDir);
  let next: ClaudeCliUpdateState = { ...IDLE_STATE };
  if (install) {
    const [current, latest] = await Promise.all([
      installedVersion(install.cliPath, opts.configDir),
      install.updatesDisabled ? '' : latestVersion(install, opts.refresh === true),
    ]);
    next = {
      ...IDLE_STATE,
      installKind: install.kind,
      currentVersion: current,
      latestVersion: latest,
      updateAvailable: Boolean(current && latest) && compareAppVersions(latest, current) > 0,
      updateCommand: updateCommand(install),
    };
  }
  // An update may have started while this check was running; its state wins.
  return isClaudeCliUpdating() ? state : setState(next);
}

/** The last readable lines of a tool's output, without colors or progress bars. */
function outputTail(raw: string): string {
  return raw
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .split(/[\r\n]+/)
    .map((l) => l.trim())
    .filter((l) => /\p{L}{2}/u.test(l))
    .slice(-2)
    .join(' ')
    .slice(0, 300);
}

function runUpdater(install: ClaudeInstall, configDir: string): ReturnType<ExecFn> {
  const run = (file: string, args: string[], env: NodeJS.ProcessEnv): ReturnType<ExecFn> =>
    execFn(file, args, env, UPDATE_TIMEOUT_MS, UPDATE_MAX_OUTPUT_BYTES);
  switch (install.kind) {
    case 'winget':
      return run(
        wingetPath(),
        ['upgrade', '--id', WINGET_ID, '--exact', '--source', 'winget', '--silent', '--disable-interactivity'],
        process.env,
      );
    case 'homebrew':
      return run(install.brewPath, ['upgrade', '--cask', install.cask], process.env);
    default:
      return run(install.cliPath, ['update'], buildClaudeCliEnv(configDir));
  }
}

/** Installs the newest Claude Code. Refused while `isBusy` (a running CLI locks its executable on Windows). */
export async function runClaudeCliUpdate(opts: {
  configDir: string;
  isBusy: () => boolean;
}): Promise<ClaudeCliUpdateState> {
  if (isClaudeCliUpdating()) {
    return state;
  }
  if (opts.isBusy()) {
    return setState({
      ...state,
      error: 'Claude Code is working in a chat. Wait for it to finish or stop it, then update.',
    });
  }
  const previous = state;
  setState({ ...previous, phase: 'updating', error: '' });
  try {
    const install = await resolveInstall(opts.configDir);
    if (!install || install.kind === 'managed' || install.updatesDisabled) {
      return setState({ ...previous, updateAvailable: false, error: 'ValkAde can’t update this Claude Code install.' });
    }
    const before = (await installedVersion(install.cliPath, opts.configDir)) || previous.currentVersion;
    const res = await runUpdater(install, opts.configDir);
    resetClaudeCliStatusCache();
    const after = await installedVersion((await resolveClaudeCliExecutable()) ?? install.cliPath, opts.configDir);

    if (after && before && compareAppVersions(after, before) > 0) {
      const latest = previous.latestVersion;
      return setState({
        ...previous,
        installKind: install.kind,
        currentVersion: after,
        updateAvailable: Boolean(latest) && compareAppVersions(latest, after) > 0,
        updateCommand: updateCommand(install),
        error: '',
      });
    }
    const error = [
      after ? `Claude Code was not updated (still v${after}).` : 'The update failed, and Claude Code no longer runs.',
      outputTail(`${res.stdout}\n${res.stderr}`),
      install.kind === 'winget' ? 'If Claude Code is open in another window, close it and try again.' : '',
    ]
      .filter(Boolean)
      .join(' ');
    console.warn(`[claude-cli] ${updateCommand(install)} exited ${res.exitCode}: ${error}`);
    return setState({ ...previous, currentVersion: after || previous.currentVersion, error });
  } catch (err) {
    return setState({ ...previous, error: err instanceof Error ? err.message : String(err) });
  }
}
