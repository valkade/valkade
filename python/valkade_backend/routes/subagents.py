"""``GET /subagents/events``: the long-lived SSE stream of sub-agent activity (all conversations).

Electron keeps one connection open. The first line is ``data: {"type":"subscribed"}``, then one
``data: {json}`` line per bus event (see :mod:`valkade_backend.lang_agent.subagents`), with a
``: keepalive`` comment every :data:`KEEPALIVE_SEC` seconds. Events published while no client is
connected are buffered and sent first on the next connection.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator

from typing import Literal

from fastapi import APIRouter
from fastapi.responses import StreamingResponse
from pydantic import AliasChoices, BaseModel, Field
from starlette.types import Receive, Scope, Send

from valkade_backend.lang_agent.assistant_agents import return_undelivered
from valkade_backend.lang_agent.subagent_bus import SUBAGENT_BUS
from valkade_backend.lang_agent.subagents import complete_claude_cli_subagent

router = APIRouter(tags=['subagents'])


class ClaudeCliSubagentCompleteRequest(BaseModel):
    """Completion report posted by Electron when a ``claude-cli`` sub-agent process finishes."""

    conversation_id: str = Field(validation_alias=AliasChoices('conversation_id', 'conversationId'))
    outcome: Literal['completed', 'aborted', 'error'] = 'completed'
    final_text: str = Field(default='', validation_alias=AliasChoices('final_text', 'finalText'))
    partial_text: str = Field(default='', validation_alias=AliasChoices('partial_text', 'partialText'))
    error_detail: str = Field(default='', validation_alias=AliasChoices('error_detail', 'errorDetail'))
    touched_paths: list[str] = Field(
        default_factory=list,
        validation_alias=AliasChoices('touched_paths', 'touchedPaths'),
    )


class ClaudeCliUndeliveredRequest(BaseModel):
    """Electron could not write a ``subagent_claude_cli_message`` to the agent's process."""

    conversation_id: str = Field(validation_alias=AliasChoices('conversation_id', 'conversationId'))
    message_id: str = Field(validation_alias=AliasChoices('message_id', 'messageId'))


#: Seconds between keepalive comments while no event arrives.
KEEPALIVE_SEC = 15.0


class _BusSubscription:
    """One client's bus queue as an SSE line iterator; :meth:`close` unsubscribes (idempotent)."""

    def __init__(self) -> None:
        self._queue: asyncio.Queue | None = None
        self._closed = False

    def __aiter__(self) -> AsyncIterator[str]:
        return self._lines()

    async def _lines(self) -> AsyncIterator[str]:
        # Subscribe on the first read, not in the route: a response that never starts must not hold a
        # queue that swallows events meant for the next connection.
        if self._closed:
            return
        self._queue = SUBAGENT_BUS.subscribe()
        try:
            yield f'data: {json.dumps({"type": "subscribed"})}\n\n'
            while True:
                try:
                    event = await asyncio.wait_for(self._queue.get(), timeout=KEEPALIVE_SEC)
                except asyncio.TimeoutError:
                    yield ': keepalive\n\n'
                    continue
                yield f'data: {json.dumps(event)}\n\n'
        finally:
            self.close()

    def close(self) -> None:
        self._closed = True
        if self._queue is not None:
            SUBAGENT_BUS.unsubscribe(self._queue)


class _BusStreamingResponse(StreamingResponse):
    """Unsubscribes when the response ends however it ends (Starlette never closes the iterator)."""

    def __init__(self, subscription: _BusSubscription) -> None:
        super().__init__(subscription, media_type='text/event-stream')
        self._subscription = subscription

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            self._subscription.close()


@router.get('/subagents/events')
async def subagent_events() -> StreamingResponse:
    """SSE stream of every sub-agent event (started, wrapped payloads, finished, results ready)."""
    return _BusStreamingResponse(_BusSubscription())


@router.post('/subagents/claude-cli/complete')
async def claude_cli_subagent_complete(request: ClaudeCliSubagentCompleteRequest) -> dict[str, bool]:
    """Deliver an Electron-hosted ``claude-cli`` sub-agent's result back to its waiting Python task."""
    ok = complete_claude_cli_subagent(
        request.conversation_id,
        outcome=request.outcome,
        final_text=request.final_text,
        partial_text=request.partial_text,
        error_detail=request.error_detail,
        touched_paths=request.touched_paths,
    )
    return {'ok': ok}


@router.post('/subagents/claude-cli/undelivered')
async def claude_cli_subagent_undelivered(request: ClaudeCliUndeliveredRequest) -> dict[str, bool]:
    """Keep a message its agent's process did not take: it goes on with it, or gets it when it runs again."""
    return {'ok': return_undelivered(request.conversation_id, request.message_id)}


__all__ = ['ClaudeCliSubagentCompleteRequest', 'ClaudeCliUndeliveredRequest', 'KEEPALIVE_SEC', 'router']
