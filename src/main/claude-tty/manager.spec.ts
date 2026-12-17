import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import type { IPty } from 'node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClaudeTtyRunMessage, ClaudeTtyStateEvent } from '../../shared';
import type { ExternalPtySessionHooks } from '../ipc/handlers/workspace-pty';
import {
  ClaudeTtyManager,
  HIDDEN_COLS,
  USER_CLOSED_NOTE,
  USER_INTERACTED_NOTE,
  USER_STOPPED_NOTE,
  terminalEnv,
  type ClaudeTtyDeps,
  type RunSink,
} from './manager';

interface FakeTimer {
  fn: () => void;
  ms: number;
  repeat: boolean;
  cleared: boolean;
}

function setup(overrides: Partial<ClaudeTtyDeps> = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'claude-tty-spec-'));
  let now = 1_000_000;
  const timers: FakeTimer[] = [];
  const events: ClaudeTtyStateEvent[] = [];
  const attached = new Map<string, ExternalPtySessionHooks>();
  const spawned: Array<{ file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; cols: number }> = [];
  const deps: ClaudeTtyDeps = {
    spawn: (file, args, opts) => {
      spawned.push({ file, args, cwd: opts.cwd, env: opts.env, cols: opts.cols });
      return { pid: 4242 } as unknown as IPty;
    },
    attach: (sessionId, _term, _meta, hooks) => {
      attached.set(sessionId, hooks);
    },
    kill: vi.fn(() => true),
    notify: (event) => events.push(event),
    attention: vi.fn(),
    now: () => now,
    tmpDir: () => dir,
    execPath: () => 'C:/Program Files/ValkAde/ValkAde.exe',
    helperPath: () => 'C:/Program Files/ValkAde/resources/app.asar.unpacked/dist/main/claude-tty/helper/valkade-tty.js',
    resolveShell: (kind) =>
      kind === 'bash' ? { file: '/bin/bash', args: ['--noprofile', '--norc'] } : { file: 'pwsh', args: ['-NoLogo'] },
    setInterval: (fn, ms) => {
      const t = { fn, ms, repeat: true, cleared: false };
      timers.push(t);
      return t;
    },
    clearInterval: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    setTimeout: (fn, ms) => {
      const t = { fn, ms, repeat: false, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimeout: (handle) => {
      (handle as FakeTimer).cleared = true;
    },
    ...overrides,
  };
  const manager = new ClaudeTtyManager(deps);
  const sinkMessages: ClaudeTtyRunMessage[] = [];
  let sinkEnded = false;
  const sink: RunSink = {
    send: (m) => sinkMessages.push(m),
    end: () => {
      sinkEnded = true;
    },
  };
  const advance = (ms: number): void => {
    now += ms;
    // Run due interval ticks once per call (polls are idempotent) and due timeouts once.
    for (const t of [...timers]) {
      if (t.cleared) {
        continue;
      }
      if (t.repeat) {
        t.fn();
      } else if (t.ms <= ms) {
        t.cleared = true;
        t.fn();
      }
    }
  };
  return {
    dir,
    deps,
    manager,
    events,
    attached,
    spawned,
    sink,
    sinkMessages,
    isSinkEnded: () => sinkEnded,
    advance,
  };
}

async function startCall(
  t: ReturnType<typeof setup>,
  command: string,
  opts: { toolName?: string; background?: boolean; mode?: 'all' | 'interactive' | 'off' } = {},
) {
  const turnKey = t.manager.beginTurn({ conversationId: 'conv-1', workspaceRoot: t.dir, mode: opts.mode ?? 'all' });
  const rewritten = await t.manager.prepareCall(turnKey, {
    toolName: opts.toolName ?? 'Bash',
    input: { command, description: 'Run it', ...(opts.background ? { run_in_background: true } : {}) },
    toolUseId: 'toolu_1',
  });
  return { turnKey, rewritten };
}

function callKeyOf(rewritten: Record<string, unknown> | null): string {
  const m = /'([0-9a-f]{24})'/.exec(String(rewritten?.['command'] ?? ''));
  if (!m) {
    throw new Error(`no call key in ${String(rewritten?.['command'])}`);
  }
  return m[1]!;
}

describe('ClaudeTtyManager', () => {
  let t: ReturnType<typeof setup>;

  beforeEach(() => {
    t = setup();
  });

  afterEach(async () => {
    // The manager removes helper files asynchronously. Windows can briefly lock their parent directory.
    await rm(t.dir, { recursive: true, force: true, maxRetries: 3 });
  });

  describe('prepareCall', () => {
    it('replaces an approved Bash command with the helper and writes its script', async () => {
      const { rewritten } = await startCall(t, 'npm test');
      expect(rewritten?.['description']).toBe('Run it');
      const command = String(rewritten?.['command']);
      expect(command).toContain('ELECTRON_RUN_AS_NODE=1');
      expect(command).toContain('valkade-tty.js');
      const key = callKeyOf(rewritten);
      const script = readFileSync(path.join(t.dir, `valkade-tty-${key}.sh`), 'utf8');
      expect(script).toContain('npm test');
      expect(script).toMatch(/^trap /);
      const meta = JSON.parse(readFileSync(path.join(t.dir, `valkade-tty-${key}.json`), 'utf8'));
      expect(meta.file).toBe('/bin/bash');
      expect(meta.args.at(-1)).toContain(`valkade-tty-${key}.sh`);
    });

    it('writes a PowerShell script for the PowerShell tool and pipes the helper so PowerShell waits for GUI binaries', async () => {
      const { rewritten } = await startCall(t, 'Get-ChildItem', { toolName: 'PowerShell' });
      const command = String(rewritten?.['command']);
      expect(command).toContain("$env:ELECTRON_RUN_AS_NODE = '1'");
      expect(command).toContain('| Write-Output; $__vtEc = $LASTEXITCODE');
      const key = /'([0-9a-f]{24})'/.exec(command)![1];
      expect(existsSync(path.join(t.dir, `valkade-tty-${key}.ps1`))).toBe(true);
    });

    it('leaves the command to Claude when the feature cannot or should not take it', async () => {
      const turnKey = t.manager.beginTurn({ conversationId: 'c', workspaceRoot: t.dir, mode: 'all' });
      expect(await t.manager.prepareCall(turnKey, { toolName: 'Read', input: { command: 'x' }, toolUseId: 'a' })).toBeNull();
      expect(await t.manager.prepareCall(turnKey, { toolName: 'Bash', input: { command: '  ' }, toolUseId: 'a' })).toBeNull();
      expect(await t.manager.prepareCall('unknown-turn', { toolName: 'Bash', input: { command: 'ls' }, toolUseId: 'a' })).toBeNull();
      expect((await startCall(t, 'ls', { mode: 'off' })).rewritten).toBeNull();
      const noHelper = setup({ helperPath: () => null });
      expect((await startCall(noHelper, 'ls')).rewritten).toBeNull();
      rmSync(noHelper.dir, { recursive: true, force: true });
      const noShell = setup({ resolveShell: () => null });
      expect((await startCall(noShell, 'ls')).rewritten).toBeNull();
      rmSync(noShell.dir, { recursive: true, force: true });
    });

    it('in "interactive" mode only takes commands that will probably prompt', async () => {
      expect((await startCall(t, 'npm test', { mode: 'interactive' })).rewritten).toBeNull();
      expect((await startCall(t, 'npm init', { mode: 'interactive' })).rewritten).not.toBeNull();
    });
  });

  describe('run', () => {
    it('runs the call in a visible terminal, streams plain text and exit code, and disposes it on exit', async () => {
      const key = callKeyOf((await startCall(t, 'npm test')).rewritten);
      const started = t.manager.run(key, { cwd: t.dir, env: { PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', VALKADE_TTY_TOKEN: 'x' } }, t.sink);
      expect(started?.sessionId).toMatch(/^cpty-/);
      const sessionId = started!.sessionId;

      expect(t.spawned[0]).toMatchObject({ file: '/bin/bash', cwd: t.dir, cols: HIDDEN_COLS });
      expect(t.spawned[0]!.env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
      expect(t.spawned[0]!.env['VALKADE_TTY_TOKEN']).toBeUndefined();
      expect(t.spawned[0]!.env['PAGER']).toBe('cat');

      expect(t.events[0]).toMatchObject({ session: { sessionId, state: 'running', visible: true, toolUseId: 'toolu_1' } });
      expect(t.events[0]!.reveal).toBeUndefined();

      const hooks = t.attached.get(sessionId)!;
      hooks.onData!('\x1b[32mPASS\x1b[0m src/a.spec.ts\r\n');
      // Replay keeps the raw output while the command is live (for a dock that mounts mid-run).
      expect(t.manager.replay(sessionId)).toContain('\x1b[32mPASS');
      hooks.onData!('Tests: 3 passed');
      hooks.onExit!(0, null, false);

      expect(t.sinkMessages).toEqual([
        { type: 'out', text: 'PASS src/a.spec.ts\n' },
        { type: 'out', text: 'Tests: 3 passed\n' },
        { type: 'result', exitCode: 0 },
      ]);
      expect(t.isSinkEnded()).toBe(true);
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'exited', exitCode: 0 } });
      // Completed runs are disposed immediately so they auto-close and never linger on reload.
      expect(t.manager.list()).toEqual([]);
      expect(t.manager.replay(sessionId)).toBe('');
      // The script and its metadata are gone; the cwd file stays for the replacement command.
      expect(existsSync(path.join(t.dir, `valkade-tty-${key}.sh`))).toBe(false);
      expect(existsSync(path.join(t.dir, `valkade-tty-${key}.json`))).toBe(false);
    });

    it('answers an unknown or already-claimed call with a fallback', async () => {
      t.manager.run('0'.repeat(24), { cwd: t.dir, env: {} }, t.sink);
      expect(t.sinkMessages).toEqual([{ type: 'fallback', reason: 'unknown call' }]);
      expect(t.isSinkEnded()).toBe(true);

      const key = callKeyOf((await startCall(t, 'ls')).rewritten);
      expect(t.manager.run(key, { cwd: t.dir, env: {} }, { send: () => {}, end: () => {} })).not.toBeNull();
      const again: ClaudeTtyRunMessage[] = [];
      expect(t.manager.run(key, { cwd: t.dir, env: {} }, { send: (m) => again.push(m), end: () => {} })).toBeNull();
      expect(again[0]?.type).toBe('fallback');
    });

    it('falls back when the terminal cannot start', async () => {
      const broken = setup({
        spawn: () => {
          throw new Error('no pty');
        },
      });
      const key = callKeyOf((await startCall(broken, 'ls')).rewritten);
      broken.manager.run(key, { cwd: broken.dir, env: {} }, broken.sink);
      expect(broken.sinkMessages).toEqual([{ type: 'fallback', reason: 'terminal failed to start' }]);
      rmSync(broken.dir, { recursive: true, force: true });
    });

    it('opens and reveals a command that will probably prompt right away', async () => {
      const key = callKeyOf((await startCall(t, 'npm init')).rewritten);
      t.manager.run(key, { cwd: t.dir, env: {} }, t.sink);
      expect(t.events[0]).toMatchObject({ session: { visible: true }, reveal: true });
      expect(t.deps.attention).toHaveBeenCalled();
    });

    it('pops the dock open when a command starts waiting for input', async () => {
      const key = callKeyOf((await startCall(t, 'node scripts/setup.js')).rewritten);
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      const hooks = t.attached.get(sessionId)!;
      hooks.onData!('Project name: ');
      t.advance(100);
      expect(t.events.some((e) => e.reveal)).toBe(false);
      t.advance(1_000);
      const reveal = t.events.find((e) => e.reveal);
      expect(reveal).toMatchObject({ session: { state: 'waiting', visible: true } });
      expect(t.deps.attention).toHaveBeenCalled();

      // The user answers: back to running, and Claude is told the user typed into it.
      hooks.onWrite!('demo\r');
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'running', interacted: true } });
      hooks.onData!('demo\r\nDone\r\n');
      hooks.onExit!(0, null, false);
      expect(t.sinkMessages.at(-1)).toEqual({ type: 'result', exitCode: 0, note: USER_INTERACTED_NOTE });
    });

    it('shows regular commands as visible tabs straight away without popping the dock', async () => {
      const key = callKeyOf((await startCall(t, 'npm run build')).rewritten);
      t.manager.run(key, { cwd: t.dir, env: {} }, t.sink);
      expect(t.events[0]).toMatchObject({ session: { visible: true, state: 'running' } });
      expect(t.events[0]!.reveal).toBeUndefined();
    });

    it('shows background commands as tabs straight away', async () => {
      const key = callKeyOf((await startCall(t, 'npm run dev', { background: true })).rewritten);
      t.manager.run(key, { cwd: t.dir, env: {} }, t.sink);
      expect(t.events[0]).toMatchObject({ session: { visible: true, background: true } });
      expect(t.events[0]!.reveal).toBeUndefined();
    });

    it('keeps the command running when Claude stops waiting for it', async () => {
      const key = callKeyOf((await startCall(t, 'npm run dev')).rewritten);
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      t.manager.helperClosed(sessionId);
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'detached', visible: true, detached: true } });
      expect(t.deps.kill).not.toHaveBeenCalled();
      // Output keeps going to the tab; nothing is sent to the closed helper.
      t.attached.get(sessionId)!.onData!('ready\r\n');
      expect(t.sinkMessages).toEqual([]);
    });

    it('keeps a command waiting at its prompt waiting (and popped once) when Claude stops waiting', async () => {
      const key = callKeyOf((await startCall(t, 'node setup.js')).rewritten);
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      t.attached.get(sessionId)!.onData!('Continue? [y/N] ');
      t.advance(1_000);
      expect(t.events.filter((e) => e.reveal)).toHaveLength(1);
      t.manager.helperClosed(sessionId);
      t.advance(1_000);
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'waiting', detached: true } });
      expect(t.events.filter((e) => e.reveal)).toHaveLength(1);
      // Answering returns it to "running without Claude".
      t.attached.get(sessionId)!.onWrite!('y\r');
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'detached', detached: true } });
    });

    it('tells Claude when the user closed the tab or pressed Stop', async () => {
      const closeKey = callKeyOf((await startCall(t, 'sleep 100')).rewritten);
      const closed = t.manager.run(closeKey, { cwd: t.dir, env: {} }, t.sink)!;
      t.attached.get(closed.sessionId)!.onExit!(null, null, true);
      expect(t.sinkMessages.at(-1)).toEqual({ type: 'result', exitCode: 130, note: USER_CLOSED_NOTE });
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'killed' } });

      const stopped: ClaudeTtyRunMessage[] = [];
      const stopKey = callKeyOf((await startCall(t, 'sleep 200')).rewritten);
      const run = t.manager.run(stopKey, { cwd: t.dir, env: {} }, { send: (m) => stopped.push(m), end: () => {} })!;
      expect(t.manager.kill(run.sessionId, true)).toBe(true);
      expect(t.deps.kill).toHaveBeenCalledWith(run.sessionId);
      t.attached.get(run.sessionId)!.onExit!(1, null, false);
      expect(stopped.at(-1)).toEqual({ type: 'result', exitCode: 130, note: USER_STOPPED_NOTE });
    });

    it('ends a background command when Claude stops its task', async () => {
      const key = callKeyOf((await startCall(t, 'npm run dev', { background: true })).rewritten);
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      t.manager.setBackgroundId('conv-1', 'toolu_1', 'bash_7');
      expect(t.manager.killBackground('conv-1', 'other')).toBe(false);
      expect(t.manager.killBackground('conv-1', 'bash_7')).toBe(true);
      expect(t.deps.kill).toHaveBeenCalledWith(sessionId);
    });

    it('still binds and kills a background command when its background id arrives before the helper connects', async () => {
      const { turnKey, rewritten } = await startCall(t, 'npm run dev', { background: true });
      const key = callKeyOf(rewritten);
      expect(t.manager.hasPendingCalls(turnKey)).toBe(true);
      // Claude reports the background id immediately while the helper is still starting.
      t.manager.setBackgroundId('conv-1', 'toolu_1', 'bash_early');
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      expect(t.manager.hasPendingCalls(turnKey)).toBe(false);
      expect(t.manager.killBackground('conv-1', 'bash_early')).toBe(true);
      expect(t.deps.kill).toHaveBeenCalledWith(sessionId);
    });

    it('cancels a pending background call if TaskStop arrives before the helper connects', async () => {
      const { turnKey, rewritten } = await startCall(t, 'npm run dev', { background: true });
      const key = callKeyOf(rewritten);
      t.manager.setBackgroundId('conv-1', 'toolu_1', 'bash_stop_early');
      expect(t.manager.killBackground('conv-1', 'bash_stop_early')).toBe(true);
      expect(t.manager.hasPendingCalls(turnKey)).toBe(false);
      // When the helper connects late, it must receive an interrupted result (never `fallback`,
      // which could race `removeCallFiles` and execute the stopped command with plain pipes).
      expect(t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)).toBeNull();
      expect(t.sinkMessages).toEqual([{ type: 'result', exitCode: 130 }]);
      expect(t.manager.list()).toEqual([]);
      expect(t.attached.size).toBe(0);
    });

    it('disposes finished sessions immediately on exit (both clean and failed)', async () => {
      const okKey = callKeyOf((await startCall(t, 'ls')).rewritten);
      const ok = t.manager.run(okKey, { cwd: t.dir, env: {} }, t.sink)!;
      expect(t.manager.list().map((s) => s.sessionId)).toEqual([ok.sessionId]);
      t.attached.get(ok.sessionId)!.onExit!(0, null, false);
      expect(t.manager.list()).toEqual([]);

      const failKey = callKeyOf((await startCall(t, 'false')).rewritten);
      const fail = t.manager.run(failKey, { cwd: t.dir, env: {} }, { send: () => {}, end: () => {} })!;
      t.attached.get(fail.sessionId)!.onExit!(1, null, false);
      expect(t.manager.list()).toEqual([]);
    });

    it('forgets a tab the user closed while it was running as soon as it has exited', async () => {
      const key = callKeyOf((await startCall(t, 'sleep 100')).rewritten);
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      // The dock asks to forget it before the kill has ended the process.
      t.manager.forget(sessionId);
      expect(t.manager.list().map((s) => s.sessionId)).toEqual([sessionId]);
      t.attached.get(sessionId)!.onExit!(null, null, true);
      expect(t.sinkMessages.at(-1)).toEqual({ type: 'result', exitCode: 130, note: USER_CLOSED_NOTE });
      expect(t.manager.list()).toEqual([]);
    });

    it("does not take the terminal's own replies to a program's queries for the user typing", async () => {
      const key = callKeyOf((await startCall(t, 'node scripts/setup.js')).rewritten);
      const { sessionId } = t.manager.run(key, { cwd: t.dir, env: {} }, t.sink)!;
      const hooks = t.attached.get(sessionId)!;
      hooks.onData!('\x1b[6nProject name: ');
      t.advance(1_000);
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'waiting' } });
      // Cursor position report, device attributes and focus-in, as xterm.js sends them.
      hooks.onWrite!('\x1b[1;15R');
      hooks.onWrite!('\x1b[?1;2c\x1b[I');
      expect(t.events.at(-1)).toMatchObject({ session: { state: 'waiting', interacted: false } });
      hooks.onExit!(0, null, false);
      expect(t.sinkMessages.at(-1)).toEqual({ type: 'result', exitCode: 0 });
    });

    it('does not leak a poll interval or duplicate exit events when attach exits synchronously', async () => {
      const setIntervalSpy = vi.fn((fn: () => void, ms: number) => ({ fn, ms, cleared: false }));
      const syncTest = setup({
        setInterval: setIntervalSpy,
        attach: (_sessionId, _term, _meta, hooks) => {
          hooks.onExit?.(0, null, false);
          // A duplicate exit callback must be ignored.
          hooks.onExit?.(0, null, false);
        },
      });
      try {
        const key = callKeyOf((await startCall(syncTest, 'true')).rewritten);
        syncTest.manager.run(key, { cwd: syncTest.dir, env: {} }, syncTest.sink);
        expect(setIntervalSpy).not.toHaveBeenCalled();
        expect(syncTest.manager.list()).toEqual([]);
        expect(syncTest.events.filter((e) => e.session.state === 'exited')).toHaveLength(1);
      } finally {
        syncTest.manager.shutdown();
        rmSync(syncTest.dir, { recursive: true, force: true });
      }
    });
  });

  it('endTurn drops calls Claude never ran (and their files)', async () => {
    const { turnKey, rewritten } = await startCall(t, 'ls');
    const key = callKeyOf(rewritten);
    t.manager.endTurn(turnKey);
    await new Promise((r) => setTimeout(r, 20));
    expect(existsSync(path.join(t.dir, `valkade-tty-${key}.sh`))).toBe(false);
    t.manager.run(key, { cwd: t.dir, env: {} }, t.sink);
    expect(t.sinkMessages[0]?.type).toBe('fallback');
  });
});

describe('terminalEnv', () => {
  it("keeps Claude's environment minus the helper's own variables, with pagers off", () => {
    const env = terminalEnv({ PATH: '/x', GH_TOKEN: 't', ELECTRON_RUN_AS_NODE: '1', VALKADE_TTY_URL: 'u', PAGER: 'less' });
    expect(env).toMatchObject({ PATH: '/x', GH_TOKEN: 't', PAGER: 'cat', GIT_PAGER: 'cat', TERM: 'xterm-256color' });
    expect(env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
    expect(env['VALKADE_TTY_URL']).toBeUndefined();
  });
});
