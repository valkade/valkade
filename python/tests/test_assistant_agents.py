"""The durable assistant's front agent and its agents: tools, projects, teams, messages, runs and stops.

End to end on the real graph with the scripted-model harness of ``test_subagents``: the front agent is
``parent``, every agent follows the script under its own name. Claude Code runs are played by the test, which
answers the bus events the way Electron does.
"""

from __future__ import annotations

import asyncio
import dataclasses
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from langchain_core.messages import AIMessage, SystemMessage

from valkade_backend.domain import (
    RuntimeConnection,
    RuntimeSubagentRole,
    RuntimeSubagentsConfig,
    SessionState,
)
from valkade_backend.hitl.tool_registry import worker_tools_and_map
from valkade_backend.lang_agent import assistant_agents, subagents
from valkade_backend.lang_agent.assistant_agents import UNSENT_REPORT_TEXT, Agent
from valkade_backend.lang_agent.subagents import AGENT_MAIL_HEADER, SubagentReport
from valkade_backend.llm.model_tuning import lowest_thinking
from valkade_backend.memory import ASSISTANT_SESSION_ID
from valkade_backend.session import state
from valkade_backend.tools.agent_tools import agent_tools
from test_subagents import (  # noqa: F401 (``bus``, ``checkpoints`` and ``use_model`` are fixtures)
    _HANG,
    BusTap,
    ScriptedChatModel,
    _call,
    _payloads,
    _texts,
    _wait_for,
    bus,
    checkpoints,
    use_model,
)
from valkade_backend.composer import stream_agent_reply

pytestmark = pytest.mark.asyncio(loop_scope='function')

SID = ASSISTANT_SESSION_ID
FRONT_TOOLS = {'start_agent', 'message_agent', 'stop_agent', 'list_agents'}
ALL_AGENT_TOOLS = FRONT_TOOLS | {'wait_for_agents'}


class AgentScripts(ScriptedChatModel):
    """Scripts by agent name; the front agent is ``parent``."""

    @staticmethod
    def agent_key(messages: list[Any]) -> str:
        system = str(messages[0].content) if messages and isinstance(messages[0], SystemMessage) else ''
        found = re.search(r'\*\*You are `([^`]+)`', system)
        return found.group(1) if found else 'parent'


def _connection(conn_id: str = 'main', provider: str = 'openai', **kwargs: Any) -> RuntimeConnection:
    values: dict[str, Any] = {'name': conn_id, 'base_url': 'https://api.example.com/v1', 'model': f'{conn_id}-model'}
    values.update(kwargs)
    return RuntimeConnection(id=conn_id, provider=provider, **values)


@pytest.fixture()
def settings():
    """One cloud source with a high effort, sub-agents on; restored afterwards."""
    cfg = state.runtime_config
    saved = (cfg.connections, cfg.active_connection_id, cfg.subagents)
    cfg.connections = [_connection(reasoning_effort='high')]
    cfg.active_connection_id = 'main'
    cfg.subagents = RuntimeSubagentsConfig()
    yield cfg
    cfg.connections, cfg.active_connection_id, cfg.subagents = saved


@pytest_asyncio.fixture(loop_scope='function')
async def assistant(checkpoints, settings, tmp_path):
    """The assistant's session in project ``app``; ``site`` is another one (see ``_switch``)."""
    for name in ('app', 'site'):
        (tmp_path / name).mkdir()
    session = state.get_session(SID)
    _switch(session, tmp_path / 'app')
    yield session


def _switch(session: SessionState, folder: Path | None) -> None:
    """The user moves the assistant to the project in ``folder`` (None: to none)."""
    if folder is None:
        session.workspace_path, session.workspace_id, session.front_project = '', '', None
        return
    session.workspace_path, session.workspace_id = str(folder), f'w-{folder.name}'
    context = {'workspace_path': str(folder), 'workspace_id': session.workspace_id, 'skip_env_bootstrap': True}
    session.front_project = {'id': session.workspace_id, 'name': folder.name, 'context': context}


def _start(call_id: str, name: str, task: str, **args: Any) -> dict[str, Any]:
    return _call(call_id, 'start_agent', task=task, name=name, **args)


def _tell(call_id: str, name: str, message: str) -> dict[str, Any]:
    return _call(call_id, 'message_agent', name=name, message=message)


async def _front(session: SessionState, text: str, *, umid: str = 'u1', **kwargs: Any) -> list[str]:
    options = {'apply_mode': True, 'front_agent': True, 'project': session.front_project, **kwargs}
    return [line async for line in stream_agent_reply(SID, text, user_message_id=umid, **options)]


async def _news(session: SessionState, *, umid: str = 'u-news') -> list[str]:
    """The turn Electron starts after ``subagent_results_ready``."""
    return await _front(session, '', umid=umid, continue_with_subagent_results=True)


def _agent(session: SessionState, name: str) -> Agent:
    return next(a for a in session.assistant_agents.values() if a.name == name)


def _call_as(sid: str, call: Callable[[], Any]) -> Any:
    """Run a tool implementation as the session ``sid`` calls it."""

    async def run() -> Any:
        token = state.current_session_id.set(sid)
        try:
            return await call()
        finally:
            state.current_session_id.reset(token)

    return run()


def _messages(bus: BusTap, kind: str | None = None) -> list[dict[str, Any]]:
    return [e for e in bus.events() if e['type'] == 'agent_message' and (kind is None or e['kind'] == kind)]


def _count(bus: BusTap, child_id: str, kind: str) -> int:
    return [e['type'] for e in bus.of(child_id)].count(kind)


def _tool_result(model: ScriptedChatModel, call_id: str, key: str = 'parent') -> str:
    return next(str(m.content) for m in model.views(key)[-1] if m.type == 'tool' and m.tool_call_id == call_id)


# ---------------------------------------------------------------------------
# Who gets which tools, and front mode itself
# ---------------------------------------------------------------------------


async def test_native_tools_follow_who_asks(assistant) -> None:
    def names(session: SessionState, *, apply_mode: bool = True) -> set[str]:
        return {t.name for t in worker_tools_and_map(apply_mode, session=session, include_subagent_tool=True)[0]}

    changing = {'write_workspace_file', 'run_command', 'delete_workspace_entries', 'propose_theme', 'spawn_subagent'}
    ordinary = names(assistant)
    assert changing <= ordinary and not ALL_AGENT_TOOLS & ordinary

    assert assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text='hi')
    front = names(assistant, apply_mode=False)
    assert FRONT_TOOLS <= front and 'wait_for_agents' not in front
    assert not (changing | {'wait_for_subagents', 'stop_subagent'}) & front
    assert {'read_workspace_file', 'search_workspace'} <= front

    kinds = {'solo': {'message_agent'}, 'member': {'message_agent', 'list_agents'}, 'lead': ALL_AGENT_TOOLS}
    for kind, expected in kinds.items():
        child = SessionState(workspace_path='/ws')
        child.subagent_parent_session_id = SID
        child.assistant_agent = type('A', (), {'kind': kind})()
        # A role's tool limits do not take away how it talks to the others.
        child.subagent_role = RuntimeSubagentRole(id='r', name='r', tool_groups=frozenset({'read'}))
        got = names(child, apply_mode=kind != 'lead')
        assert got & ALL_AGENT_TOOLS == expected, kind
        assert not {'propose_theme', 'spawn_subagent', 'write_workspace_file'} & got
    # Only the assistant starts teams, and nobody picks a project: the user does.
    start = {t.name: set(t.args) for kind in ('front',) for t in agent_tools(kind)}['start_agent']
    member_start = next(set(t.args) for t in agent_tools('lead') if t.name == 'start_agent')
    assert start == {'task', 'name', 'team', 'role'} and member_start == {'task', 'name', 'role'}


async def test_front_mode_is_off_when_subagents_are(assistant, settings, use_model) -> None:
    model = use_model(AgentScripts(scripts={'parent': [AIMessage(content='Hello.')]}))
    settings.subagents = RuntimeSubagentsConfig(enabled=False)
    seen: list[RuntimeConnection] = []
    model.seen.clear()
    original = AgentScripts.bind_tools

    def bind(self: Any, tools: Any, **kwargs: Any) -> Any:
        seen.append(state.get_active_connection())
        return original(self, tools, **kwargs)

    AgentScripts.bind_tools = bind  # type: ignore[method-assign]
    try:
        await _front(assistant, 'hi')
    finally:
        AgentScripts.bind_tools = original  # type: ignore[method-assign]
    assert assistant.front_agent is False
    system = str(model.views()[0][0].content)
    assert 'the one who talks to the user' not in system and 'Editor mode is ON' in system
    assert seen and all(c.reasoning_effort == 'high' for c in seen)


async def test_the_chat_route_passes_front_mode_on(monkeypatch: pytest.MonkeyPatch) -> None:
    from valkade_backend.routes import chat
    from valkade_backend.session.schemas import ChatRequest

    seen: dict[str, Any] = {}

    async def fake(*_args: Any, **kwargs: Any):
        seen.update(kwargs)
        yield 'data: [DONE]\n\n'

    monkeypatch.setattr(chat, 'stream_agent_reply', fake)
    project = {'id': 'w1', 'name': 'app', 'context': {'workspace_path': '/x'}}
    request = ChatRequest.model_validate({'session_id': SID, 'message': 'hi', 'front_agent': True, 'project': project})
    async for _line in (await chat.chat_stream(request)).body_iterator:
        pass
    assert (seen['front_agent'], seen['project']) == (True, project)
    assert ChatRequest(session_id=SID, message='hi').front_agent is False


@pytest.mark.parametrize(
    ('source', 'expected'),
    [
        # The levels the model lists, weakest first; "none" is no thinking.
        ({'chat_template_reasoning': {'reasoningEffortValues': ['none', 'high', 'minimal', 'low']}}, ('minimal', 'default')),
        ({'chat_template_reasoning': {'reasoningEffortValues': ['medium', 'xhigh']}}, ('medium', 'default')),
        # Thinking saved as off comes on at the lowest level.
        ({'thinking_mode': 'off', 'chat_template_reasoning': {'reasoningEffortValues': ['low', 'high']}}, ('low', 'default')),
        # On and off only, or nothing known: the user's setting stays.
        ({'chat_template_reasoning': {'enableThinking': True, 'reasoningEffortValues': None}}, ('', 'default')),
        ({'thinking_mode': 'on', 'optimization_preset': 'gemma'}, ('', 'on')),
        ({}, ('', 'default')),
        # No list, but a level is in use: the model takes levels.
        ({'reasoning_effort': 'high'}, ('low', 'default')),
        ({'provider': 'openai-compatible', 'open_ai_compat': {'thinkingMethod': 'reasoning_effort'}}, ('low', 'default')),
        ({'provider': 'openai-compatible', 'open_ai_compat': {'thinkingMethod': 'none'}, 'reasoning_effort': 'high'}, ('high', 'default')),
    ],
)
async def test_lowest_thinking_is_the_weakest_offered_level_that_is_not_off(source, expected) -> None:
    lowered = lowest_thinking(_connection(**{'provider': 'openai', **source}))
    assert (lowered.reasoning_effort, lowered.thinking_mode) == expected


async def test_the_front_turn_thinks_least_and_its_agents_do_not_inherit_that(
    assistant, bus, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = AgentScripts(
        scripts={
            'parent': [
                AIMessage(content='', tool_calls=[_start('s1', 'fix', 'fix it'), _start('s2', 'boss', 'big', team=True)]),
                AIMessage(content='Started.'),
            ],
            'fix': [AIMessage(content='Fixed.')],
            'boss': [AIMessage(content='', tool_calls=[_start('m1', 'one', 'part one')]), AIMessage(content='.'), AIMessage(content='All done.')],
            'one': [AIMessage(content='One done.')],
        }
    )
    efforts: dict[str, set[str]] = {}

    def build(*_a: Any, **_k: Any) -> AgentScripts:
        sid = state.current_session_id.get()
        name = state.sessions[sid].subagent_name or 'front'
        efforts.setdefault(name, set()).add(state.get_active_connection().reasoning_effort)
        return model

    monkeypatch.setattr('valkade_backend.lang_agent.graph.build_llm', build)
    monkeypatch.setattr('valkade_backend.composer.build_llm', build)
    await _front(assistant, 'go')
    await _wait_for(lambda: bus.finished('fix') and bus.finished('boss'))
    assert efforts == {'front': {'low'}, 'fix': {'high'}, 'boss': {'high'}, 'one': {'high'}}


# ---------------------------------------------------------------------------
# Handing work out
# ---------------------------------------------------------------------------


async def test_the_front_turn_ends_at_once_and_the_report_starts_the_next(assistant, bus, use_model) -> None:
    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts={
                'parent': [
                    AIMessage(content='', tool_calls=[_start('s1', 'login-fix', 'Fix the login page.')]),
                    AIMessage(content='I put an agent on it.'),
                    AIMessage(content='The login works again.'),
                ],
                'login-fix': [(AIMessage(content='Fixed login.ts.'), gate)],
            }
        )
    )
    lines = await asyncio.wait_for(_front(assistant, 'the login is broken, fix it pls', umid='t1'), timeout=10)

    # Its turn is over while the agent works, with no waiting pill.
    assert [p['text'] for p in _payloads(lines) if p['type'] == 'final_text'] == ['I put an agent on it.']
    assert not [p for p in _payloads(lines) if p['type'] == 'status' and 'wait' in str(p['status'].get('label'))]
    assert bus.finished('login-fix') is None and not bus.ready()

    started = bus.of(bus.child('login-fix'))[0]
    # What it was sent is what the user can read: the front agent's words, then the user's own.
    task = "Fix the login page.\n\nThe user's latest message, word for word:\nthe login is broken, fix it pls"
    assert started['task'] == task
    assert (started['agent_kind'], started['workspace_id'], started['parent_turn_id']) == ('solo', 'w-app', 't1')
    assert 'lead_id' not in started and started['parent_conversation_id'] == SID
    await _wait_for(lambda: model.views('login-fix'))
    assert _texts(model.views('login-fix')[0])[-1].endswith(f'Task from the assistant:\n{task}')

    gate.set()
    await _wait_for(bus.ready)
    assert bus.ready() == [{'type': 'subagent_results_ready', 'parent_conversation_id': SID, 'names': ['login-fix']}]
    [report] = _messages(bus)
    assert (report['kind'], report['from'], report['to']) == ('report', started['conversation_id'], 'assistant')
    # The user reads its own words, without the notes the model gets with them.
    assert report['text'] == 'Fixed login.ts.'
    await _news(assistant)
    said = _texts(model.views()[-1])[-1]
    assert AGENT_MAIL_HEADER in said and report['text'] in said and 'Continue the task' not in said
    assert assistant.subagent_pending_reports == {} and len(bus.ready()) == 1
    # The next turn names its agents.
    assert '- Your agents: `login-fix` (done).' in said


async def test_the_front_turn_is_read_only_and_its_agent_edits_where_it_was_started(
    assistant, bus, use_model, tmp_path: Path
) -> None:
    from valkade_backend.lsp.manager import lsp_owner_session_id

    write = _call('w1', 'write_workspace_file', relative_path='index.html', content='hi\n')
    model = use_model(
        AgentScripts(
            scripts={
                'parent': [
                    AIMessage(content='', tool_calls=[_start('s1', 'page', 'Make a page.')]),
                    AIMessage(content='On it.'),
                ],
                'page': [
                    AIMessage(content='', tool_calls=[write]),
                    AIMessage(content='Made it.'),
                    AIMessage(content='', tool_calls=[{**write, 'id': 'w2', 'args': {**write['args'], 'content': 'hello\n'}}]),
                    AIMessage(content='Changed it.'),
                ],
            }
        )
    )
    _switch(assistant, tmp_path / 'site')
    await _front(assistant, 'a page please')
    assert 'project `site`' in _tool_result(model, 's1')
    front_system, front_said = str(model.views()[0][0].content), _texts(model.views()[0])[-1]
    assert 'one project at a time, now `site`' in front_system and 'enable Editor' not in front_system
    assert '`app`' not in front_system
    assert 'editor=' not in front_said
    await _wait_for(lambda: bus.finished('page'))

    assert (tmp_path / 'site' / 'index.html').read_text() == 'hi\n' and not (tmp_path / 'app' / 'index.html').exists()
    agent = _agent(assistant, 'page')
    started = bus.of(agent.id)[0]
    assert started['workspace_id'] == 'w-site'
    # Its own journal and the project's own language servers, not the assistant's.
    assert agent.child.edits is not assistant.edits and agent.child.lsp is not assistant.lsp
    owner = lsp_owner_session_id(agent.id)
    assert owner not in (SID, agent.id) and state.sessions[owner].workspace_path == str(tmp_path / 'site')
    assert f'Workspace path: {tmp_path / "site"}' in str(model.views('page')[0][0].content)

    # Each run journals a path it writes again, with the text before that run.
    def journal() -> list[dict[str, Any]]:
        inner = [e['payload'] for e in bus.of(agent.id) if e['type'] == 'subagent_event']
        return [p['fileJournal'] for p in inner if p['type'] == 'file_journal']

    assert [(j['op'], j['relativePath']) for j in journal()] == [('create', 'index.html')]
    await _call_as(SID, lambda: assistant_agents.message_agent(name='page', message='Say hello instead.'))
    await _wait_for(lambda: _count(bus, agent.id, 'subagent_finished') == 2)
    assert [(j['op'], j.get('beforeContent')) for j in journal()] == [('create', None), ('modify', 'hi\n')]


async def test_agents_stay_in_their_project_when_the_user_switches(assistant, bus, use_model, tmp_path) -> None:
    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts={
                'early': [AIMessage(content='ok'), AIMessage(content='Went on.')],
                'busy': [(AIMessage(content='done'), gate), AIMessage(content='Read it.')],
                'here': [AIMessage(content='ok')],
                'nowhere': [AIMessage(content='ok')],
                'parent': [AIMessage(content='Hm.')],
            }
        )
    )

    async def start(name: str) -> str:
        return await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name=name))

    async def tell(name: str) -> str:
        return await _call_as(SID, lambda: assistant_agents.message_agent(name=name, message='go on'))

    assistant_agents.begin_front_turn(assistant, project=assistant.front_project, connection=None, user_text='x')
    await start('early')
    await start('busy')
    await _wait_for(lambda: bus.finished('early') and model.views('busy'))

    _switch(assistant, tmp_path / 'site')
    assistant_agents.begin_front_turn(assistant, project=assistant.front_project, connection=None, user_text='x')
    assert 'project `site`' in await start('here')
    assert _agent(assistant, 'here').child.workspace_path == str(tmp_path / 'site')
    # One at work can still be told something; one that ended is not sent back to work over there.
    assert (await tell('busy')).startswith('Sent.')
    assert '`early` has ended and worked in project `app`' in await tell('early')
    assert _agent(assistant, 'early').run is None
    line = assistant_agents.front_agents_line(assistant)
    assert '`early` (done, in project `app`)' in line and '`here` (' in line and line.count('in project') == 2
    gate.set()
    await _wait_for(lambda: bus.finished('busy') and bus.finished('here'))
    assert _agent(assistant, 'busy').child.workspace_path == str(tmp_path / 'app')

    _switch(assistant, None)
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text='x')
    assert 'No project is chosen' in assistant_agents.front_prompt(assistant)
    await start('nowhere')
    assert bus.of(_agent(assistant, 'nowhere').id)[0]['workspace_id'] == ''
    assert 'has ended and worked in' in await tell('here')
    await _wait_for(lambda: bus.finished('nowhere'))

    # Back in its project it goes on with all it knew.
    _switch(assistant, tmp_path / 'app')
    assistant_agents.begin_front_turn(assistant, project=assistant.front_project, connection=None, user_text='x')
    assert 'now goes on with your message' in await tell('early')
    await _wait_for(lambda: _count(bus, _agent(assistant, 'early').id, 'subagent_finished') == 2)


async def test_limits_names_and_auto_run(assistant, bus, use_model, monkeypatch: pytest.MonkeyPatch) -> None:
    from valkade_backend.routes.session import session_auto_apply
    from valkade_backend.session.schemas import SessionAutoApplyRequest

    monkeypatch.setattr(assistant_agents, 'MAX_LIVE_AGENTS', 3)
    monkeypatch.setattr(assistant_agents, 'MAX_TEAM_MEMBERS', 1)
    hang = [(AIMessage(content='Working on'), _HANG)]
    use_model(
        AgentScripts(
            scripts={'boss': list(hang), 'one': list(hang), 'done': [AIMessage(content='ok'), *hang], 'done-2': list(hang)}
        )
    )
    assistant_agents.begin_front_turn(assistant, project=assistant.front_project, connection=None, user_text='x')

    def start(sid: str, name: str, **options: Any) -> Any:
        return _call_as(sid, lambda: assistant_agents.start_agent(task='t', name=name, **options))

    await start(SID, 'done')
    await _wait_for(lambda: bus.finished('done'))
    # An ended agent keeps its name.
    assert 'Started agent `done-2`' in await start(SID, 'done')
    await start(SID, 'boss', team=True)
    boss = _agent(assistant, 'boss')
    assert 'Started member `one`' in await start(boss.id, 'one')
    assert 'a team has at most 1 members' in await start(boss.id, 'two')
    assert '3 agents are working already' in await start(SID, 'four')
    more = await _call_as(SID, lambda: assistant_agents.message_agent(name='done', message='more'))
    assert '3 agents are working already' in more and _agent(assistant, 'done').mail == {}

    await session_auto_apply(SessionAutoApplyRequest(session_id=SID, auto_apply_mode=True))
    assert all(agent.child.auto_apply_mode for agent in assistant.assistant_agents.values())
    await subagents.stop_subagents(assistant)
    assert assistant.assistant_agents == {} and list(state.sessions) == [SID]


# ---------------------------------------------------------------------------
# Messages and further runs
# ---------------------------------------------------------------------------


async def test_a_message_reaches_a_running_agent_before_its_next_step(assistant, bus, use_model) -> None:
    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts={
                'parent': [
                    AIMessage(content='', tool_calls=[_start('s1', 'fix', 'Fix it.')]),
                    AIMessage(content='Started.'),
                    AIMessage(content='', tool_calls=[_tell('t1', 'fix', 'Leave the tests alone.')]),
                    AIMessage(content='Told it.'),
                ],
                'fix': [
                    (AIMessage(content='Looking', tool_calls=[_call('l1', 'list_workspace_directory')]), gate),
                    AIMessage(content='Done, tests untouched.'),
                ],
            }
        )
    )
    await _front(assistant, 'fix it')
    await _wait_for(lambda: model.views('fix'))
    await _front(assistant, 'but not the tests', umid='u2')
    assert _tool_result(model, 't1').startswith('Sent. `fix` reads it before its next step.')
    gate.set()
    await _wait_for(lambda: bus.finished('fix') == 'completed')

    words = "Leave the tests alone.\n\nThe user's latest message, word for word:\nbut not the tests"
    second = _texts(model.views('fix')[1])
    assert second[-1] == f'Message from the assistant:\n{words}'
    sent = _messages(bus, 'message')
    assert [(m['from'], m['to'], m['text']) for m in sent] == [('assistant', bus.child('fix'), words)]
    # One run, one end.
    assert _count(bus, bus.child('fix'), 'subagent_finished') == 1
    assert _count(bus, bus.child('fix'), 'subagent_continued') == 0


async def test_a_message_that_comes_as_the_agent_ends_keeps_it_going(assistant, bus, use_model) -> None:
    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts={'fix': [(AIMessage(content='First report.'), gate), AIMessage(content='First and second report.')]}
        )
    )
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='fix'))
    await _wait_for(lambda: model.views('fix'))
    await _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message='And the footer.'))
    gate.set()
    await _wait_for(lambda: bus.finished('fix'))
    assert _texts(model.views('fix')[1])[-1] == f'Message from the assistant:\nAnd the footer.\n\n{UNSENT_REPORT_TEXT}'
    [report] = _messages(bus, 'report')
    assert 'First and second report.' in report['text']


async def test_an_agent_goes_on_after_its_report_and_after_a_stop_with_what_it_knows(
    assistant, bus, use_model
) -> None:
    from valkade_backend.routes.chat import chat_abort
    from valkade_backend.session.schemas import AbortRequest

    model = use_model(
        AgentScripts(
            scripts={
                'fix': [
                    AIMessage(content='The bug is in login.ts.'),
                    (AIMessage(content='Halfway through'), _HANG),
                    AIMessage(content='Now it is all done.'),
                ]
            }
        )
    )
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)

    def tell(message: str) -> Any:
        return _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message=message))

    await _call_as(SID, lambda: assistant_agents.start_agent(task='Find the bug.', name='fix'))
    await _wait_for(lambda: bus.finished('fix'))
    fix = _agent(assistant, 'fix')
    # Nothing is torn down: it can be reached.
    assert state.sessions[fix.id] is fix.child

    assert 'had ended and now goes on with your message. It reports to you again' in await tell('Fix it too.')
    await _wait_for(lambda: len(model.views('fix')) == 2 and 'Halfway' in bus.child_text('fix'))
    seen = _texts(model.views('fix')[1])
    assert any('Find the bug.' in t for t in seen) and any('The bug is in login.ts.' in t for t in seen)
    assert seen[-1].endswith('Message from the assistant:\nFix it too.')

    await chat_abort(AbortRequest(session_id=fix.id))
    await _wait_for(lambda: _count(bus, fix.id, 'subagent_finished') == 2)
    assert 'was stopped by the user before it finished' in _messages(bus, 'report')[-1]['text']
    assert fix.child.subagent_cancel_requested

    await tell('Go on after all.')
    await _wait_for(lambda: _count(bus, fix.id, 'subagent_finished') == 3)
    seen = _texts(model.views('fix')[2])
    assert any('Find the bug.' in t for t in seen) and any('Fix it too.' in t for t in seen)
    assert any('You were stopped by the user before you finished.' in t for t in seen)
    assert seen[-1].endswith('Message from the assistant:\nGo on after all.')
    kinds = [e['type'] for e in bus.of(fix.id) if e['type'] != 'subagent_event']
    assert kinds == ['subagent_started', 'subagent_finished', *(['subagent_continued', 'subagent_finished'] * 2)]
    assert [e['outcome'] for e in bus.of(fix.id) if e['type'] == 'subagent_finished'] == ['completed', 'aborted', 'completed']
    # The words that caused a run are just before it.
    order = [e['type'] for e in bus.events() if e['type'] in ('agent_message', 'subagent_continued')]
    assert order == ['agent_message', 'agent_message', 'subagent_continued', 'agent_message', 'agent_message', 'subagent_continued', 'agent_message']


def _interrupts(bus: BusTap, agent: Agent) -> list[str]:
    """What interrupted the agent and when that was through, in order."""
    out = []
    for e in bus.events():
        if e['type'] == 'agent_message' and e['to'] == agent.id and e.get('interrupts'):
            out.append('told')
        elif e['type'] == 'agent_interrupted' and e['conversation_id'] == agent.id:
            out.append('through')
    return out


async def test_an_interrupted_agent_drops_its_step_and_goes_on_in_the_same_run(assistant, bus, use_model) -> None:
    model = use_model(
        AgentScripts(
            scripts={'fix': [(AIMessage(content='Painting it red'), _HANG), AIMessage(content='It is blue now.')]}
        )
    )
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text='no, blue!')
    await _call_as(SID, lambda: assistant_agents.start_agent(task='Paint it red.', name='fix'))
    await _wait_for(lambda: 'Painting' in bus.child_text('fix'))
    fix = _agent(assistant, 'fix')
    run = fix.run
    said = await _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message='Blue.', interrupt=True))
    assert said == 'Sent. `fix` drops the step it was in and goes on with your message.'
    await _wait_for(lambda: bus.finished('fix'))
    assert run is not None and run.finish == 'completed'
    seen = _texts(model.views('fix')[1])
    assert any('Paint it red.' in t for t in seen)
    note = next(t for t in seen if 'You were interrupted in the middle of a step' in t)
    assert 'Painting' in note
    assert "Message from the assistant:\nBlue.\n\nThe user's latest message, word for word:\nno, blue!" in seen[-1]
    # Not stopped: one run, one end, one report.
    kinds = [e['type'] for e in bus.of(fix.id) if e['type'] not in ('subagent_event', 'agent_interrupted')]
    assert kinds == ['subagent_started', 'subagent_finished'] and bus.finished('fix') == 'completed'
    assert [m['text'] for m in _messages(bus, 'report')] == ['It is blue now.']
    assert _interrupts(bus, fix) == ['told', 'through']


async def test_an_interrupted_lead_keeps_its_team_at_work(assistant, bus, use_model) -> None:
    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts={
                'boss': [
                    AIMessage(content='', tool_calls=[_start('m1', 'one', 'part one')]),
                    (AIMessage(content='Planning the wrong thing'), _HANG),
                    AIMessage(content='Waiting for one.'),
                    AIMessage(content='The team is done.'),
                ],
                'one': [(AIMessage(content='One is done.'), gate)],
            }
        )
    )
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='Big job.', name='boss', team=True))
    await _wait_for(lambda: 'Planning' in bus.child_text('boss') and model.views('one'))

    def tell(sid: str, name: str, message: str) -> Any:
        return _call_as(sid, lambda: assistant_agents.message_agent(name=name, message=message, interrupt=True))

    assert 'Its team works on' in await tell(SID, 'boss', 'Other plan.')
    boss = _agent(assistant, 'boss')
    await _wait_for(lambda: boss.waiting)
    assert bus.finished('one') is None and bus.finished('boss') is None
    # In a wait there is no step to drop, and a message ends the wait anyway.
    gate.set()
    await _wait_for(lambda: bus.finished('boss') == 'completed')
    assert _interrupts(bus, boss) == ['told', 'through']
    assert bus.finished('one') == 'completed' and [m['to'] for m in _messages(bus, 'report')] == [boss.id, 'assistant']


async def test_only_who_is_in_charge_can_interrupt(assistant, bus, use_model) -> None:
    from valkade_backend.tools.agent_tools import agent_tools

    def args(kind: str) -> set[str]:
        return next(set(t.args) for t in agent_tools(kind) if t.name == 'message_agent')

    assert 'interrupt' in args('front') & args('lead')
    assert not {'interrupt'} & (args('member') | args('solo'))
    hang = [(AIMessage(content='Working on'), _HANG)]
    use_model(AgentScripts(scripts={n: list(hang) for n in ('boss', 'one', 'two')}))
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='boss', team=True))
    boss = _agent(assistant, 'boss')
    for name in ('one', 'two'):
        await _call_as(boss.id, lambda n=name: assistant_agents.start_agent(task='t', name=n))
    one, two = _agent(assistant, 'one'), _agent(assistant, 'two')
    await _wait_for(lambda: 'Working' in bus.child_text('one'))
    await _call_as(two.id, lambda: assistant_agents.message_agent(name='one', message='hey', interrupt=True))
    assert not one.cut and not _interrupts(bus, one)
    await subagents.stop_subagents(assistant)


async def test_a_step_that_does_not_end_when_interrupted_is_cancelled(
    assistant, bus, use_model, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[str] = []

    async def deaf(agent: Agent, run: Any, text: str) -> None:
        calls.append(text)
        if len(calls) == 1:
            await asyncio.Future()
        run.outcome.mark_completed(final_text='Done.', partial_text='')

    monkeypatch.setattr(assistant_agents, '_stream_turn', deaf)
    monkeypatch.setattr(subagents, 'SUBAGENT_STOP_GRACE_SEC', 0.05)
    use_model(AgentScripts(scripts={}))
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='fix'))
    await _wait_for(lambda: calls)
    fix = _agent(assistant, 'fix')
    for message in ('One.', 'Two.'):
        await _call_as(SID, lambda m=message: assistant_agents.message_agent(name='fix', message=m, interrupt=True))
    await _wait_for(lambda: bus.finished('fix') == 'completed')
    # Both messages came, in order, in one go.
    assert len(calls) == 2 and calls[1].index('One.') < calls[1].index('Two.')
    assert _interrupts(bus, fix) == ['told', 'told', 'through']


async def test_an_agent_stopped_before_it_began_gets_its_task_when_it_goes_on(
    assistant, settings, bus, use_model
) -> None:
    settings.subagents = RuntimeSubagentsConfig(cloud_concurrency=1)
    model = use_model(
        AgentScripts(scripts={'busy': [(AIMessage(content='Working on'), _HANG)], 'late': [AIMessage(content='ok')]})
    )
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    for name in ('busy', 'late'):
        await _call_as(SID, lambda n=name: assistant_agents.start_agent(task=f'the {n} job', name=n))
    await _wait_for(lambda: model.views('busy'))
    late = _agent(assistant, 'late')
    assert await _call_as(SID, lambda: assistant_agents.list_agents()) == (
        '- `busy`: solo; working, 0s; project `app`. the busy job\n- `late`: solo; queued, 0s; project `app`. the late job'
    )
    await _call_as(SID, lambda: assistant_agents.stop_agent(name='late'))
    assert _count(bus, late.id, 'subagent_finished') == 1 and not model.views('late')
    await _call_as(SID, lambda: assistant_agents.stop_agent(name='busy'))
    await _call_as(SID, lambda: assistant_agents.message_agent(name='late', message='Now.'))
    await _wait_for(lambda: _count(bus, late.id, 'subagent_finished') == 2)
    text = _texts(model.views('late')[0])[-1]
    assert 'Task from the assistant:\nthe late job' in text and text.endswith('Message from the assistant:\nNow.')


async def test_an_agents_question_starts_a_turn_and_its_report_is_its_own(assistant, bus, use_model) -> None:
    model = use_model(
        AgentScripts(
            scripts={
                'parent': [
                    AIMessage(content='', tool_calls=[_start('s1', 'fix', 'Fix it.')]),
                    AIMessage(content='Started.'),
                    AIMessage(content='It asks which one.'),
                ],
                'fix': [
                    AIMessage(content='', tool_calls=[_tell('q1', 'assistant', 'Which button?')]),
                    AIMessage(content='I wait for the answer.'),
                ],
            }
        )
    )
    await _front(assistant, 'fix the button')
    await _wait_for(lambda: bus.finished('fix'))
    question, report = _messages(bus)
    assert (question['kind'], question['from'], question['to'], question['text']) == (
        'message',
        bus.child('fix'),
        'assistant',
        'Which button?',
    )
    # The question alone was reason enough for a turn.
    ready = bus.ready()
    assert ready and all(e['names'] == ['fix'] for e in ready)
    first_ready = next(i for i, e in enumerate(bus.events()) if e['type'] == 'subagent_results_ready')
    assert bus.events().index(report) > first_ready
    await _news(assistant)
    said = _texts(model.views()[-1])[-1]
    assert said.index('Message from your agent `fix`:\nWhich button?') < said.index('Agent `fix` finished.')
    assert said.count('Which button?') == 1 and assistant.subagent_pending_reports == {}


async def test_mail_of_an_interrupted_or_failed_front_turn_arrives_exactly_once(
    assistant, bus, use_model, monkeypatch: pytest.MonkeyPatch
) -> None:
    from valkade_backend.session.turns import _abort_session_turn

    def mail(key: str) -> SubagentReport:
        return SubagentReport('c1', 'fix', f'Message from your agent `fix`:\n{key}', '', key=key, kind='message')

    model = use_model(
        AgentScripts(
            scripts={'parent': [(AIMessage(content='It says'), _HANG), AIMessage(content='ok'), AIMessage(content='fine')]}
        )
    )
    # Interrupted once the thread has it: it stays there and does not come again.
    assistant.subagent_pending_reports['news-1'] = mail('news-1')
    lines: list[str] = []

    async def consume() -> None:
        lines.extend(await _news(assistant))

    turn = asyncio.create_task(consume())
    await _wait_for(lambda: model.views())
    await _abort_session_turn(SID)
    await asyncio.wait_for(turn, timeout=10)
    assert assistant.subagent_pending_reports == {}
    await _front(assistant, 'what did it say?', umid='u2')
    assert sum('news-1' in t for t in _texts(model.views()[-1])) == 1

    # Interrupted before anything was saved: it goes back in line and is announced again.
    async def aborted_early(session: SessionState, *_args: Any, **kwargs: Any):
        kwargs['outcome'].mark_aborted()
        yield 'data: {"type":"chunk","delta":"x"}\n\n'

    async def failed(session: SessionState, *_args: Any, **kwargs: Any):
        subagents.drain_subagent_reports(session)
        kwargs['outcome'].mark_failed_runtime('boom')
        yield 'data: {"type":"chunk","delta":"x"}\n\n'

    from valkade_backend.composer import stream_single_agent_langgraph

    assistant.subagent_pending_reports['news-2'] = mail('news-2')
    assistant.subagent_pending_reports['news-3'] = mail('news-3')
    before = len(bus.ready())
    monkeypatch.setattr('valkade_backend.composer.stream_single_agent_langgraph', aborted_early)
    await _news(assistant)
    # Both, although they come from one agent.
    assert list(assistant.subagent_pending_reports) == ['news-2', 'news-3'] and len(bus.ready()) == before + 1
    monkeypatch.setattr('valkade_backend.composer.stream_single_agent_langgraph', failed)
    await _front(assistant, 'hello?', umid='u3')
    assert list(assistant.subagent_pending_reports) == ['news-2', 'news-3'] and len(bus.ready()) == before + 1

    monkeypatch.setattr('valkade_backend.composer.stream_single_agent_langgraph', stream_single_agent_langgraph)
    await _front(assistant, 'hello again?', umid='u4')
    assert sum(t.count('news-2') for t in _texts(model.views()[-1])) == 1
    assert assistant.subagent_pending_reports == {}


async def test_interrupting_the_front_turn_leaves_its_agents_at_work(assistant, bus, use_model) -> None:
    from valkade_backend.session.turns import _abort_session_turn

    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts={
                'parent': [
                    AIMessage(content='', tool_calls=[_start('s1', 'fix', 'Fix it.')]),
                    (AIMessage(content='I started an'), _HANG),
                ],
                'fix': [(AIMessage(content='Fixed.'), gate)],
            }
        )
    )
    turn = asyncio.create_task(_front(assistant, 'fix it'))
    await _wait_for(lambda: len(model.views()) == 2 and model.views('fix'))
    await _abort_session_turn(SID)
    await asyncio.wait_for(turn, timeout=10)
    assert bus.finished('fix') is None
    gate.set()
    await _wait_for(bus.ready)
    assert bus.finished('fix') == 'completed'


async def test_a_failed_agent_keeps_its_thread_and_gets_what_it_missed(
    assistant, bus, use_model, monkeypatch: pytest.MonkeyPatch
) -> None:
    model = use_model(AgentScripts(scripts={'fix': [AIMessage(content='Found it.'), AIMessage(content='All good.')]}))
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='Find it.', name='fix'))
    await _wait_for(lambda: bus.finished('fix'))
    fix = _agent(assistant, 'fix')

    def broken(*_a: Any, **_k: Any) -> Any:
        raise RuntimeError('no key')

    with monkeypatch.context() as patched:
        patched.setattr('valkade_backend.lang_agent.graph.build_llm', broken)
        await _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message='Fix it.'))
        await _wait_for(lambda: _count(bus, fix.id, 'subagent_finished') == 2)
    # The message was not lost, and it did not start one failing run after another.
    assert fix.outcome == 'error' and [m.text for m in fix.mail.values()] == ['Message from the assistant:\nFix it.']
    await _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message='Try again.'))
    await _wait_for(lambda: _count(bus, fix.id, 'subagent_finished') == 3)
    seen = _texts(model.views('fix')[-1])
    assert any('Found it.' in t for t in seen)
    assert seen[-1].endswith('Message from the assistant:\nFix it.\n\nMessage from the assistant:\nTry again.')


# ---------------------------------------------------------------------------
# Teams
# ---------------------------------------------------------------------------


def _team_scripts(**scripts: Any) -> dict[str, Any]:
    return {
        'parent': [
            AIMessage(content='', tool_calls=[_start('s1', 'boss', 'Redo the settings.', team=True)]),
            AIMessage(content='A team is on it.'),
        ],
        **scripts,
    }


async def test_a_team_works_with_one_slot_and_its_lead_ends_last(assistant, settings, bus, use_model) -> None:
    settings.subagents = RuntimeSubagentsConfig(cloud_concurrency=1)
    write = _call('w1', 'write_workspace_file', relative_path='one.txt', content='1\n')
    model = use_model(
        AgentScripts(
            scripts=_team_scripts(
                boss=[
                    # Waiting in a call, then by ending its turn: neither may hold the only slot.
                    AIMessage(content='', tool_calls=[_start('m1', 'one', 'Write one.txt.')]),
                    AIMessage(content='', tool_calls=[_call('w9', 'wait_for_agents', names=['one'])]),
                    AIMessage(content='', tool_calls=[_start('m2', 'two', 'Check it.')]),
                    AIMessage(content='One is in, two still works.'),
                    AIMessage(content='Settings are redone.'),
                ],
                one=[AIMessage(content='', tool_calls=[write]), AIMessage(content='Wrote one.txt.')],
                two=[AIMessage(content='Checked.')],
            )
        )
    )
    await _front(assistant, 'redo the settings')
    await _wait_for(lambda: bus.finished('boss'), timeout=20)

    boss, one, two = (bus.child(n) for n in ('boss', 'one', 'two'))
    started = {e['conversation_id']: e for e in bus.events() if e['type'] == 'subagent_started'}
    assert started[boss]['agent_kind'] == 'lead' and 'lead_id' not in started[boss]
    for member, task in ((one, 'Write one.txt.'), (two, 'Check it.')):
        assert (started[member]['agent_kind'], started[member]['lead_id']) == ('member', boss)
        assert started[member]['parent_conversation_id'] == SID and started[member]['task'] == task
    # The members report to their lead, the lead to the assistant, and it is done last.
    reports = [(m['from'], m['to']) for m in _messages(bus, 'report')]
    assert reports == [(one, boss), (two, boss), (boss, 'assistant')]
    ends = [e['conversation_id'] for e in bus.events() if e['type'] == 'subagent_finished']
    assert ends == [one, two, boss] and [e['names'] for e in bus.ready()] == [['boss']]

    last = model.views('boss')[-1]
    waited = next(str(m.content) for m in last if m.type == 'tool' and m.tool_call_id == 'w9')
    assert 'Wrote one.txt.' in waited and 'No member is working.' in waited
    assert sum('Wrote one.txt.' in t for t in _texts(last)) == 1
    assert 'Checked.' in _texts(last)[-1] and _texts(last)[-1].endswith(UNSENT_REPORT_TEXT)
    assert [m.text for m in assistant.subagent_pending_reports.values()] == [
        'Agent `boss` finished. Its report:\n\nSettings are redone.'
    ]
    # A lead reads; its member edits.
    assert (Path(assistant.workspace_path) / 'one.txt').exists()
    assert _agent(assistant, 'boss').apply_mode is False and _agent(assistant, 'one').apply_mode is True


async def test_the_stall_watchdog_knows_a_waiting_lead(assistant, bus, use_model) -> None:
    from valkade_backend.lang_agent.graph import _stream_is_genuinely_stalled
    from valkade_backend.lang_agent.langgraph_sse import GraphStreamState

    gate = asyncio.Event()
    use_model(
        AgentScripts(
            scripts=_team_scripts(
                boss=[AIMessage(content='', tool_calls=[_start('m1', 'one', 'x')]), AIMessage(content='.'), AIMessage(content='ok')],
                one=[(AIMessage(content='Done.'), gate)],
            )
        )
    )
    await _front(assistant, 'go')
    boss = _agent(assistant, 'boss')
    await _wait_for(lambda: boss.waiting)
    assert not _stream_is_genuinely_stalled(boss.child, GraphStreamState())
    # The front agent does not wait, so its agents are no excuse for a silent stream.
    assert _stream_is_genuinely_stalled(assistant, GraphStreamState())
    gate.set()
    await _wait_for(lambda: bus.finished('boss'))


async def test_teammates_know_and_reach_each_other_but_do_not_wake_each_other(assistant, bus, use_model) -> None:
    gate_a, gate_b = asyncio.Event(), asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts=_team_scripts(
                boss=[
                    AIMessage(content='', tool_calls=[_start('m1', 'api', 'Build the API.')]),
                    AIMessage(content='', tool_calls=[_start('m2', 'ui', 'Build the page.')]),
                    AIMessage(content='Waiting.'),
                    AIMessage(content='', tool_calls=[_tell('t1', 'api', 'Rename it to /v2.')]),
                    AIMessage(content='Waiting again.'),
                    AIMessage(content='Waiting still.'),
                    AIMessage(content='Both are built.'),
                ],
                api=[
                    (AIMessage(content='Looking', tool_calls=[_tell('t2', 'ui', 'It is /v1.')]), gate_a),
                    AIMessage(content='The API is built.'),
                    AIMessage(content='It is /v2 now.'),
                ],
                ui=[
                    (AIMessage(content='Reading', tool_calls=[_call('l1', 'list_workspace_directory')]), gate_b),
                    AIMessage(content='', tool_calls=[_tell('t3', 'api', 'Thanks, is /v1 final?')]),
                    AIMessage(content='The page is built.'),
                ],
            )
        )
    )
    await _front(assistant, 'go')
    await _wait_for(lambda: model.views('api') and model.views('ui'))
    api, ui = _agent(assistant, 'api'), _agent(assistant, 'ui')
    # The second knows the first from its prompt, the first is told; no prompt changes.
    assert '`api`: Build the API.' in str(model.views('ui')[0][0].content)
    prompt = str(model.views('api')[0][0].content)
    assert '`ui`' not in prompt

    gate_a.set()
    await _wait_for(lambda: bus.finished('api'))
    assert str(model.views('api')[1][0].content) == prompt
    assert any(t.startswith('New in your team: `ui`: Build the page.') for t in _texts(model.views('api')[1]))
    # Wait until the lead has continued it, and it has ended again, before the teammate writes.
    await _wait_for(lambda: _count(bus, api.id, 'subagent_finished') == 2)
    gate_b.set()
    await _wait_for(lambda: bus.finished('boss'), timeout=20)

    assert _texts(model.views('ui')[1])[-1] == 'Message from your teammate `api`:\nIt is /v1.'
    result = next(str(m.content) for m in model.views('ui')[2] if m.type == 'tool' and m.tool_call_id == 't3')
    assert result.startswith('`api` has ended. Your message waits until it runs again')
    # Not woken: still two runs, and the message waits for the next one.
    assert _count(bus, api.id, 'subagent_finished') == 2
    assert [m.text for m in api.mail.values()] == ['Message from your teammate `ui`:\nThanks, is /v1 final?']
    assert (ui.id, api.id) in [(m['from'], m['to']) for m in _messages(bus, 'message')]


async def test_a_lead_answers_a_question_while_the_others_work(assistant, bus, use_model) -> None:
    gate = asyncio.Event()
    model = use_model(
        AgentScripts(
            scripts=_team_scripts(
                boss=[
                    AIMessage(content='', tool_calls=[_start('m1', 'slow', 'x'), _start('m2', 'asks', 'y')]),
                    AIMessage(content='Waiting.'),
                    AIMessage(content='', tool_calls=[_tell('t1', 'asks', 'The blue one.')]),
                    *[AIMessage(content='.') for _ in range(5)],
                ],
                slow=[(AIMessage(content='Slow is done.'), gate)],
                asks=[
                    AIMessage(content='', tool_calls=[_tell('q1', 'lead', 'Which one?')]),
                    AIMessage(content='I need the answer.'),
                    AIMessage(content='Took the blue one.'),
                    AIMessage(content='Took the blue one.'),
                ],
            )
        )
    )
    await _front(assistant, 'go')
    await _wait_for(lambda: any('The blue one.' in t for v in model.views('asks') for t in _texts(v)))
    assert bus.finished('slow') is None
    gate.set()
    await _wait_for(lambda: bus.finished('boss'), timeout=20)
    assert not _agent(assistant, 'boss').mail


async def test_stopping_a_lead_stops_its_team_and_only_it_reports(assistant, bus, use_model) -> None:
    from valkade_backend.routes.chat import chat_abort
    from valkade_backend.session.schemas import AbortRequest

    hang = (AIMessage(content='Working on'), _HANG)
    model = use_model(
        AgentScripts(
            scripts=_team_scripts(
                boss=[
                    AIMessage(content='', tool_calls=[_start('m1', 'one', 'x'), _start('m2', 'two', 'y')]),
                    AIMessage(content='The plan stands.'),
                    AIMessage(content='Fine again.'),
                ],
                one=[hang],
                two=[hang],
            )
        )
    )
    await _front(assistant, 'go')
    boss = _agent(assistant, 'boss')
    await _wait_for(lambda: boss.waiting and model.views('one') and model.views('two'))
    await chat_abort(AbortRequest(session_id=boss.id))
    await _wait_for(lambda: all(bus.finished(n) for n in ('boss', 'one', 'two')))
    await asyncio.sleep(0.05)

    assert [bus.finished(n) for n in ('boss', 'one', 'two')] == ['aborted'] * 3
    [report] = _messages(bus, 'report')
    assert (report['from'], report['to']) == (boss.id, 'assistant') and 'stopped by the user' in report['text']
    assert boss.mail == {} and [e['names'] for e in bus.ready()] == [['boss']]
    # It can still go on.
    await _call_as(SID, lambda: assistant_agents.message_agent(name='boss', message='Wrap up.'))
    await _wait_for(lambda: _count(bus, boss.id, 'subagent_finished') == 2)
    assert boss.outcome == 'completed'


async def test_the_front_agents_stop_returns_the_partial_report_once(assistant, bus, use_model) -> None:
    model = use_model(
        AgentScripts(
            scripts={
                'parent': [
                    AIMessage(content='', tool_calls=[_start('s1', 'fix', 'x')]),
                    AIMessage(content='Started.'),
                    AIMessage(content='', tool_calls=[_call('x1', 'stop_agent', name='FIX')]),
                    AIMessage(content='Stopped.'),
                ],
                'fix': [(AIMessage(content='Halfway through'), _HANG)],
            }
        )
    )
    await _front(assistant, 'go')
    await _wait_for(lambda: bus.started('fix') and 'Halfway' in bus.child_text('fix'))
    await _front(assistant, 'stop', umid='u2')
    result = _tool_result(model, 'x1')
    assert result.startswith('Agent `fix` was stopped by the assistant before it finished.') and 'Halfway' in result
    assert assistant.subagent_pending_reports == {} and len(_messages(bus, 'report')) == 1


async def test_a_member_whose_lead_is_gone_reports_to_the_assistant(assistant, bus, use_model) -> None:
    model = use_model(
        AgentScripts(
            scripts=_team_scripts(
                boss=[AIMessage(content='', tool_calls=[_start('m1', 'one', 'x')]), AIMessage(content='.'), AIMessage(content='ok')],
                one=[
                    AIMessage(content='Done.'),
                    AIMessage(content='', tool_calls=[_tell('q1', 'lead', 'Is that right?')]),
                    AIMessage(content='Done again.'),
                ],
            )
        )
    )
    await _front(assistant, 'go')
    await _wait_for(lambda: bus.finished('boss'))
    one = _agent(assistant, 'one')
    out = await _call_as(SID, lambda: assistant_agents.message_agent(name='one', message='One more thing.'))
    assert 'It reports to you again' in out
    await _wait_for(lambda: _count(bus, one.id, 'subagent_finished') == 2)
    assert [(m['kind'], m['to']) for m in _messages(bus) if m['from'] == one.id][-2:] == [
        ('message', 'assistant'),
        ('report', 'assistant'),
    ]
    assert 'Your lead has ended, so your message went to the assistant.' in _tool_result(model, 'q1', 'one')
    assert _agent(assistant, 'boss').mail == {}


async def test_who_may_write_to_whom(assistant, bus, use_model) -> None:
    hang = [(AIMessage(content='Working on'), _HANG)]
    use_model(AgentScripts(scripts={'boss': list(hang), 'one': list(hang), 'solo': list(hang)}))
    assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)

    def tell(sid: str, name: str) -> Any:
        return _call_as(sid, lambda: assistant_agents.message_agent(name=name, message='hi'))

    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='boss', team=True))
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='solo'))
    boss, solo = _agent(assistant, 'boss'), _agent(assistant, 'solo')
    await _call_as(boss.id, lambda: assistant_agents.start_agent(task='t', name='one'))
    one = _agent(assistant, 'one')
    for sid, name in ((solo.id, 'boss'), (boss.id, 'solo'), (one.id, 'solo'), (one.id, 'assistant'), (SID, 'nobody')):
        assert (await tell(sid, name)).startswith('Tool error:'), name
    for sid, name in ((solo.id, 'assistant'), (boss.id, 'assistant'), (boss.id, 'one'), (one.id, 'lead'), (SID, 'one')):
        assert (await tell(sid, name)).startswith('Sent'), name
    assert '`solo`' not in await _call_as(boss.id, assistant_agents.list_agents)
    assert (await _call_as(solo.id, lambda: assistant_agents.start_agent(task='t', name='x'))).startswith('Tool error:')
    await subagents.stop_subagents(assistant)


async def test_only_the_latest_ended_agents_are_kept_and_an_idle_assistant_keeps_its_session(
    assistant, bus, use_model, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    from valkade_backend.session.checkpointing import get_graph_checkpointer

    monkeypatch.setattr(assistant_agents, 'KEEP_ENDED', 1)
    use_model(AgentScripts(scripts={n: [AIMessage(content='ok')] for n in ('a', 'b', 'c')}))
    _switch(assistant, tmp_path / 'site')
    assistant_agents.begin_front_turn(assistant, project=assistant.front_project, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='a'))
    await _wait_for(lambda: bus.finished('a'))
    a = _agent(assistant, 'a')
    _switch(assistant, tmp_path / 'app')
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='b'))
    await _wait_for(lambda: a.id not in state.sessions and a.workspace_host not in state.sessions)
    assert [agent.name for agent in assistant.assistant_agents.values()] == ['b']
    assert subagents.is_subagent_session_id(a.id)
    assert await get_graph_checkpointer().aget_tuple({'configurable': {'thread_id': f'{a.id}:single:apply'}}) is None

    # The project's language servers hear of changes the watcher sees while the assistant is in it.
    from valkade_backend.routes import session as session_routes
    from valkade_backend.session.schemas import ClearRequest, WorkspaceContextRequest

    told: list[str] = []
    monkeypatch.setattr(session_routes, '_forward_disk_changes_to_lsp', lambda sid, *_a: told.append(sid))
    await session_routes.set_workspace_context(
        WorkspaceContextRequest(
            session_id=SID,
            workspace_path=assistant.workspace_path,
            workspace_id='w-app',
            workspace_file_changes={'paths': ['a.py'], 'kinds': ['change']},
            skip_env_bootstrap=True,
        )
    )
    assert told == [SID, _agent(assistant, 'b').workspace_host]

    # The session cannot be dropped for being idle, nor the project its agent is in.
    assistant.subagent_pending_reports.clear()
    b = _agent(assistant, 'b')
    for sess in state.sessions.values():
        sess.last_touched = 1.0
    assert state.prune_idle_sessions() == []
    # Electron deletes one agent's conversation: only that agent goes.
    monkeypatch.setattr(assistant_agents, 'KEEP_ENDED', 9)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='t', name='c'))
    c = _agent(assistant, 'c')
    await session_routes.dispose_session(ClearRequest(session_id=c.id))
    assert [agent.name for agent in assistant.assistant_agents.values()] == ['b'] and c.id not in state.sessions
    await subagents.stop_all_subagents()
    assert assistant.assistant_agents == {} and b.id not in state.sessions and b.workspace_host not in state.sessions


# ---------------------------------------------------------------------------
# Claude Code: the bridge and Electron-hosted agents
# ---------------------------------------------------------------------------


@pytest.fixture()
def claude(settings):
    conn = _connection('cli', 'claude-cli', model='claude-opus', reasoning_effort='high')
    settings.connections = [conn]
    settings.active_connection_id = 'cli'
    return conn


def _runs(bus: BusTap, child_id: str) -> list[dict[str, Any]]:
    return [e for e in bus.of(child_id) if e['type'] == 'subagent_claude_cli_run']


def _live_messages(bus: BusTap, child_id: str) -> list[dict[str, Any]]:
    return [e for e in bus.of(child_id) if e['type'] == 'subagent_claude_cli_message']


async def _bridge(method: str, headers: dict[str, str], **params: Any) -> dict[str, Any]:
    import httpx

    from valkade_backend.main import app

    transport = httpx.ASGITransport(app=app)
    async with httpx.AsyncClient(transport=transport, base_url='http://t') as client:
        if method.startswith('/'):
            return (await client.post(method, json=params)).json()
        body = {'jsonrpc': '2.0', 'id': 1, 'method': method, 'params': params}
        return (await client.post('/claude-bridge/mcp', headers=headers, json=body)).json()['result']


_FRONT = {'X-Valkade-Session-Id': SID, 'X-Valkade-Front-Agent': '1', 'X-Valkade-Apply-Mode': '1', 'X-Valkade-Subagent-Tools': '0'}


def _child_headers(agent: Agent) -> dict[str, str]:
    return {
        'X-Valkade-Session-Id': agent.id,
        'X-Valkade-Subagent': '1',
        'X-Valkade-Apply-Mode': '1' if agent.apply_mode else '0',
    }


async def _bridge_call(headers: dict[str, str], tool: str, **arguments: Any) -> str:
    result = await _bridge('tools/call', headers, name=tool, arguments=arguments)
    return result['content'][0]['text']


async def test_bridge_front_turn_tools_prompt_and_agents_on_the_users_settings(assistant, claude, settings, bus) -> None:
    async def names(headers: dict[str, str]) -> set[str]:
        return {t['name'] for t in (await _bridge('tools/list', headers))['tools']}

    begun = await _bridge(
        '/claude-bridge/turn/begin', {}, session_id=SID, front_agent=True, project=assistant.front_project,
        workspace_id='w-app', workspace_root=assistant.workspace_path, user_text='  do both  ', user_message_id='u7',
    )
    assert begun['front_agent'] is True
    assert '`mcp__valkade__start_agent`' in begun['agent_prompt'] and 'now `app`' in begun['agent_prompt']
    front = await names(_FRONT)
    assert front & (ALL_AGENT_TOOLS | {'spawn_subagent', 'propose_theme', 'lsp_rename_symbol'}) == FRONT_TOOLS

    headers = {**_FRONT, 'X-Valkade-Model': 'claude-sonnet', 'X-Valkade-Effort': 'medium'}
    assert 'Started lead `boss`' in await _bridge_call(headers, 'start_agent', task='Big job.', name='boss', team=True)
    boss = _agent(assistant, 'boss')
    await _wait_for(lambda: _runs(bus, boss.id))
    [run] = _runs(bus, boss.id)
    assert (run['model'], run['effort'], run['apply_mode'], run['resume']) == ('claude-sonnet', 'medium', False, False)
    assert run['task'] == bus.of(boss.id)[0]['task'] == "Big job.\n\nThe user's latest message, word for word:\ndo both"
    assert run['agent_kind'] == 'lead' and '**You are `boss`, the lead of a team.**' in run['agent_prompt']

    # A child's kind comes from its session, whatever its headers say.
    lead_tools = await names({**_child_headers(boss), 'X-Valkade-Apply-Mode': '1'})
    assert ALL_AGENT_TOOLS <= lead_tools and 'lsp_rename_symbol' not in lead_tools
    settings.subagents = dataclasses.replace(
        settings.subagents,
        roles=[RuntimeSubagentRole(id='r', name='writer', tool_groups=frozenset({'edit'}), instructions='Be brief.')],
    )
    await _bridge_call(_child_headers(boss), 'start_agent', task='Part.', name='one', role='writer')
    one = _agent(assistant, 'one')
    await _wait_for(lambda: _runs(bus, one.id))
    [run] = _runs(bus, one.id)
    # Edits although its lead cannot, on the lead's model; its role comes on its own.
    assert (run['model'], run['apply_mode'], run['role']['name']) == ('claude-sonnet', True, 'writer')
    assert 'Be brief.' not in run['agent_prompt'] and 'your lead, `boss`' in run['agent_prompt']
    member_tools = await names({**_child_headers(one), 'X-Valkade-Allowed-Tool-Groups': 'edit'})
    assert member_tools == {'message_agent', 'list_agents', 'lsp_rename_symbol'}

    settings.subagents = RuntimeSubagentsConfig(enabled=False)
    begun = await _bridge('/claude-bridge/turn/begin', {}, session_id=SID, front_agent=True, project=None)
    assert begun == {'ok': True, 'front_agent': False, 'agent_prompt': ''}
    assert not ALL_AGENT_TOOLS & await names(_FRONT)


async def _claude_agent(assistant: SessionState, bus: BusTap, name: str = 'fix', **options: Any) -> Agent:
    if not assistant.front_agent:
        assistant_agents.begin_front_turn(assistant, project=None, connection=None, user_text=None)
    await _call_as(SID, lambda: assistant_agents.start_agent(task='Fix it.', name=name, **options))
    agent = _agent(assistant, name)
    await _wait_for(lambda: _runs(bus, agent.id))
    return agent


async def test_messages_to_claude_code_go_to_its_process_or_to_its_next_run(assistant, claude, bus) -> None:
    fix = await _claude_agent(assistant, bus)

    def tell(message: str) -> Any:
        return _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message=message))

    await tell('One.')
    await tell('Two.')
    one, two = _live_messages(bus, fix.id)
    assert one['text'] == 'Message from the assistant:\nOne.'
    assert [m['message_id'] for m in _messages(bus, 'message')] == [one['message_id'], two['message_id']]
    # The process ended before it could take the second: the same run goes on with it, once.
    assert (await _bridge('/subagents/claude-cli/undelivered', {}, conversation_id=fix.id, message_id=two['message_id']))['ok']
    assert not (await _bridge('/subagents/claude-cli/undelivered', {}, conversation_id=fix.id, message_id='nope'))['ok']
    assert len(_live_messages(bus, fix.id)) == 2
    subagents.complete_claude_cli_subagent(fix.id, final_text='Did one.')
    await _wait_for(lambda: len(_runs(bus, fix.id)) == 2)
    again = _runs(bus, fix.id)[1]
    assert again['resume'] is True
    assert again['task'] == f'Message from the assistant:\nTwo.\n\n{UNSENT_REPORT_TEXT}'
    assert bus.finished('fix') is None

    # Handed back after the run is over: it runs again.
    await tell('Three.')
    three = _live_messages(bus, fix.id)[-1]
    subagents.complete_claude_cli_subagent(fix.id, final_text='Did one and two.')
    await _wait_for(lambda: bus.finished('fix') == 'completed')
    assert assistant_agents.return_undelivered(fix.id, three['message_id'])
    await _wait_for(lambda: len(_runs(bus, fix.id)) == 3)
    assert _runs(bus, fix.id)[2]['task'] == 'Message from the assistant:\nThree.'
    subagents.complete_claude_cli_subagent(fix.id, final_text='Did three.')
    await _wait_for(lambda: _count(bus, fix.id, 'subagent_finished') == 2)
    assert _count(bus, fix.id, 'subagent_continued') == 1 and len(_messages(bus, 'message')) == 3


async def test_interrupting_claude_code_ends_its_process_and_resumes_its_session(assistant, claude, bus) -> None:
    fix = await _claude_agent(assistant, bus)

    def tell(message: str, **options: Any) -> Any:
        return _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message=message, **options))

    await tell('Also this.')
    [unread] = _live_messages(bus, fix.id)
    await tell('No, that.', interrupt=True)
    # It does not go to the process that is being ended.
    assert len(_live_messages(bus, fix.id)) == 1 and _count(bus, fix.id, 'subagent_claude_cli_abort') == 1
    assert _interrupts(bus, fix) == ['told']
    assistant_agents.return_undelivered(fix.id, unread['message_id'])
    subagents.complete_claude_cli_subagent(fix.id, outcome='aborted', partial_text='Halfway')
    await _wait_for(lambda: len(_runs(bus, fix.id)) == 2)
    again = _runs(bus, fix.id)[1]
    assert again['resume'] is True and 'You were interrupted in the middle of a step' in again['task']
    assert 'Also this.' in again['task'] and 'No, that.' in again['task']
    assert _interrupts(bus, fix) == ['told', 'through'] and bus.finished('fix') is None
    subagents.complete_claude_cli_subagent(fix.id, final_text='Did that.')
    await _wait_for(lambda: bus.finished('fix') == 'completed')
    assert [m['text'] for m in _messages(bus, 'report')] == ['Did that.']


async def test_what_interrupts_a_waiting_claude_code_lead_is_not_lost_in_the_ended_call(assistant, claude, bus) -> None:
    boss = await _claude_agent(assistant, bus, 'boss', team=True)
    await _call_as(boss.id, lambda: assistant_agents.start_agent(task='part', name='one'))
    await _wait_for(lambda: _runs(bus, _agent(assistant, 'one').id))
    # The lead is in a step, and only then asks to wait: the message is for the process that comes next.
    await _call_as(SID, lambda: assistant_agents.message_agent(name='boss', message='Other plan.', interrupt=True))
    text = await asyncio.wait_for(_bridge_call(_child_headers(boss), 'wait_for_agents'), timeout=5)
    assert text == 'You are being interrupted.'
    subagents.complete_claude_cli_subagent(boss.id, outcome='aborted', partial_text='x')
    await _wait_for(lambda: len(_runs(bus, boss.id)) == 2)
    assert 'Other plan.' in _runs(bus, boss.id)[1]['task']
    assert bus.finished('one') is None and not _count(bus, _agent(assistant, 'one').id, 'subagent_claude_cli_abort')


async def test_a_claude_code_agent_that_never_answered_starts_over_with_its_task(assistant, claude, bus) -> None:
    fix = await _claude_agent(assistant, bus)
    subagents.complete_claude_cli_subagent(fix.id, outcome='error', error_detail='not logged in')
    await _wait_for(lambda: bus.finished('fix') == 'error')
    assert 'Agent `fix` failed (not logged in).' in _messages(bus, 'report')[0]['text']
    await _call_as(SID, lambda: assistant_agents.message_agent(name='fix', message='Now.'))
    await _wait_for(lambda: len(_runs(bus, fix.id)) == 2)
    run = _runs(bus, fix.id)[1]
    assert run['resume'] is False and run['task'].startswith('Fix it.\n\n') and run['task'].endswith('Now.')


async def test_a_claude_code_lead_is_resumed_until_its_team_is_done(assistant, claude, settings, bus) -> None:
    settings.subagents = RuntimeSubagentsConfig(cloud_concurrency=1)
    boss = await _claude_agent(assistant, bus, 'boss', team=True)
    for name in ('one', 'two', 'three'):
        await _call_as(boss.id, lambda n=name: assistant_agents.start_agent(task=f'part {n}', name=n))
    one, two, three = (_agent(assistant, n) for n in ('one', 'two', 'three'))
    # Waiting in a call gives the only slot away, and the first report comes back from it.
    waiting = asyncio.create_task(_bridge_call(_child_headers(boss), 'wait_for_agents'))
    await _wait_for(lambda: _runs(bus, one.id))
    assert not _runs(bus, two.id)
    subagents.complete_claude_cli_subagent(one.id, final_text='One is done.')
    text = await asyncio.wait_for(waiting, timeout=5)
    assert 'One is done.' in text and 'Still working: `two`, `three`' in text and not _live_messages(bus, boss.id)

    # A report that comes while its process works goes straight in.
    await _wait_for(lambda: _runs(bus, two.id))
    subagents.complete_claude_cli_subagent(two.id, final_text='Two is done.')
    await _wait_for(lambda: _live_messages(bus, boss.id))
    [live] = _live_messages(bus, boss.id)
    assert 'Two is done.' in live['text']

    # Its turn ends while a member works: it is not finished, and the last report resumes it.
    subagents.complete_claude_cli_subagent(boss.id, final_text='Waiting for three.')
    await _wait_for(lambda: _runs(bus, three.id))
    await asyncio.sleep(0.05)
    assert bus.finished('boss') is None and len(_runs(bus, boss.id)) == 1
    subagents.complete_claude_cli_subagent(three.id, final_text='Three is done.')
    await _wait_for(lambda: len(_runs(bus, boss.id)) == 2)
    resumed = _runs(bus, boss.id)[1]
    assert resumed['resume'] is True and 'Three is done.' in resumed['task'] and 'One is done.' not in resumed['task']
    subagents.complete_claude_cli_subagent(boss.id, final_text='All three are done.')
    await _wait_for(lambda: bus.finished('boss') == 'completed')
    assert _count(bus, boss.id, 'subagent_continued') == 0 and _count(bus, boss.id, 'subagent_finished') == 1
    assert 'All three are done.' in _messages(bus, 'report')[-1]['text']


async def test_stopping_a_claude_code_lead_aborts_the_processes_of_its_team(assistant, claude, bus) -> None:
    boss = await _claude_agent(assistant, bus, 'boss', team=True)
    await _call_as(boss.id, lambda: assistant_agents.start_agent(task='part', name='one'))
    one = _agent(assistant, 'one')
    await _wait_for(lambda: _runs(bus, one.id))
    subagents.complete_claude_cli_subagent(boss.id, final_text='Waiting.')
    await asyncio.sleep(0.05)
    await subagents.abort_subagent(boss.id)
    assert _count(bus, one.id, 'subagent_claude_cli_abort') == 1
    subagents.complete_claude_cli_subagent(one.id, outcome='aborted')
    await _wait_for(lambda: bus.finished('one') and bus.finished('boss'))
    assert (bus.finished('boss'), [m['from'] for m in _messages(bus, 'report')]) == ('aborted', [boss.id])
