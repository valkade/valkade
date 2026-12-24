"""HTTP routes of the durable assistant's memory (Electron's ``assistant-memory.ts``)."""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Awaitable
from typing import Any

from fastapi import APIRouter, HTTPException, Request
from langchain_core.messages import HumanMessage, SystemMessage
from pydantic import BaseModel, Field

from valkade_backend.memory.extraction import BadAnswer
from valkade_backend.memory.service import Exchange, Prompt, Refused, Turn, memory_service
from valkade_backend.memory.store import Memory, UnknownMemory

logger = logging.getLogger('valkade.http.memory')

router = APIRouter(prefix='/memory', tags=['memory'])

#: Longest the model may take over one pass.
_PASS_TIMEOUT_SEC = 180.0
_DISCONNECT_POLL_SEC = 0.25


class ProjectRef(BaseModel):
    id: str = ''
    name: str = ''


class TurnRequest(BaseModel):
    enabled: bool = True
    turn_id: str = ''
    #: What the user said; empty for a turn they did not start.
    text: str = ''
    project: ProjectRef = Field(default_factory=ProjectRef)
    known: dict[str, str] = Field(default_factory=dict)


class TextRequest(BaseModel):
    text: str


class ExchangeBody(BaseModel):
    turn_id: str
    user: str
    assistant: str = ''
    at: str = ''
    project: ProjectRef = Field(default_factory=ProjectRef)


class ProcessRequest(BaseModel):
    exchanges: list[ExchangeBody] = Field(max_length=50)

    def parsed(self) -> list[Exchange]:
        return [
            Exchange(
                turn_id=e.turn_id,
                user=e.user,
                assistant=e.assistant,
                project_id=e.project.id,
                project_name=e.project.name,
                at=e.at,
            )
            for e in self.exchanges
        ]


class ApplyRequest(ProcessRequest):
    memory_ids: list[str]
    answer: str


def _shown(memory: Memory) -> dict[str, str]:
    return {
        'id': memory.id,
        'text': memory.text,
        'project_id': memory.project_id,
        'project_name': memory.project_name,
        'turn_id': memory.turn_id,
        'at': memory.updated_at,
    }


@router.post('/warm')
async def warm() -> dict[str, bool]:
    await memory_service.warm()
    return {'ok': True}


@router.post('/turn')
async def begin_turn(body: TurnRequest) -> dict[str, Any]:
    """Called before each of the assistant's turns: what the model should know, and what the tools go by."""
    note, known = await memory_service.begin_turn(
        Turn(body.turn_id, body.project.id, body.project.name),
        body.text,
        enabled=body.enabled,
        known=body.known,
    )
    return {'note': note, 'known': known}


@router.get('')
async def list_memories() -> dict[str, Any]:
    return {'memories': [_shown(m) for m in await memory_service.everything()]}


@router.post('/{memory_id}/edit')
async def edit_memory(memory_id: str, body: TextRequest) -> dict[str, Any]:
    try:
        return _shown(await memory_service.edit(memory_id, body.text))
    except UnknownMemory as exc:
        raise HTTPException(status_code=404, detail='That memory is gone already.') from exc
    except Refused as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@router.delete('/{memory_id}')
async def delete_memory(memory_id: str) -> dict[str, bool]:
    try:
        await memory_service.delete(memory_id)
    except UnknownMemory:
        # What the user wanted.
        pass
    return {'ok': True}


@router.post('/events/drain')
async def drain_events() -> dict[str, Any]:
    """What was saved, replaced or forgotten since the last call, for the timeline."""
    return {'events': memory_service.drain_events()}


# --- The pass after a conversation ---


async def _ask_active_model(prompt: Prompt) -> str:
    from valkade_backend.llm.factory import build_llm
    from valkade_backend.llm.gemma_output import gemma_content_needs_parsing, split_gemma_channels
    from valkade_backend.llm.messages import stringify_content

    llm = build_llm(disable_thinking=True)
    answer = await llm.ainvoke([SystemMessage(content=prompt.system), HumanMessage(content=prompt.user)])
    text = stringify_content(getattr(answer, 'content', '') or '')
    if gemma_content_needs_parsing(text):
        text, _ = split_gemma_channels(text)
    # Some local models think aloud before they answer.
    return re.sub(r'<think>.*?</think>', '', text, flags=re.DOTALL | re.IGNORECASE)


async def _unless_gone(request: Request, work: Awaitable[str]) -> str | None:
    """The answer, or None once Electron hung up: a turn started, and a local model has one slot."""
    task = asyncio.ensure_future(work)
    deadline = asyncio.get_running_loop().time() + _PASS_TIMEOUT_SEC
    try:
        while True:
            done, _ = await asyncio.wait({task}, timeout=_DISCONNECT_POLL_SEC)
            if done:
                return task.result()
            if await request.is_disconnected():
                return None
            if asyncio.get_running_loop().time() > deadline:
                raise TimeoutError('the model took too long')
    finally:
        task.cancel()


@router.post('/process')
async def process(body: ProcessRequest, request: Request) -> dict[str, Any]:
    """Go through these exchanges with the active model and update the memory."""
    exchanges = body.parsed()
    prompt = await memory_service.prepare(exchanges)
    if prompt is None:
        return {'status': 'done'}
    try:
        answer = await _unless_gone(request, _ask_active_model(prompt))
    except HTTPException:
        raise
    except Exception as exc:
        logger.warning('Memory pass: the model call failed: %s', exc)
        raise HTTPException(status_code=502, detail='The model call failed.') from exc
    if answer is None:
        return {'status': 'cancelled'}
    return await _apply(exchanges, prompt.memory_ids, answer)


@router.post('/prompt')
async def prompt_for(body: ProcessRequest) -> dict[str, Any]:
    """The same question for a model only Electron can ask (Claude Code); its answer comes to ``/apply``."""
    prompt = await memory_service.prepare(body.parsed())
    if prompt is None:
        return {'status': 'done'}
    return {'status': 'ask', 'system': prompt.system, 'user': prompt.user, 'memory_ids': prompt.memory_ids}


@router.post('/apply')
async def apply(body: ApplyRequest) -> dict[str, Any]:
    return await _apply(body.parsed(), body.memory_ids, body.answer)


async def _apply(exchanges: list[Exchange], memory_ids: list[str], answer: str) -> dict[str, Any]:
    try:
        await memory_service.apply(exchanges, memory_ids, answer)
    except BadAnswer as exc:
        logger.warning('Memory pass: unusable answer from the model: %s', exc)
        return {'status': 'bad-answer'}
    return {'status': 'done'}
