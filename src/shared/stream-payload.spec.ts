import { describe, expect, it } from 'vitest';
import { parseAgentStreamPayload } from './stream-payload';

const parse = (event: Record<string, unknown>) => parseAgentStreamPayload(JSON.stringify(event));

describe('the events of the assistant’s agents', () => {
  it('says what kind of agent started, for whom and where', () => {
    const started = { type: 'subagent_started', conversation_id: 'c1', name: 'Scout', task: ' Look.\n\nThe user: "look"\n' };
    expect(parse({ ...started, agent_kind: 'member', lead_id: 'l1', workspace_id: '' })).toEqual({
      type: 'subagent_started',
      conversationId: 'c1',
      name: 'Scout',
      task: started.task,
      agentKind: 'member',
      leadId: 'l1',
      workspaceId: '',
    });
    expect(parse(started)).toEqual({ type: 'subagent_started', conversationId: 'c1', name: 'Scout', task: started.task });
    expect(parse({ ...started, agent_kind: 'boss' })).not.toHaveProperty('agentKind');
    expect(parse({ type: 'subagent_continued', conversation_id: 'c1' })).toEqual({ type: 'subagent_continued', conversationId: 'c1' });
  });

  it('keeps the words of a message as they were sent', () => {
    const message = { type: 'agent_message', parent_conversation_id: 'p', message_id: 'm', from: 'c1', to: 'assistant' };
    const text = '  # Report\n\n- done \n';
    expect(parse({ ...message, kind: 'report', text })).toEqual({
      type: 'agent_message',
      parentConversationId: 'p',
      messageId: 'm',
      from: 'c1',
      to: 'assistant',
      kind: 'report',
      text,
    });
    // One that cannot be filed is not shown as anything.
    expect(parse({ ...message, to: '', kind: 'report', text }).type).toBe('chunk');
    expect(parse({ type: 'subagent_event', conversation_id: 'c1', payload: { ...message, kind: 'report', text } })).toMatchObject({
      payload: null,
    });
  });

  it('reads what Claude Code is to run and to be told', () => {
    const run = { type: 'subagent_claude_cli_run', conversation_id: 'c1', parent_conversation_id: 'p', name: 'Scout', task: 'x' };
    expect(parse({ ...run, agent_kind: 'lead', agent_prompt: 'You lead.', resume: true })).toMatchObject({
      agentKind: 'lead',
      agentPrompt: 'You lead.',
      resume: true,
    });
    const ordinary = parse(run);
    for (const field of ['agentKind', 'agentPrompt', 'resume']) {
      expect(ordinary).not.toHaveProperty(field);
    }
    expect(parse({ type: 'subagent_claude_cli_message', conversation_id: 'c1', message_id: 'm', text: ' hi\n' })).toEqual({
      type: 'subagent_claude_cli_message',
      conversationId: 'c1',
      messageId: 'm',
      text: ' hi\n',
    });
  });
});
