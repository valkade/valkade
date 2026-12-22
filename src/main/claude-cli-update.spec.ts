import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import path = require('path');
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureClaudeCliStatusForTests } from './claude-cli-status';
import {
  checkClaudeCliUpdate,
  configureClaudeCliUpdateForTests,
  detectClaudeInstallKind,
  isClaudeCliUpdating,
  parseWingetShowVersion,
  runClaudeCliUpdate,
  setClaudeCliUpdateListener,
} from './claude-cli-update';

const WINGET_EXE =
  'C:\\Users\\dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Anthropic.ClaudeCode_Microsoft.Winget.Source_8wekyb3d8bbwe\\claude.exe';
const NATIVE_EXE = 'C:\\Users\\dev\\.local\\bin\\claude.exe';

const ok = (stdout = '') => ({ stdout, stderr: '', exitCode: 0 });

describe('claude-cli-update', () => {
  let configDir: string;
  /** Version the fake CLI reports; the fake updaters change it. */
  let installed: string;
  let calls: string[][];

  function setup(opts: {
    exe: string;
    latest?: string;
    onUpdate?: () => { stdout: string; stderr: string; exitCode: number } | Promise<never>;
  }) {
    configureClaudeCliStatusForTests({ resolveExe: async () => opts.exe, skipTranscriptScan: true });
    const fetchMock = vi.fn(async (_url: string) => new Response(`${opts.latest ?? ''}\n`));
    configureClaudeCliUpdateForTests({
      realpath: async (p) => p,
      fetch: fetchMock,
      exec: async (file, args) => {
        calls.push([path.win32.basename(file), ...args]);
        if (args[0] === '--version') {
          return ok(`${installed} (Claude Code)`);
        }
        if (args[0] === 'show') {
          return ok(`Found Claude Code [Anthropic.ClaudeCode]\r\nVersion: ${opts.latest}\r\nPublisher: Anthropic PBC\r\n`);
        }
        return opts.onUpdate?.() ?? ok();
      },
    });
    return fetchMock;
  }

  const update = (isBusy = () => false) => runClaudeCliUpdate({ configDir, isBusy });

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(tmpdir(), 'valkade-claude-cli-update-'));
    installed = '2.1.333';
    calls = [];
    vi.stubEnv('DISABLE_UPDATES', '');
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(async () => {
    setClaudeCliUpdateListener(null);
    configureClaudeCliUpdateForTests({});
    configureClaudeCliStatusForTests({});
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await fs.rm(configDir, { recursive: true, force: true });
  });

  it('recognizes how the CLI was installed', () => {
    expect(detectClaudeInstallKind(WINGET_EXE)).toBe('winget');
    expect(detectClaudeInstallKind(NATIVE_EXE)).toBe('native');
    expect(detectClaudeInstallKind('/home/dev/.local/share/claude/versions/2.1.333')).toBe('native');
    expect(detectClaudeInstallKind('/opt/homebrew/Caskroom/claude-code@latest/2.1.333/claude')).toBe('homebrew');
    expect(detectClaudeInstallKind('/usr/lib/node_modules/@anthropic-ai/claude-code/cli.js')).toBe('npm');
    expect(detectClaudeInstallKind('/home/dev/.local/share/mise/installs/claude/2.1.333/claude')).toBe('managed');
    expect(detectClaudeInstallKind('/usr/bin/claude')).toBe('managed');
  });

  it('reads the version from localized winget output', () => {
    expect(parseWingetShowVersion('Found Claude Code [Anthropic.ClaudeCode]\r\nVersion: 2.1.354\r\n')).toBe('2.1.354');
    expect(parseWingetShowVersion('Claude Code\n版本: 2.1.354\n')).toBe('2.1.354');
    expect(parseWingetShowVersion('No package found matching input criteria.')).toBe('');
  });

  it('compares a WinGet install with WinGet, not the faster native channel', async () => {
    const fetchMock = setup({ exe: WINGET_EXE, latest: '2.1.354' });
    expect(await checkClaudeCliUpdate({ configDir })).toMatchObject({
      installKind: 'winget',
      currentVersion: '2.1.333',
      latestVersion: '2.1.354',
      updateAvailable: true,
      updateCommand: 'winget upgrade Anthropic.ClaudeCode',
    });
    expect(fetchMock).not.toHaveBeenCalled();

    installed = '2.1.354';
    expect((await checkClaudeCliUpdate({ configDir })).updateAvailable).toBe(false);
  });

  it('follows the stable channel from Claude Code settings and never offers a downgrade', async () => {
    await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ autoUpdatesChannel: 'stable' }));
    const fetchMock = setup({ exe: NATIVE_EXE, latest: '2.1.300' });
    const state = await checkClaudeCliUpdate({ configDir });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('https://downloads.claude.ai/claude-code-releases/stable');
    expect(state).toMatchObject({ latestVersion: '2.1.300', updateAvailable: false });
  });

  it('offers nothing when updates are disabled or the lookup fails', async () => {
    setup({ exe: NATIVE_EXE, latest: '<html>' });
    expect((await checkClaudeCliUpdate({ configDir })).updateAvailable).toBe(false);

    await fs.writeFile(path.join(configDir, 'settings.json'), JSON.stringify({ env: { DISABLE_UPDATES: '1' } }));
    const fetchMock = setup({ exe: NATIVE_EXE, latest: '2.1.356' });
    expect((await checkClaudeCliUpdate({ configDir })).updateAvailable).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('caches the latest version until a forced re-check', async () => {
    const fetchMock = setup({ exe: NATIVE_EXE, latest: '2.1.356' });
    await checkClaudeCliUpdate({ configDir });
    await checkClaudeCliUpdate({ configDir });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await checkClaudeCliUpdate({ configDir, refresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('updates a WinGet install through winget and reports each phase', async () => {
    setup({
      exe: WINGET_EXE,
      latest: '2.1.354',
      onUpdate: () => {
        expect(isClaudeCliUpdating()).toBe(true);
        installed = '2.1.354';
        return ok('Successfully installed');
      },
    });
    await checkClaudeCliUpdate({ configDir });
    const phases: string[] = [];
    setClaudeCliUpdateListener((s) => phases.push(s.phase));

    expect(await update()).toMatchObject({ phase: 'idle', currentVersion: '2.1.354', updateAvailable: false, error: '' });
    expect(phases).toEqual(['updating', 'idle']);
    expect(calls.find((c) => c.includes('upgrade'))?.slice(0, 4)).toEqual([
      expect.stringMatching(/^winget/),
      'upgrade',
      '--id',
      'Anthropic.ClaudeCode',
    ]);
    expect(calls.some((c) => c[1] === 'update')).toBe(false);
  });

  it('updates a native install through `claude update`', async () => {
    setup({ exe: NATIVE_EXE, latest: '2.1.356', onUpdate: () => ((installed = '2.1.356'), ok()) });
    await checkClaudeCliUpdate({ configDir });
    expect(await update()).toMatchObject({ currentVersion: '2.1.356', updateAvailable: false, error: '' });
    expect(calls).toContainEqual(['claude.exe', 'update']);
  });

  it('reports failure when the updater exits 0 but the version did not change', async () => {
    setup({
      exe: NATIVE_EXE,
      latest: '2.1.356',
      onUpdate: () => ok('\x1b[33mAnother Claude process is running. Try again in a moment.\x1b[39m\n'),
    });
    await checkClaudeCliUpdate({ configDir });
    const state = await update();
    expect(state).toMatchObject({ phase: 'idle', updateAvailable: true });
    expect(state.error).toBe(
      'Claude Code was not updated (still v2.1.333). Another Claude process is running. Try again in a moment.',
    );
  });

  it('does not touch the CLI while a turn is running', async () => {
    setup({ exe: WINGET_EXE, latest: '2.1.354' });
    await checkClaudeCliUpdate({ configDir });
    calls = [];
    const state = await update(() => true);
    expect(state).toMatchObject({ phase: 'idle', updateAvailable: true });
    expect(state.error).toContain('working in a chat');
    expect(calls).toEqual([]);
  });

  it('leaves the updating phase when the updater throws', async () => {
    setup({ exe: NATIVE_EXE, latest: '2.1.356', onUpdate: () => Promise.reject(new Error('spawn failed')) });
    await checkClaudeCliUpdate({ configDir });
    expect(await update()).toMatchObject({ phase: 'idle', updateAvailable: true, error: 'spawn failed' });
    expect(isClaudeCliUpdating()).toBe(false);
  });
});
