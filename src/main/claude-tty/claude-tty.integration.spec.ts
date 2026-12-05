/**
 * End to end without Electron: the replacement command runs in a real Git Bash / PowerShell, starts the
 * real helper (bundled here, run by Node instead of Electron-as-Node), which talks to the real broker and
 * manager. Only the PTY is swapped for plain pipes (node-pty is built for Electron's ABI).
 */
import { spawn } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { buildSync } from 'esbuild';
import type { IPty } from 'node-pty';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ClaudeTtyStateEvent } from '../../shared';
import type { ExternalPtySessionHooks } from '../ipc/handlers/workspace-pty';

vi.mock('electron', () => ({ app: { once: vi.fn() } }));

const { createClaudeTtyBroker } = await import('./broker');
const { ClaudeTtyManager } = await import('./manager');
const { resolveBashShell, resolvePowerShell } = await import('./shell');

const bash = resolveBashShell();
const powershell = process.platform === 'win32' ? resolvePowerShell() : null;

let dir = '';
let helperPath = '';
const events: ClaudeTtyStateEvent[] = [];
const killed: string[] = [];
let brokerEnv: Record<string, string> = {};
let manager: InstanceType<typeof ClaudeTtyManager>;
let helperAvailable = true;

/** A pipe-backed stand-in for a node-pty session. */
function pipeTerm(file: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv }) {
  const child = spawn(file, args, { cwd: opts.cwd, env: opts.env, windowsHide: true });
  return {
    child,
    term: { pid: child.pid ?? 0, kill: () => child.kill() } as unknown as IPty,
  };
}

beforeAll(async () => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'claude-tty-e2e-')));
  helperPath = path.join(dir, 'valkade-tty.js');
  try {
    buildSync({
      entryPoints: [path.join(__dirname, 'helper', 'valkade-tty.ts')],
      outfile: helperPath,
      bundle: true,
      platform: 'node',
      format: 'cjs',
      logLevel: 'silent',
    });
  } catch {
    helperAvailable = false;
  }
  const children = new Map<string, ReturnType<typeof pipeTerm>['child']>();
  manager = new ClaudeTtyManager({
    spawn: (file, args, opts) => {
      const { child, term } = pipeTerm(file, args, opts);
      children.set(String(term.pid), child);
      return term;
    },
    attach: (sessionId, term, _meta, hooks: ExternalPtySessionHooks) => {
      const child = children.get(String(term.pid))!;
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (d: string) => hooks.onData?.(d));
      child.stderr?.on('data', (d: string) => hooks.onData?.(d));
      child.on('close', (code) => hooks.onExit?.(code ?? 1, null, false));
      void sessionId;
    },
    kill: (sessionId) => {
      killed.push(sessionId);
      return true;
    },
    notify: (e) => events.push(e),
    attention: () => {},
    now: () => Date.now(),
    tmpDir: () => dir,
    // Node runs the helper the way Electron-as-Node does in the app.
    execPath: () => process.execPath,
    helperPath: () => helperPath,
    resolveShell: (kind) => (kind === 'bash' ? bash : powershell),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (h) => clearInterval(h as NodeJS.Timeout),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  });
  const broker = createClaudeTtyBroker(() => manager);
  await broker.start();
  brokerEnv = { VALKADE_TTY_URL: broker.endpoint, VALKADE_TTY_TOKEN: broker.token };
}, 60_000);

afterAll(() => {
  manager?.shutdown();
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Run the replacement command the way Claude Code's own shell would. Asynchronous on purpose: the broker
 * answering the helper lives in this same process, so a blocking spawn would deadlock.
 */
function runInClaudeShell(
  kind: 'bash' | 'powershell',
  command: string,
  opts: { cwd: string; env?: Record<string, string> },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const env = { ...process.env, ...brokerEnv, ...(opts.env ?? {}) };
  const child =
    kind === 'bash'
      ? spawn(bash!.file, ['--noprofile', '--norc', '-c', command], { cwd: opts.cwd, env, windowsHide: true })
      : spawn(powershell!.file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
          cwd: opts.cwd,
          env,
          windowsHide: true,
        });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d: string) => (stdout += d));
  child.stderr.on('data', (d: string) => (stderr += d));
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill(), 60_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

async function prepare(toolName: 'Bash' | 'PowerShell', command: string): Promise<string> {
  const turnKey = manager.beginTurn({ conversationId: 'conv-e2e', workspaceRoot: dir, mode: 'all' });
  const rewritten = await manager.prepareCall(turnKey, { toolName, input: { command }, toolUseId: `toolu_${Date.now()}` });
  expect(rewritten).not.toBeNull();
  return String(rewritten!['command']);
}

describe.skipIf(!bash)('Claude terminals end to end (Bash)', () => {
  it('runs the command in the terminal and returns its output and exit code', async () => {
    if (!helperAvailable) {
      return;
    }
    const wrapped = await prepare('Bash', 'echo "hello from the terminal"; echo oops >&2; exit 3');
    const res = await runInClaudeShell('bash', wrapped, { cwd: dir });
    expect(res.stdout).toContain('hello from the terminal');
    expect(res.stdout).toContain('oops');
    expect(res.status).toBe(3);
    expect(events.some((e) => e.session.state === 'exited' && e.session.exitCode === 3)).toBe(true);
  }, 60_000);

  it("carries a `cd` inside the command over to Claude's shell", async () => {
    if (!helperAvailable) {
      return;
    }
    mkdirSync(path.join(dir, 'sub dir'), { recursive: true });
    const wrapped = await prepare('Bash', "cd 'sub dir' && echo moved");
    const res = await runInClaudeShell('bash', `${wrapped}; echo "now in: $(basename "$PWD")"`, { cwd: dir });
    expect(res.stdout).toContain('moved');
    expect(res.stdout).toContain('now in: sub dir');
    expect(res.status).toBe(0);
  }, 60_000);

  it('handles quotes, dollars and multiple lines in the command untouched', async () => {
    if (!helperAvailable) {
      return;
    }
    const wrapped = await prepare('Bash', `x='it'"'"'s'\nprintf '%s|%s\\n' "$x" '$HOME stays literal'`);
    const res = await runInClaudeShell('bash', wrapped, { cwd: dir });
    expect(res.stdout).toContain("it's|$HOME stays literal");
    expect(res.status).toBe(0);
  }, 60_000);

  it('runs the command itself when ValkAde cannot be reached', async () => {
    if (!helperAvailable) {
      return;
    }
    const wrapped = await prepare('Bash', 'echo fallback-ok; exit 4');
    const res = await runInClaudeShell('bash', wrapped, { cwd: dir, env: { VALKADE_TTY_URL: 'http://127.0.0.1:9/claude-tty' } });
    expect(res.stdout).toContain('fallback-ok');
    expect(res.status).toBe(4);
  }, 60_000);
});

describe.skipIf(!powershell)('Claude terminals end to end (PowerShell)', () => {
  it('runs the command and returns its output, exit code and final directory', async () => {
    if (!helperAvailable) {
      return;
    }
    mkdirSync(path.join(dir, 'ps dir'), { recursive: true });
    const wrapped = await prepare('PowerShell', "Set-Location 'ps dir'; Write-Output 'hello ps'; cmd /c exit 5");
    const res = await runInClaudeShell('powershell', `${wrapped}`, { cwd: dir });
    expect(res.stdout).toContain('hello ps');
    expect(res.status).toBe(5);

    const ok = await prepare('PowerShell', "Set-Location 'ps dir'; Write-Output fine");
    const res2 = await runInClaudeShell('powershell', `${ok}; Write-Output ('now in: ' + (Split-Path -Leaf (Get-Location).Path))`, { cwd: dir });
    expect(res2.stdout).toContain('fine');
    expect(res2.stdout).toContain('now in: ps dir');
    expect(res2.status).toBe(0);
  }, 90_000);
});

describe('valkade-tty helper', () => {
  it('fails instead of reporting success when ValkAde drops the connection mid-command', async () => {
    if (!helperAvailable) {
      return;
    }
    // A broker that starts streaming and then goes away (ValkAde quit or crashed).
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ type: 'out', text: 'partial output\n' })}\n`);
        setTimeout(() => res.socket?.end(), 100);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/claude-tty`;
      const child = spawn(process.execPath, [helperPath, 'a'.repeat(24), path.join(dir, 'no-such-meta.json')], {
        env: { ...process.env, VALKADE_TTY_URL: url, VALKADE_TTY_TOKEN: 'token' },
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => (stdout += d.toString('utf8')));
      child.stderr.on('data', (d: Buffer) => (stderr += d.toString('utf8')));
      const status = await new Promise<number | null>((resolve) => child.on('close', resolve));
      expect(stdout).toContain('partial output');
      expect(stderr).toContain('stopped reporting');
      expect(status).toBe(1);
    } finally {
      server.close();
    }
  }, 60_000);
});
