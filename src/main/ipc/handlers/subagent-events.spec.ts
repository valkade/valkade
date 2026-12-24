import { describe, expect, it, vi } from 'vitest';

const claudeSubagentMocks = vi.hoisted(() => ({
  startClaudeCliSubagent: vi.fn(),
  abortClaudeCliSubagent: vi.fn(),
  abortAllClaudeCliSubagents: vi.fn(),
  deliverClaudeCliAgentMessage: vi.fn(),
}));

vi.mock('../../claude-cli-subagent', () => claudeSubagentMocks);
vi.mock('../../python/http-client', () => ({ pythonSseGet: vi.fn() }));
vi.mock('../../python/server', () => ({ isPythonHealthy: vi.fn(async () => false) }));
vi.mock('../../state', () => ({ mainState: {} }));
vi.mock('./chat-subagent-relay', () => ({ createSubagentRelay: vi.fn() }));

import type { SubagentRelay } from './chat-subagent-relay';
import { handleSubagentEventBlock } from './subagent-events';

describe('handleSubagentEventBlock', () => {
  it('hands each data line of an SSE block to the relay and skips keepalives', () => {
    const handle = vi.fn(() => true);
    const relay = { handle, finishAll: vi.fn(), runningIds: () => [] } as SubagentRelay;

    handleSubagentEventBlock(': keepalive', relay);
    handleSubagentEventBlock(
      'data: {"type":"subagent_finished","conversation_id":"child-abc12345","outcome":"completed"}',
      relay,
    );

    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({
      type: 'subagent_finished',
      conversationId: 'child-abc12345',
      outcome: 'completed',
    });
  });

  it('keeps handling the rest of a block when one event throws', () => {
    const handle = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('SQLITE_BUSY');
      })
      .mockReturnValue(true);
    const relay = { handle, finishAll: vi.fn(), runningIds: () => [] } as SubagentRelay;
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    handleSubagentEventBlock(
      [
        'data: {"type":"subagent_finished","conversation_id":"child-abc12345","outcome":"completed"}',
        'data: {"type":"subagent_finished","conversation_id":"child-def67890","outcome":"aborted"}',
      ].join('\n'),
      relay,
    );

    expect(handle).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('routes subagent_claude_cli_run and subagent_claude_cli_abort to the Electron Claude CLI subagent runner', () => {
    claudeSubagentMocks.startClaudeCliSubagent.mockClear();
    claudeSubagentMocks.abortClaudeCliSubagent.mockClear();
    const handle = vi.fn(() => true);
    const relay = { handle, finishAll: vi.fn(), runningIds: () => [] } as SubagentRelay;

    handleSubagentEventBlock(
      [
        'data: {"type":"subagent_claude_cli_run","conversation_id":"child-cli-1","parent_conversation_id":"parent-1","parent_turn_id":"turn-1","name":"Reviewer","task":"Check diff","model":"claude-sonnet-5-5","apply_mode":false,"auto_apply_mode":false,"role":{"name":"Reviewer","read_only":true,"tools":["read","search"],"instructions":"Be brief"}}',
        'data: {"type":"subagent_claude_cli_abort","conversation_id":"child-cli-1"}',
        'data: {"type":"subagent_claude_cli_message","conversation_id":"child-cli-1","message_id":"m1","text":" hi "}',
      ].join('\n'),
      relay,
    );

    expect(handle).not.toHaveBeenCalled();
    expect(claudeSubagentMocks.startClaudeCliSubagent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'subagent_claude_cli_run',
        conversationId: 'child-cli-1',
        parentConversationId: 'parent-1',
        name: 'Reviewer',
        model: 'claude-sonnet-5-5',
        applyMode: false,
        role: { name: 'Reviewer', readOnly: true, tools: ['read', 'search'], instructions: 'Be brief' },
      }),
      relay,
    );
    expect(claudeSubagentMocks.abortClaudeCliSubagent).toHaveBeenCalledWith('child-cli-1');
    expect(claudeSubagentMocks.deliverClaudeCliAgentMessage).toHaveBeenCalledWith({
      type: 'subagent_claude_cli_message',
      conversationId: 'child-cli-1',
      messageId: 'm1',
      text: ' hi ',
    });
  });
});
