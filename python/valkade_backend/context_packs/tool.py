"""LangChain tool for explicit context-pack activation."""

from __future__ import annotations

from typing import Annotated

from langchain_core.tools import tool

from valkade_backend.context_packs.activation import activate_pack
from valkade_backend.tools.tool_conventions import describe

ACTIVATE_CONTEXT_NAME = 'activate_context'


@tool(
    ACTIVATE_CONTEXT_NAME,
    description=describe(
        'Load a deferred context pack (playbook) and unlock its deferred tools for this session.',
        shape='`pack_id` from the Context packs list in the system prompt; unknown ids list available packs',
    ),
)
def activate_context(pack_id: Annotated[str, 'context pack id']) -> str:
    from valkade_backend.session.state import current_session_id, get_session

    sid = (current_session_id.get() or '').strip()
    if not sid:
        return 'Tool note: no active session; cannot activate a context pack.'
    return activate_pack(get_session(sid), pack_id)


ACTIVATE_CONTEXT_TOOLS = [activate_context]
