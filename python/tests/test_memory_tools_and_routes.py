"""The assistant memory's tools (Python agent and Claude Code bridge) and its HTTP routes."""

from __future__ import annotations

import json
from types import SimpleNamespace
from typing import Any

import pytest
from fastapi.testclient import TestClient
from memory_fakes import memory_service, word_embeddings  # noqa: F401

from valkade_backend.hitl.tool_registry import worker_tools_and_map
from valkade_backend.memory import ASSISTANT_SESSION_ID
from valkade_backend.memory.service import MemoryService, Turn
from valkade_backend.session.state import get_session
from valkade_backend.tools import memory_tools
from valkade_backend.tools.memory_tools import forget_memory_tool, save_memory_tool, search_memory_tool

MEMORY_TOOL_NAMES = {'search_memory', 'save_memory', 'forget_memory'}


async def turn(service: MemoryService, said: str, turn_id: str = 't1') -> None:
    await service.begin_turn(Turn(turn_id), said, enabled=True, known={})


@pytest.mark.asyncio
async def test_the_tools_keep_replace_and_forget(memory_service: MemoryService) -> None:
    service = memory_service
    await turn(service, 'Use weekday names please', 't1')
    assert 'copied exactly' in await save_memory_tool.ainvoke({'text': 'Is rich.', 'user_words': 'send me the money'})
    assert 'not kept in memory' in await save_memory_tool.ainvoke(
        {'text': 'The password is abc', 'user_words': 'weekday names'}
    )
    out = await save_memory_tool.ainvoke({'text': 'Prefers weekday names.', 'user_words': 'use weekday names'})
    short = out.split('[')[1].split(']')[0]
    assert 'Already' in await save_memory_tool.ainvoke({'text': 'Prefers weekday names.', 'user_words': 'weekday names'})

    await turn(service, 'Actually, dates are better', 't2')
    await save_memory_tool.ainvoke({'text': 'Prefers dates.', 'user_words': 'dates are better', 'replaces': short})
    found = await search_memory_tool.ainvoke({'query': 'prefers dates'})
    assert 'Prefers dates.' in found and 'weekday' not in found
    assert [m.text for m in await service.everything()] == ['Prefers dates.']

    assert 'Tool error' in await forget_memory_tool.ainvoke({'memory_id': short, 'user_words': 'delete it all'})
    assert 'Tool error' in await forget_memory_tool.ainvoke({'memory_id': 'deadbeef', 'user_words': 'dates'})
    assert await forget_memory_tool.ainvoke({'memory_id': f'[{short}]', 'user_words': 'dates'}) == 'Forgotten.'
    assert await service.everything() == []
    assert [(e['kind'], e['text'], e['turn_id']) for e in service.drain_events()] == [
        ('added', 'Prefers weekday names.', 't1'),
        ('replaced', 'Prefers dates.', 't2'),
        ('removed', '', 't2'),
    ]
    assert service.drain_events() == []


@pytest.mark.asyncio
async def test_a_tool_never_fails_the_turn(memory_service: MemoryService, monkeypatch: pytest.MonkeyPatch) -> None:
    await turn(memory_service, 'I like tea')

    def broken() -> None:
        raise OSError('disk')

    monkeypatch.setattr(memory_service, '_open', broken)
    for call in (
        search_memory_tool.ainvoke({'query': 'tea'}),
        save_memory_tool.ainvoke({'text': 'Likes tea.', 'user_words': 'I like tea'}),
        forget_memory_tool.ainvoke({'memory_id': 'deadbeef', 'user_words': 'tea'}),
    ):
        assert await call == memory_tools._UNAVAILABLE


@pytest.mark.asyncio
async def test_only_the_assistants_conversation_has_the_tools(memory_service: MemoryService) -> None:
    from valkade_backend.lang_agent.subagents import fork_subagent_session
    from valkade_backend.main import app

    def bound(session: Any) -> set[str]:
        return {t.name for t in worker_tools_and_map(True, session=session)[0]}

    def bridged(session_id: str, **headers: str) -> set[str]:
        res = TestClient(app).post(
            '/claude-bridge/mcp',
            headers={'X-Valkade-Session-Id': session_id, **headers},
            json={'jsonrpc': '2.0', 'id': 1, 'method': 'tools/list'},
        )
        return {t['name'] for t in res.json()['result']['tools']}

    assistant = get_session(ASSISTANT_SESSION_ID)
    # Not before Electron said memory is on.
    assert not MEMORY_TOOL_NAMES & (bound(assistant) | bridged(ASSISTANT_SESSION_ID))
    await turn(memory_service, 'Hello')
    assert MEMORY_TOOL_NAMES <= bound(assistant)
    assert MEMORY_TOOL_NAMES <= bridged(ASSISTANT_SESSION_ID)
    assert not MEMORY_TOOL_NAMES & bound(get_session('another-conversation'))
    assert not MEMORY_TOOL_NAMES & bridged('another-conversation')
    assert not MEMORY_TOOL_NAMES & bridged(ASSISTANT_SESSION_ID, **{'X-Valkade-Subagent': '1'})
    child = fork_subagent_session(ASSISTANT_SESSION_ID, assistant, 'child', 'Child', None)
    assert not MEMORY_TOOL_NAMES & bound(child)

    await memory_service.begin_turn(Turn('t2'), 'Hello', enabled=False, known={})
    assert not MEMORY_TOOL_NAMES & (bound(assistant) | bridged(ASSISTANT_SESSION_ID))
    assert await save_memory_tool.ainvoke({'text': 'x', 'user_words': 'Hello'}) == 'Memory is turned off.'


@pytest.mark.asyncio
async def test_the_bridge_runs_them(memory_service: MemoryService) -> None:
    from valkade_backend.routes.claude_bridge import _invoke_bridge_tool

    await turn(memory_service, 'I like tea')
    content, failed = await _invoke_bridge_tool(
        save_memory_tool,
        'save_memory',
        {'text': 'Likes tea.', 'user_words': 'I like tea'},
        session_id=ASSISTANT_SESSION_ID,
        apply_mode=True,
    )
    assert not failed and content[0]['text'].startswith('Remembered')


# --- Routes ---


@pytest.fixture
def client(memory_service: MemoryService) -> TestClient:
    from valkade_backend.main import app

    return TestClient(app)


class FakeModel:
    def __init__(self, answer: str | Exception) -> None:
        self.answer = answer
        self.prompts: list[Any] = []

    async def ainvoke(self, messages: list[Any]) -> Any:
        self.prompts.append(messages)
        if isinstance(self.answer, Exception):
            raise self.answer
        return SimpleNamespace(content=self.answer)


def test_routes_from_a_turn_to_a_pass(client: TestClient, monkeypatch: pytest.MonkeyPatch) -> None:
    project = {'id': 'a', 'name': 'Alpha'}
    body = {'enabled': True, 'turn_id': 't1', 'text': 'I like tea', 'project': project, 'known': {}}
    assert client.post('/memory/turn', json=body).json() == {'note': '', 'known': {}}
    said = {'turn_id': 't1', 'user': 'I like tea', 'assistant': 'Noted', 'at': '2026-01-01T00:00:00Z', 'project': project}
    change = {'action': 'add', 'exchange': 1, 'user_words': 'I like tea', 'about': 'project', 'text': 'Likes tea.'}
    model = FakeModel(f'<think>{{hm}}</think>{json.dumps({"changes": [change]})}')
    monkeypatch.setattr('valkade_backend.llm.factory.build_llm', lambda **_: model)
    assert client.post('/memory/process', json={'exchanges': [said]}).json() == {'status': 'done'}
    assert client.post('/memory/process', json={'exchanges': [said]}).json() == {'status': 'done'}
    assert len(model.prompts) == 1

    [memory] = client.get('/memory').json()['memories']
    assert (memory['text'], memory['project_name'], memory['turn_id']) == ('Likes tea.', 'Alpha', 't1')
    assert [e['kind'] for e in client.post('/memory/events/drain').json()['events']] == ['added']

    url = f'/memory/{memory["id"]}'
    assert client.post(f'{url}/edit', json={'text': 'Likes green tea.'}).json()['text'] == 'Likes green tea.'
    refused = client.post(f'{url}/edit', json={'text': 'The password is x'})
    assert refused.status_code == 422 and 'secrets' in refused.json()['detail']
    assert client.delete(url).json() == client.delete(url).json() == {'ok': True}
    assert client.post(f'{url}/edit', json={'text': 'x'}).status_code == 404
    assert client.get('/memory').json() == {'memories': []}
    # The user did these; the timeline need not tell them.
    assert client.post('/memory/events/drain').json() == {'events': []}


def test_a_model_that_fails_or_rambles_leaves_the_exchanges_for_later(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    body = {'exchanges': [{'turn_id': 't1', 'user': 'I like tea'}]}
    monkeypatch.setattr('valkade_backend.llm.factory.build_llm', lambda **_: FakeModel(RuntimeError('down')))
    assert client.post('/memory/process', json=body).status_code == 502
    monkeypatch.setattr('valkade_backend.llm.factory.build_llm', lambda **_: FakeModel('Sure!'))
    assert client.post('/memory/process', json=body).json() == {'status': 'bad-answer'}
    # Claude Code: the question goes out, the answer comes back.
    asked = client.post('/memory/prompt', json=body).json()
    assert asked['status'] == 'ask' and 'I like tea' in asked['user'] and 'JSON' in asked['system']
    answered = {**body, 'memory_ids': asked['memory_ids'], 'answer': '{"changes": []}'}
    assert client.post('/memory/apply', json=answered).json() == {'status': 'done'}
    assert client.post('/memory/prompt', json=body).json() == {'status': 'done'}
