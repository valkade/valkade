"""Auto-activate context packs on first matching tool use and prepend playbook text."""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import Any

from langchain.agents.middleware import AgentMiddleware, ModelRequest, ModelResponse
from langchain_core.messages import ToolMessage
from langgraph.prebuilt.tool_node import ToolCallRequest
from langgraph.types import Command

from valkade_backend.context_packs.activation import (
    maybe_activate_for_tool,
    relative_path_from_tool_args,
)
from valkade_backend.context_packs.registry import filter_deferred_tools
from valkade_backend.session.state import current_session_id, get_session


def _prepend_to_tool_message(tm: ToolMessage, prefix_merged_content: Any) -> ToolMessage:
    if prefix_merged_content is tm.content:
        return tm
    return ToolMessage(
        content=prefix_merged_content,
        tool_call_id=str(getattr(tm, 'tool_call_id', '') or ''),
        name=str(getattr(tm, 'name', '') or ''),
        status=tm.status,
    )


def _augment_command(result: Command, tool_name: str, *, relative_path: str | None) -> Command:
    sid = (current_session_id.get() or '').strip()
    if not sid:
        return result
    session = get_session(sid)
    upd = getattr(result, 'update', None)
    if not isinstance(upd, dict):
        return result
    msgs = upd.get('messages')
    if not isinstance(msgs, list):
        return result
    out_msgs: list[Any] = []
    changed = False
    for m in msgs:
        if isinstance(m, ToolMessage) and not changed:
            new_content = maybe_activate_for_tool(
                session, tool_name, m.content, relative_path=relative_path
            )
            new_tm = _prepend_to_tool_message(m, new_content)
            if new_tm is not m:
                changed = True
            out_msgs.append(new_tm)
        else:
            out_msgs.append(m)
    if not changed:
        return result
    return Command(update={**upd, 'messages': out_msgs})


def _filter_request_tools(request: ModelRequest) -> ModelRequest:
    """Hide deferred pack tools from model calls until a pack unlocking them is active."""
    tools = getattr(request, 'tools', None)
    if not tools:
        return request
    sid = (current_session_id.get() or '').strip()
    activated = get_session(sid).activated_context_packs if sid else frozenset()
    visible = filter_deferred_tools(tools, activated)
    if len(visible) == len(tools):
        return request
    return request.override(tools=visible)


class ContextPackActivationMiddleware(AgentMiddleware):
    """Hide deferred pack tools until activated, and auto-inject pack playbooks on matching calls."""

    def wrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], ModelResponse],
    ) -> ModelResponse:
        return handler(_filter_request_tools(request))

    async def awrap_model_call(
        self,
        request: ModelRequest,
        handler: Callable[[ModelRequest], Awaitable[ModelResponse]],
    ) -> ModelResponse:
        return await handler(_filter_request_tools(request))

    async def awrap_tool_call(
        self,
        request: ToolCallRequest,
        handler: Callable[[ToolCallRequest], Awaitable[ToolMessage | Command]],
    ) -> ToolMessage | Command:
        name = str(request.tool_call.get('name') or '')
        rel = relative_path_from_tool_args(request.tool_call.get('args'))
        result = await handler(request)
        sid = (current_session_id.get() or '').strip()
        if not sid:
            return result
        session = get_session(sid)
        if isinstance(result, Command):
            return _augment_command(result, name, relative_path=rel)
        if isinstance(result, ToolMessage):
            new_content = maybe_activate_for_tool(
                session, name, result.content, relative_path=rel
            )
            return _prepend_to_tool_message(result, new_content)
        return result
