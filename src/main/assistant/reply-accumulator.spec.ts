import { describe, expect, it } from 'vitest';

import type { LlmStatus } from '../../shared';
import { ReplyAccumulator } from './reply-accumulator';

function tool(id: string, state: LlmStatus['state'], detail = '', label = 'read_workspace_file'): LlmStatus {
  return { id, label, detail, state, source: 'tool' };
}

function chunk(reply: ReplyAccumulator, delta: string, tag?: string): void {
  reply.handle('message-chunk', [delta, tag]);
}

describe('ReplyAccumulator', () => {
  it('collects primary text only, and prefers the clean final text', () => {
    const reply = new ReplyAccumulator();
    chunk(reply, 'hmm', 'reasoning');
    expect(reply.replying).toBe(false);
    chunk(reply, 'Hel');
    chunk(reply, 'lo', 'agent');
    expect(reply.reply).toBe('Hello');
    expect(reply.replying).toBe(true);
    reply.handle('message-final-text', ['Hello.']);
    expect(reply.finish('completed')).toEqual({ text: 'Hello.', error: null });
  });

  it('drops prose that led to a tool call, whether a clear or the tool row says so', () => {
    const reply = new ReplyAccumulator();
    chunk(reply, 'Let me look.');
    reply.handle('message-clear-primary-stream', []);
    expect(reply.reply).toBe('');
    chunk(reply, 'And here.');
    reply.handle('message-status', [tool('t1', 'running', 'src/format.ts')]);
    expect(reply.reply).toBe('');
    expect(reply.replying).toBe(false);
    expect(reply.activity).toBe('Reading src/format.ts');
    chunk(reply, '\n');
    expect(reply.replying).toBe(false);
    reply.handle('message-status', [tool('t1', 'complete', '40 lines')]);
    expect(reply.activity).toBe('');
    chunk(reply, 'It is fine.');
    // A later update of a known tool leaves the reply alone.
    reply.handle('message-status', [tool('t1', 'complete', '40 lines')]);
    expect(reply.finish('completed').text).toBe('It is fine.');
  });

  it('discards a promoted reply with its final text: the real one follows', () => {
    const reply = new ReplyAccumulator();
    chunk(reply, 'Too early');
    reply.handle('message-final-text', ['Too early']);
    reply.handle('message-promote-primary-to-nudge', []);
    expect(reply.reply).toBe('');
    chunk(reply, 'Now it is done');
    expect(reply.finish('completed').text).toBe('Now it is done');
  });

  it('does not name whom a lead waits for: that goes out of date', () => {
    const reply = new ReplyAccumulator();
    reply.handle('message-status', [tool('t1', 'running', 'anna, ben', 'wait_for_agents')]);
    expect(reply.activity).toBe('Waiting for its team');
  });

  it('keeps what a stopped turn had, down to the prose before its last tool call', () => {
    const cut = new ReplyAccumulator();
    chunk(cut, 'Half a sen');
    expect(cut.finish('aborted')).toEqual({ text: 'Half a sen', error: null });

    const midTool = new ReplyAccumulator();
    chunk(midTool, 'I will run the tests.');
    midTool.handle('message-status', [tool('t1', 'running', 'npm test', 'run_command')]);
    expect(midTool.activity).toBe('Running npm test');
    expect(midTool.finish('aborted').text).toBe('I will run the tests.');
  });

  it('tells an error apart from the reply it cut off, even when the stream still completed', () => {
    const reply = new ReplyAccumulator();
    chunk(reply, 'So far so good.');
    reply.handle('message-status', [
      { id: 'fatal', label: 'LangChain request failed', detail: 'Timeout', state: 'error', source: 'agent' },
    ]);
    chunk(reply, 'Error: the backend failed.');
    expect(reply.reply).toBe('So far so good.');
    expect(reply.finish('completed')).toEqual({ text: 'So far so good.', error: 'LangChain request failed: Timeout' });

    const bare = new ReplyAccumulator();
    chunk(bare, 'Partial');
    chunk(bare, 'Error: spawn failed');
    expect(bare.finish('error')).toEqual({ text: 'Partial', error: 'spawn failed' });
  });
});
