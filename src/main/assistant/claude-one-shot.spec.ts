import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmProviderConfig } from '../../shared';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(),
  kill: vi.fn(),
  models: [] as { id: string }[],
  exe: 'claude' as string | null,
}));

vi.mock('child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../utils/kill-process-tree', () => ({ killProcessTree: mocks.kill }));
vi.mock('../claude-cli-status', () => ({
  buildClaudeCliEnv: () => ({ CLEAN: '1' }),
  getCachedClaudeCliModels: () => mocks.models,
  resolveClaudeCliExecutable: async () => mocks.exe,
}));

import { askClaudeOnce } from './claude-one-shot';

const provider = { provider: 'claude-cli', models: [{ model: 'claude-opus' }] } as unknown as LlmProviderConfig;
const question = { system: 'Answer with JSON', user: 'What to keep?' };

class FakeChild extends EventEmitter {
  stdin = new PassThrough();
  stdout = new PassThrough();
}

let child: FakeChild;

beforeEach(() => {
  child = new FakeChild();
  mocks.exe = 'claude';
  mocks.models = [{ id: 'claude-opus' }, { id: 'claude-haiku-x' }];
  mocks.kill.mockReset();
  mocks.spawn.mockReset().mockImplementation(() => child);
});

/** Resolves once Claude Code runs; the answer is in an object, or awaiting this would await it too. */
async function started(signal = new AbortController().signal): Promise<{ answer: Promise<string> }> {
  const before = mocks.spawn.mock.calls.length;
  const answer = askClaudeOnce(question, provider, signal);
  await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(before + 1));
  return { answer };
}

describe('askClaudeOnce', () => {
  it('asks a small model over stdin, with no tools, no servers and no session', async () => {
    const { answer } = await started();
    const [exe, args, options] = mocks.spawn.mock.calls[0]! as [string, string[], { env: unknown }];
    expect(exe).toBe('claude');
    expect(args).toEqual(expect.arrayContaining(['-p', '--no-session-persistence', '--strict-mcp-config']));
    expect(args[args.indexOf('--tools') + 1]).toBe('');
    expect(args[args.indexOf('--model') + 1]).toBe('claude-haiku-x');
    expect(args[args.indexOf('--system-prompt') + 1]).toBe(question.system);
    expect(args.join(' ')).not.toContain(question.user);
    expect(options.env).toEqual({ CLEAN: '1' });
    expect(child.stdin.read()?.toString()).toBe(question.user);
    child.stdout.write('{"changes"');
    child.stdout.write(': []}');
    await new Promise((resolve) => setImmediate(resolve));
    child.emit('close', 0);
    expect(await answer).toBe('{"changes": []}');
  });

  it('fails when Claude Code is missing, fails, or is no longer wanted', async () => {
    const failed = (await started()).answer;
    child.emit('close', 1);
    await expect(failed).rejects.toThrow('code 1');

    const abort = new AbortController();
    const cancelled = (await started(abort.signal)).answer;
    abort.abort();
    await expect(cancelled).rejects.toThrow('Cancelled');
    expect(mocks.kill).toHaveBeenCalledWith(child);

    mocks.exe = null;
    await expect(askClaudeOnce(question, provider, new AbortController().signal)).rejects.toThrow('not installed');
  });
});
