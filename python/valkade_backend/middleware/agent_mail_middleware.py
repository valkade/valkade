"""Deliver messages and reports to a running agent of the assistant, and keep a lead's turn open for its team.

Bound on the turns of the assistant's agents only (:mod:`valkade_backend.lang_agent.assistant_agents`).
What waits goes in before each model call, saved to the thread like a sub-agent's reports are for an
ordinary parent. When the model is done while something waits, the turn goes on with it; a lead whose
members still work waits for them first, without holding a concurrency slot.
"""

from __future__ import annotations

import itertools
from typing import Any

from langchain.agents.middleware import AgentMiddleware, hook_config
from langchain_core.messages import AIMessage
from langgraph.runtime import Runtime
from langgraph.typing import ContextT
from typing_extensions import override

from valkade_backend.domain import SessionState
from valkade_backend.lang_agent.assistant_agents import (
    UNSENT_REPORT_TEXT,
    live_members,
    mail_message,
    wait_for_news,
)
from valkade_backend.middleware.subagent_results_middleware import emit_wait_pill
from valkade_backend.session import state as session_state
from valkade_backend.session.state import current_session_id

#: Label of a waiting lead's pill (the tool that does the same).
WAIT_PILL_LABEL = 'wait_for_agents'

_wait_ids = itertools.count(1)


def _agent_session() -> SessionState | None:
    sess = session_state.sessions.get((current_session_id.get() or '').strip())
    return sess if sess is not None and sess.assistant_agent is not None else None


async def _wait_for_team(session: SessionState) -> None:
    agent = session.assistant_agent
    names = [member.name for member in live_members(agent)]
    if not names or agent.mail or agent.slot is None:
        return
    status_id = f'agent-wait-{next(_wait_ids)}'
    detail = ', '.join(names)
    emit_wait_pill(session, status_id, detail, 'running', label=WAIT_PILL_LABEL)
    # Covers the wait for a slot afterwards too: the stall watchdog must not take either for a hang.
    agent.waiting += 1
    try:
        async with agent.slot.handed_back():
            while live_members(agent) and not agent.mail and not session.abort_event.is_set():
                await wait_for_news(agent)
    finally:
        agent.waiting -= 1
        # Also when the lead is stopped (cancelled) mid-wait: the pill must not spin forever.
        emit_wait_pill(session, status_id, detail, 'complete', label=WAIT_PILL_LABEL)


class AgentMailMiddleware(AgentMiddleware):
    """Inject waiting mail before model calls; go on with it instead of ending the turn.

    Listed first among the agent's middleware, like
    :class:`~valkade_backend.middleware.subagent_results_middleware.SubagentResultsMiddleware`.
    """

    @override
    async def abefore_model(self, state: Any, runtime: Runtime[ContextT]) -> dict[str, Any] | None:
        del state, runtime  # API contract; unused
        session = _agent_session()
        message = mail_message(session) if session is not None else None
        return {'messages': [message]} if message is not None else None

    @hook_config(can_jump_to=['model'])
    @override
    async def aafter_model(self, state: Any, runtime: Runtime[ContextT]) -> dict[str, Any] | None:
        del runtime  # API contract; unused
        msgs = state.get('messages') or []
        last = msgs[-1] if msgs else None
        if not isinstance(last, AIMessage) or last.tool_calls or (getattr(last, 'invalid_tool_calls', None) or ()):
            return None
        session = _agent_session()
        if session is None or session.abort_event.is_set():
            return None
        await _wait_for_team(session)
        if session.abort_event.is_set():
            return None
        message = mail_message(session, closing=UNSENT_REPORT_TEXT)
        return {'messages': [message], 'jump_to': 'model'} if message is not None else None


__all__ = ['AgentMailMiddleware', 'WAIT_PILL_LABEL']
