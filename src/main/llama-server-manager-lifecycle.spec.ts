/**
 * Lifecycle races: overlapping start, stop during health wait, spawn errors, embed crash.
 */
import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import * as path from 'path';
import * as os from 'os';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../shared';

const { spawnMock, spawnSyncMock, sendMock, totalmemMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  spawnSyncMock: vi.fn(() => ({ status: 0 })),
  sendMock: vi.fn(),
  totalmemMock: vi.fn(() => 64 * 1024 * 1024 * 1024),
}));

vi.mock('child_process', () => ({
  spawn: spawnMock,
  spawnSync: spawnSyncMock,
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, totalmem: totalmemMock }, totalmem: totalmemMock };
});

vi.mock('./python/workspace-sync', () => ({ syncRuntimeConfigToPython: vi.fn(async () => undefined) }));

vi.mock('./runtime/dependency-manager', () => ({
  rewriteManagedLlamaCommand: (command: string, managedBinary: string | null) => {
    if (!managedBinary) {
      return command;
    }
    const trimmed = command.trim();
    if (!trimmed) {
      return command;
    }
    const m = /^(["']?)llama-server(?:\.exe)?\1(\s|$)/i.exec(trimmed);
    if (!m) {
      return command;
    }
    const rest = trimmed.slice(m[0].length);
    return `"${managedBinary}"${rest ? (rest.startsWith(' ') ? rest : ` ${rest}`) : ''}`;
  },
}));

let tempBinDir = '';
let managedBin = '';

vi.mock('./paths', () => ({
  getRuntimeBinDir: () => tempBinDir,
  getManagedLlamaServerPath: () => managedBin || null,
  getAppDataDir: () => tempBinDir,
}));

vi.mock('./config/load-save', () => ({
  loadConfigSync: () => ({
    modelManager: { huggingFaceToken: '', customModelsDir: '' },
    llmProviders: [],
  }),
}));

vi.mock('./state', () => ({
  mainState: {
    mainWindow: {
      webContents: { send: sendMock },
    },
  },
}));

vi.mock('./log-ingest', () => ({ ingestElectronLog: vi.fn() }));

vi.mock('electron', () => ({
  app: {
    getPath: () => os.tmpdir(),
    isPackaged: false,
    setPath: () => undefined,
  },
}));

vi.mock('net', () => {
  let port = 41000;
  return {
    createServer: () => {
      const assigned = ++port;
      return {
        listen(_p: unknown, _h: unknown, cb?: () => void) {
          const fn = typeof _h === 'function' ? _h : cb;
          if (typeof fn === 'function') {
            queueMicrotask(fn);
          }
        },
        address: () => ({ port: assigned }),
        close: (cb?: () => void) => {
          cb?.();
        },
        on() {
          return this;
        },
      };
    },
  };
});

import {
  getManagedLlamaConsoles,
  getManagedLlamaPidsReplacedBy,
  startManagedLlamaServers,
  stopManagedLlamaServers,
  stopAllManagedLlamaServers,
  getLlamaManagedRuntimeOverrides,
  isManagedLlamaRunningForActivePreset,
  reapOrphanManagedLlamaServers,
} from './llama-server-manager';
import { ingestElectronLog } from './log-ingest';
import { setLlamaServerStopGraceMs } from './utils/stop-llama-server';

type FakeProc = EventEmitter & {
  pid: number;
  killed: boolean;
  kill: ReturnType<typeof vi.fn>;
  stdout: PassThrough;
  stderr: PassThrough;
  stdin: null;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
};

function fakeProc(pid: number): FakeProc {
  const proc = new EventEmitter() as FakeProc;
  proc.pid = pid;
  proc.killed = false;
  proc.kill = vi.fn();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = null;
  proc.exitCode = null;
  proc.signalCode = null;
  return proc;
}

function makeConfig(opts?: { embed?: boolean; secondModel?: boolean }): AppConfig {
  const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const model = (id: string, gguf: string) => ({
    id,
    name: 'model',
    model: 'm',
    contextWindowTokens: 8192,
    thinkingMode: 'off',
    samplingPreset: 'default',
    llamaCppManaged: {
      chatRunCommand: `${binName} --host 127.0.0.1 --port {{PORT}} -m ${gguf}`,
      embeddingRunCommand: opts?.embed
        ? `${binName} --host 127.0.0.1 --port {{PORT}} -m /e.gguf --embedding`
        : '',
    },
  });
  return {
    activeLlmModelId: 'm1',
    llmProviders: [
      {
        id: 'p1',
        name: 'local',
        provider: 'llamacpp',
        baseUrl: 'http://127.0.0.1:8080/v1',
        apiKey: '',
        models: [model('m1', '/m.gguf'), ...(opts?.secondModel ? [model('m2', '/m2.gguf')] : [])],
      },
    ],
    modelManager: { huggingFaceToken: '', customModelsDir: '' },
  } as AppConfig;
}

describe('managed llama-server lifecycle', () => {
  const procs: FakeProc[] = [];

  beforeEach(() => {
    setLlamaServerStopGraceMs(0);
    procs.length = 0;
    sendMock.mockReset();
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: 0 });
    spawnMock.mockReset();
    vi.mocked(ingestElectronLog).mockReset();
    spawnMock.mockImplementation((cmd: string) => {
      if (cmd === 'powershell.exe') {
        // CTRL_C helper: report success on the next tick, do not count as a llama-server.
        const helper = fakeProc(777);
        setTimeout(() => helper.emit('close', 0), 0);
        return helper;
      }
      const p = fakeProc(2000 + procs.length);
      procs.push(p);
      return p;
    });
    // Fake PIDs may collide with live processes; never let a stop reach the real kill().
    vi.spyOn(process, 'kill').mockImplementation(() => true);

    tempBinDir = mkdtempSync(path.join(os.tmpdir(), 'clara-llama-life-'));
    mkdirSync(tempBinDir, { recursive: true });
    const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    managedBin = path.join(tempBinDir, binName);
    writeFileSync(managedBin, '#!/bin/sh\n');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('not listening');
      }),
    );
  });

  afterEach(() => {
    // Quit-path stop is synchronous; run it while the grace is still 0.
    stopAllManagedLlamaServers();
    setLlamaServerStopGraceMs(15_000);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    rmSync(tempBinDir, { recursive: true, force: true });
  });

  it('keeps the console of each server since its last start, for a window that opens later', async () => {
    const cfg = makeConfig();
    const consoleOf = () => getManagedLlamaConsoles().find((entry) => entry.modelId === 'm1');
    const chatText = () => consoleOf()?.streams.find((entry) => entry.stream === 'chat')?.text ?? '';

    const first = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    procs[0].stdout.write('loading model\n');
    procs[0].stderr.write('warming up\n');
    await vi.waitFor(() => expect(chatText()).toContain('warming up'));

    expect(consoleOf()?.phase).toBe('loading');
    expect(chatText()).toMatch(/\[Starting llama-server\][\s\S]*loading model[\s\S]*warming up/);
    // A window clears the console on the start event, so the note about it is sent after the event.
    const sent = sendMock.mock.calls.map(([channel, payload]) => `${channel}:${payload.phase ?? payload.data}`);
    expect(sent.findIndex((line) => line === 'llama-server-lifecycle:starting')).toBeLessThan(
      sent.findIndex((line) => line.includes('Starting llama-server')),
    );

    await stopManagedLlamaServers('m1');
    await first;
    // Stopped, and still readable.
    expect(consoleOf()?.phase).toBe('off');
    expect(chatText()).toContain('loading model');
    expect(chatText()).toContain('[llama-server stopped]');

    // The next start begins a fresh console.
    const second = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalledTimes(2));
    expect(chatText()).not.toContain('loading model');
    expect(chatText()).toContain('[Starting llama-server]');
    await stopManagedLlamaServers('m1');
    await second;
  });

  it('rejects a second start while the first is still in flight', async () => {
    const cfg = makeConfig();
    const first = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const second = await startManagedLlamaServers('m1', cfg);
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.error).toMatch(/already running/i);
    }
    await stopManagedLlamaServers('m1');
    const firstResult = await first;
    expect(firstResult.ok).toBe(false);
  });

  it('stop during health wait kills the process and does not emit running', async () => {
    const cfg = makeConfig();
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    expect(procs[0]).toBeDefined();
    const stopP = stopManagedLlamaServers('m1');
    // State is torn down synchronously even though the kill drains off the loop.
    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(false);
    await stopP;
    if (process.platform === 'win32') {
      expect(spawnSyncMock).toHaveBeenCalledWith(
        'taskkill',
        ['/pid', String(procs[0].pid), '/t', '/f'],
        expect.objectContaining({ windowsHide: true }),
      );
    } else {
      expect(process.kill).toHaveBeenCalledWith(-procs[0].pid, 'SIGKILL');
    }
    const result = await startP;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/stopped/i);
    }
    const runningEmits = sendMock.mock.calls.filter(
      (c) => c[0] === 'llama-server-lifecycle' && (c[1] as { phase?: string })?.phase === 'running',
    );
    expect(runningEmits).toHaveLength(0);
    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(false);
  });

  it('keeps draining PIDs in the pidfile and defers a restart until the old pair is gone', async () => {
    setLlamaServerStopGraceMs(150);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig();
    expect((await startManagedLlamaServers('m1', cfg)).ok).toBe(true);
    const oldPid = procs[0].pid;
    const pidPath = path.join(tempBinDir, 'managed-llama.pids.json');

    const stopP = stopManagedLlamaServers('m1');
    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(false);
    // Still winding down: a crash right now must let the next session reap it.
    expect(JSON.parse(readFileSync(pidPath, 'utf8'))).toContain(oldPid);

    const restartP = startManagedLlamaServers('m1', cfg);
    await new Promise((r) => setTimeout(r, 30));
    expect(procs).toHaveLength(1);

    await stopP;
    expect((await restartP).ok).toBe(true);
    expect(procs).toHaveLength(2);
    const pids = JSON.parse(readFileSync(pidPath, 'utf8')) as number[];
    expect(pids).toContain(procs[1].pid);
    expect(pids).not.toContain(oldPid);
  });

  it('defers starting another preset until a draining pair has released its VRAM', async () => {
    setLlamaServerStopGraceMs(150);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig({ secondModel: true });
    expect((await startManagedLlamaServers('m1', cfg)).ok).toBe(true);

    const stopP = stopManagedLlamaServers('m1');
    const otherP = startManagedLlamaServers('m2', cfg);
    await new Promise((r) => setTimeout(r, 30));
    expect(procs).toHaveLength(1);

    await stopP;
    expect((await otherP).ok).toBe(true);
    expect(procs).toHaveLength(2);
    await stopManagedLlamaServers('m2');
  });

  it("leaves only a preset's own chat server and draining servers out of the VRAM other apps hold", async () => {
    setLlamaServerStopGraceMs(150);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig({ embed: true, secondModel: true });
    expect((await startManagedLlamaServers('m1', cfg)).ok).toBe(true);
    expect((await startManagedLlamaServers('m2', cfg)).ok).toBe(true);
    // Chat then embedding for each preset.
    const [m1Chat, , m2Chat, m2Embed] = procs.map((p) => p.pid);
    const byPid = (pids: number[]) => [...pids].sort((a, b) => a - b);

    // m1's embedding server comes back with it, and m2 keeps running beside it.
    expect(getManagedLlamaPidsReplacedBy('m1')).toEqual([m1Chat]);
    expect(getManagedLlamaPidsReplacedBy(undefined)).toEqual([]);

    const stopP = stopManagedLlamaServers('m2');
    expect(byPid(getManagedLlamaPidsReplacedBy('m1'))).toEqual(byPid([m1Chat!, m2Chat!, m2Embed!]));
    await stopP;
    expect(getManagedLlamaPidsReplacedBy('m1')).toEqual([m1Chat]);
  });

  it('fails fast when spawn emits error', async () => {
    spawnMock.mockImplementation(() => {
      const p = fakeProc(3001);
      procs.push(p);
      queueMicrotask(() => p.emit('error', new Error('ENOENT')));
      return p;
    });
    const cfg = makeConfig();
    const result = await startManagedLlamaServers('m1', cfg);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/failed to start/i);
    }
  }, 10_000);

  it('clears embed after a post-ready crash and leaves chat running', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig({ embed: true });
    const result = await startManagedLlamaServers('m1', cfg);
    expect(result.ok).toBe(true);
    expect(procs.length).toBe(2);
    const ovReady = getLlamaManagedRuntimeOverrides(cfg);
    expect(ovReady.m1.baseUrl).toMatch(/127\.0\.0\.1:\d+\/v1/);
    expect(ovReady.m1.embeddingsBaseUrl).toMatch(/127\.0\.0\.1:\d+\/v1/);

    const embed = procs[1];
    embed.exitCode = 1;
    embed.emit('exit', 1, null);
    await Promise.resolve();

    const ov = getLlamaManagedRuntimeOverrides(cfg);
    expect(ov.m1.baseUrl).toMatch(/127\.0\.0\.1:\d+\/v1/);
    expect(ov.m1.embeddingsBaseUrl).toBe('');
    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(true);
  });

  it('logs unexpected chat exit and stops the managed pair', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig();
    const result = await startManagedLlamaServers('m1', cfg);
    expect(result.ok).toBe(true);
    vi.mocked(ingestElectronLog).mockClear();

    const chat = procs[0];
    chat.exitCode = 1;
    chat.emit('exit', 1, null);
    await Promise.resolve();

    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(false);
    const messages = vi.mocked(ingestElectronLog).mock.calls.map((c) => String(c[2]));
    expect(messages.some((m) => /chat llama-server process exited/.test(m) && /unexpected=true/.test(m))).toBe(
      true,
    );
    expect(messages.some((m) => /stopped managed llama-server/.test(m))).toBe(true);
  });

  it('logs embed process exit without stopping chat', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig({ embed: true });
    const result = await startManagedLlamaServers('m1', cfg);
    expect(result.ok).toBe(true);
    vi.mocked(ingestElectronLog).mockClear();

    const embed = procs[1];
    embed.exitCode = 1;
    embed.emit('exit', 1, null);
    await Promise.resolve();

    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(true);
    const messages = vi.mocked(ingestElectronLog).mock.calls.map((c) => String(c[2]));
    expect(messages.some((m) => /embed llama-server process exited/.test(m) && /unexpected=true/.test(m))).toBe(
      true,
    );
  });

  it('does not ingest llama-server stdout or stderr into app logs', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true })),
    );
    const cfg = makeConfig();
    const result = await startManagedLlamaServers('m1', cfg);
    expect(result.ok).toBe(true);
    vi.mocked(ingestElectronLog).mockClear();

    procs[0].stdout.emit('data', Buffer.from('print_info: n_ctx = 8192\n'));
    procs[0].stderr.emit('data', Buffer.from('slot 0 is busy processing\n'));
    await Promise.resolve();

    expect(vi.mocked(ingestElectronLog)).not.toHaveBeenCalled();
    expect(sendMock).toHaveBeenCalledWith(
      'llama-server-output',
      expect.objectContaining({ stream: 'chat', fd: 'stderr', data: 'slot 0 is busy processing\n' }),
    );
  });

  it('logs spawn errors to the llama logger', async () => {
    spawnMock.mockImplementation(() => {
      const p = fakeProc(3001);
      procs.push(p);
      queueMicrotask(() => p.emit('error', new Error('ENOENT')));
      return p;
    });
    const cfg = makeConfig();
    await startManagedLlamaServers('m1', cfg);
    const messages = vi.mocked(ingestElectronLog).mock.calls.map((c) => String(c[2]));
    expect(messages.some((m) => /chat llama-server spawn error/.test(m) && /ENOENT/.test(m))).toBe(true);
  });

  it('does not require a bundled chat template for the gemma preset', async () => {
    const cfg = makeConfig();
    cfg.llmProviders[0].models[0].optimizationPreset = 'gemma';
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    await stopManagedLlamaServers('m1');
    await startP;
  });

  it('fails start when --chat-template-file points at a missing file', async () => {
    const cfg = makeConfig();
    const managed = cfg.llmProviders[0].models[0].llamaCppManaged!;
    const missing = path.join(tempBinDir, 'missing.jinja');
    managed.chatRunCommand = `${managed.chatRunCommand} --chat-template-file ${missing}`;
    const result = await startManagedLlamaServers('m1', cfg);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toMatch(/Chat template file was not found/i);
    }
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('injects --no-webui and -np 1 when the saved command omits them, and no --cache-ram', async () => {
    const cfg = makeConfig();
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args).toContain('--no-webui');
    const npAt = args.indexOf('-np');
    expect(npAt).toBeGreaterThanOrEqual(0);
    expect(args[npAt + 1]).toBe('1');
    expect(args).not.toContain('--cache-ram');
    await stopManagedLlamaServers('m1');
    await startP;
  });

  it('holds --fit at the context floor when the saved command sets no -c', async () => {
    const startP = startManagedLlamaServers('m1', makeConfig());
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args[args.indexOf('--fit-ctx') + 1]).toBe('16384');
    await stopManagedLlamaServers('m1');
    await startP;
  });

  it('leaves the floor out when the saved command sets a -c', async () => {
    const cfg = makeConfig();
    const managed = cfg.llmProviders[0].models[0].llamaCppManaged!;
    managed.chatRunCommand = `${managed.chatRunCommand} -c 128000`;
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args).not.toContain('--fit-ctx');
    expect(args[args.indexOf('-c') + 1]).toBe('128000');
    await stopManagedLlamaServers('m1');
    await startP;
  });

  describe('on a machine with little RAM', () => {
    beforeEach(() => {
      totalmemMock.mockReturnValue(16 * 1024 * 1024 * 1024);
    });

    afterEach(() => {
      totalmemMock.mockReturnValue(64 * 1024 * 1024 * 1024);
    });

    it('limits the prompt cache', async () => {
      const startP = startManagedLlamaServers('m1', makeConfig());
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
      const args = spawnMock.mock.calls[0]?.[1] as string[];
      expect(args[args.indexOf('--cache-ram') + 1]).toBe('2048');
      await stopManagedLlamaServers('m1');
      await startP;
    });

    it('leaves a --cache-ram the command sets alone', async () => {
      const cfg = makeConfig();
      const managed = cfg.llmProviders[0].models[0].llamaCppManaged!;
      managed.chatRunCommand = `${managed.chatRunCommand} --cache-ram -1`;
      const startP = startManagedLlamaServers('m1', cfg);
      await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
      const args = spawnMock.mock.calls[0]?.[1] as string[];
      expect(args.filter((arg) => arg === '--cache-ram')).toHaveLength(1);
      expect(args[args.indexOf('--cache-ram') + 1]).toBe('-1');
      await stopManagedLlamaServers('m1');
      await startP;
    });
  });

  it('puts the end of the log in the error when the embedding server exits during start', async () => {
    // Chat answers; embedding, the second process, never does.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        if (procs.length > 1) {
          throw new Error('not listening');
        }
        return { ok: true };
      }),
    );
    const startP = startManagedLlamaServers('m1', makeConfig({ embed: true }));
    await vi.waitFor(() => expect(procs).toHaveLength(2));
    const embed = procs[1] as FakeProc;
    embed.stderr.emit('data', Buffer.from(`${'early line\n'.repeat(300)}srv load_model: failed to load model\n`));
    embed.exitCode = 1;
    embed.emit('exit', 1, null);
    const result = await startP;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('process ended (exit 1)');
      expect(result.error).toContain('failed to load model');
      expect(result.error.length).toBeLessThan(2000);
    }
  });

  it('puts the end of the log in the error when the chat server exits during start', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('not listening');
      }),
    );
    const cfg = makeConfig();
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(procs).toHaveLength(1));
    const chat = procs[0] as FakeProc;
    chat.stderr.emit('data', Buffer.from(`${'early line\n'.repeat(300)}K cache type q8_0 does not divide n_embd_head_k\n`));
    chat.exitCode = 1;
    chat.emit('exit', 1, null);
    const result = await startP;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('process ended (exit 1)');
      expect(result.error).toContain('does not divide n_embd_head_k');
      expect(result.error.length).toBeLessThan(2000);
    }
    expect(isManagedLlamaRunningForActivePreset(cfg)).toBe(false);
    const messages = vi.mocked(ingestElectronLog).mock.calls.map((c) => String(c[2]));
    expect(messages.some((m) => /stopped managed llama-server/.test(m))).toBe(true);
    const stopped = sendMock.mock.calls.filter(
      (c) => c[0] === 'llama-server-lifecycle' && (c[1] as { phase?: string })?.phase === 'stopped',
    );
    expect(stopped).toHaveLength(1);
  });

  it('gives the download hint when the chat server exits during start', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('not listening');
      }),
    );
    const startP = startManagedLlamaServers('m1', makeConfig());
    await vi.waitFor(() => expect(procs).toHaveLength(1));
    const chat = procs[0] as FakeProc;
    chat.stderr.emit('data', Buffer.from('common_download_file_single: HEAD failed, status: 404\n'));
    chat.exitCode = 1;
    chat.emit('exit', 1, null);
    const result = await startP;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('returned 404. Verify the model id');
    }
  });

  describe('the last output of a server', () => {
    const lastOutput = () =>
      vi.mocked(ingestElectronLog).mock.calls.map((c) => String(c[2])).filter((m) => /last output/.test(m));

    beforeEach(async () => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: true })),
      );
      await startManagedLlamaServers('m1', makeConfig());
      vi.mocked(ingestElectronLog).mockClear();
    });

    it('is logged once the streams close when the server crashes', () => {
      const chat = procs[0] as FakeProc;
      chat.stderr.emit('data', Buffer.from('GGML_ASSERT(n_embd) failed\n'));
      chat.exitCode = 134;
      chat.emit('exit', 134, null);
      expect(lastOutput()).toEqual([]);
      chat.stderr.emit('data', Buffer.from('fatal error\n'));
      chat.emit('close', 134, null);
      expect(lastOutput()).toHaveLength(1);
      expect(lastOutput()[0]).toContain('GGML_ASSERT(n_embd) failed');
      expect(lastOutput()[0]).toContain('fatal error');
    });

    it('is left out when the server is stopped', async () => {
      const chat = procs[0] as FakeProc;
      chat.stderr.emit('data', Buffer.from('slot 0 is busy processing\n'));
      await stopManagedLlamaServers('m1');
      chat.exitCode = 1;
      chat.emit('exit', 1, null);
      chat.emit('close', 1, null);
      expect(lastOutput()).toEqual([]);
    });
  });

  it('injects --reasoning-format none for the gemma preset so thought streams in content', async () => {
    const cfg = makeConfig();
    cfg.llmProviders[0].models[0].optimizationPreset = 'gemma';
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    const fmtAt = args.indexOf('--reasoning-format');
    expect(fmtAt).toBeGreaterThanOrEqual(0);
    expect(args[fmtAt + 1]).toBe('none');
    await stopManagedLlamaServers('m1');
    await startP;
  });

  it('does not inject --reasoning-format for a non-gemma preset', async () => {
    const cfg = makeConfig();
    const startP = startManagedLlamaServers('m1', cfg);
    await vi.waitFor(() => expect(spawnMock).toHaveBeenCalled());
    const args = spawnMock.mock.calls[0]?.[1] as string[];
    expect(args).not.toContain('--reasoning-format');
    await stopManagedLlamaServers('m1');
    await startP;
  });

  /**
   * Answer ``tasklist`` / ``ps`` image lookups from ``images`` (pid -> executable name);
   * PIDs missing from the map look like they no longer exist.
   */
  function mockProcessImages(images: Record<number, string>): void {
    spawnSyncMock.mockImplementation(((cmd: string, args: string[]) => {
      if (cmd === 'tasklist') {
        const pid = Number(/PID eq (\d+)/.exec(args[1] ?? '')?.[1]);
        const image = images[pid];
        return {
          status: 0,
          stdout: image
            ? `"${image}","${pid}","Console","1","1,234 K"\r\n`
            : 'INFO: No tasks are running which match the specified criteria.\r\n',
        };
      }
      if (cmd === 'ps') {
        const pid = Number(args[1]);
        const image = images[pid];
        return image ? { status: 0, stdout: `${image}\n` } : { status: 1, stdout: '' };
      }
      return { status: 0 };
    }) as never);
  }

  it('reaps llama-server PIDs persisted from a previous session', async () => {
    const pidPath = path.join(tempBinDir, 'managed-llama.pids.json');
    writeFileSync(pidPath, JSON.stringify([55501, 55502]));
    mockProcessImages({ 55501: 'llama-server.exe', 55502: 'llama-server' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await reapOrphanManagedLlamaServers();
    if (process.platform === 'win32') {
      expect(spawnSyncMock).toHaveBeenCalledWith(
        'taskkill',
        ['/pid', '55501', '/t', '/f'],
        expect.objectContaining({ windowsHide: true }),
      );
      expect(spawnSyncMock).toHaveBeenCalledWith(
        'taskkill',
        ['/pid', '55502', '/t', '/f'],
        expect.objectContaining({ windowsHide: true }),
      );
    } else {
      expect(killSpy).toHaveBeenCalledWith(-55501, 'SIGKILL');
      expect(killSpy).toHaveBeenCalledWith(-55502, 'SIGKILL');
    }
    expect(existsSync(pidPath)).toBe(false);
  });

  it('does not kill a recycled PID that no longer belongs to llama-server', async () => {
    const pidPath = path.join(tempBinDir, 'managed-llama.pids.json');
    writeFileSync(pidPath, JSON.stringify([55601, 55602]));
    // 55601 was recycled by an unrelated process; 55602 is gone entirely.
    mockProcessImages({ 55601: process.platform === 'win32' ? 'notepad.exe' : 'bash' });
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    await reapOrphanManagedLlamaServers();
    expect(spawnSyncMock).not.toHaveBeenCalledWith('taskkill', expect.anything(), expect.anything());
    expect(killSpy).not.toHaveBeenCalled();
    expect(existsSync(pidPath)).toBe(false);
  });
});
