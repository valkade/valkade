"""A turn that takes over after turns the Claude Code app answered knows them (``/load`` + the next turn)."""

from __future__ import annotations

from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from typing import Any
from unittest.mock import patch

import pytest
import pytest_asyncio
from langchain.agents import create_agent
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import AIMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_core.tools import tool

from valkade_backend.composer import stream_agent_reply
from valkade_backend.llm.messages import is_user_turn, stringify_content
from valkade_backend.routes.session import load_session
from valkade_backend.session import checkpointing as ck
from valkade_backend.session import state
from valkade_backend.session.schemas import LoadRequest
from valkade_backend.session.user_events import queue_user_event_note

pytestmark = pytest.mark.asyncio(loop_scope='function')

SID = 'handoff'


@tool
def look() -> str:
    """Look."""
    return 'the secret is 42'


class _Model(BaseChatModel):
    """Answers with ``replies`` in order and records what it was sent; without any, the call fails."""

    replies: list[Any] = []
    seen: list[list[Any]] = []

    @property
    def _llm_type(self) -> str:
        return 'recorder'

    def bind_tools(self, tools: Any, **_kwargs: Any) -> _Model:
        return self

    def _generate(self, messages: list[Any], *_args: Any, **_kwargs: Any) -> ChatResult:
        self.seen.append(list(messages))
        if not self.replies:
            raise RuntimeError('the server went away')
        reply = self.replies.pop(0)
        message = AIMessage(content=reply) if isinstance(reply, str) else reply
        return ChatResult(generations=[ChatGeneration(message=message)])


@contextmanager
def model(*replies: AIMessage | str) -> Iterator[_Model]:
    llm = _Model(replies=list(replies), seen=[])

    def builder(chat: Any, _sess: Any, _mode: bool, _extra: Any) -> Any:
        return create_agent(chat, [look], system_prompt='sys', name='t', checkpointer=ck.get_graph_checkpointer())

    with (
        patch('valkade_backend.composer.build_llm', return_value=llm),
        patch('valkade_backend.lang_agent.graph.build_llm', return_value=llm),
        patch('valkade_backend.lang_agent.graph._chat_outer_graph_builder', builder),
    ):
        yield llm


async def turn(text: str, **kwargs: Any) -> list[str]:
    return [line async for line in stream_agent_reply(SID, text, **kwargs)]


async def load(*rows: tuple[str, str], **kwargs: Any) -> dict[str, Any]:
    messages = [{'role': 'user', 'message': t} if r == 'user' else {'role': r, 'content': t} for r, t in rows]
    return await load_session(
        LoadRequest(session_id=SID, messages=messages, keep_matching_checkpoint=True, turn_follows=True, **kwargs)
    )


def shown(messages: list[Any]) -> list[tuple[str, str]]:
    """What the model was sent, without the system prompt and the live-settings line of a turn."""
    out = []
    for m in messages[1:]:
        text = stringify_content(m.content)
        out.append((m.type, text.partition('\n\n')[2] if text.startswith('**Session truth') else text))
    return out


LOOKED = AIMessage(content='', tool_calls=[{'name': 'look', 'args': {}, 'id': 'c1'}])
ONE = [('user', 'one'), ('assistant', 'reply one')]
TWO = [('user', 'two'), ('assistant', 'reply two')]


@pytest_asyncio.fixture(autouse=True, loop_scope='function')
async def _session(monkeypatch: pytest.MonkeyPatch, tmp_path) -> AsyncIterator[None]:
    monkeypatch.setenv('CLARA_CHECKPOINT_DB', str(tmp_path / 'handoff.sqlite'))
    state.sessions.pop(SID, None)
    await ck.init_graph_checkpointing()
    yield
    await ck.shutdown_graph_checkpointing()
    state.sessions.pop(SID, None)


async def test_missed_exchanges_are_appended_to_the_kept_thread() -> None:
    with model(LOOKED, 'reply one', 'reply three', 'reply four') as llm:
        await turn('one')
        result = await load(*ONE, *TWO)
        assert result['kept_checkpoint'] is True
        await turn('three')

        said = shown(llm.seen[-1])
        assert ('tool', 'the secret is 42') in said
        note = next(i for i, (_kind, text) in enumerate(said) if text.startswith('[Harness note.]'))
        assert said[note + 1 :] == [('human', 'two'), ('ai', 'reply two'), ('human', 'three')]
        assert [stringify_content(m.content)[:20] for m in llm.seen[-1] if is_user_turn(m)][1] == 'two'

        # They are part of the thread now: the next turn does not add them again.
        await turn('four')
        assert [text for _kind, text in shown(llm.seen[-1])].count('reply two') == 1
        everything = [*ONE, *TWO, ('user', 'three'), ('assistant', 'reply three'), ('user', 'four'), ('assistant', 'x')]
        assert (await load(*everything))['kept_checkpoint'] is True
        assert state.sessions[SID].missed_history == []


async def test_it_still_holds_after_a_restart_in_between() -> None:
    with model(LOOKED, 'reply one', 'reply three') as llm:
        await turn('one')
        state.sessions.pop(SID)
        await ck.shutdown_graph_checkpointing()
        await ck.init_graph_checkpointing()
        # Opening the conversation loads it once, and the turn after it again.
        await load(*ONE, *TWO)
        await load(*ONE, *TWO)
        await turn('three')
        said = shown(llm.seen[-1])
        assert ('tool', 'the secret is 42') in said
        assert [text for _kind, text in said].count('reply two') == 1


async def test_a_thread_that_does_not_open_the_conversation_is_rebuilt_from_text() -> None:
    with model(LOOKED, 'reply one', 'reply three') as llm:
        await turn('one')
        assert 'kept_checkpoint' not in await load(('user', 'edited'), ('assistant', 'reply'), *TWO)
        await turn('three')
        assert shown(llm.seen[-1]) == [
            ('human', 'edited'),
            ('ai', 'reply'),
            ('human', 'two'),
            ('ai', 'reply two'),
            ('human', 'three'),
        ]


async def test_a_failed_turn_after_the_handoff_loses_nothing() -> None:
    with model('reply one'):
        await turn('one')
    await load(*ONE, *TWO)
    with model():
        await turn('three')
    failed = [('user', 'three'), ('assistant', '[This reply failed before it finished]')]
    await load(*ONE, *TWO, *failed)
    with model('reply four') as llm:
        await turn('four')
        assert [text for _kind, text in shown(llm.seen[-1])] == [
            text for _role, text in [*ONE, *TWO, *failed, ('user', 'four')]
        ]


async def test_the_other_editor_mode_gets_the_whole_text_and_no_leftovers() -> None:
    with model('reply one', 'reply three', 'reply four') as llm:
        await turn('one')
        await load(*ONE, *TWO)
        await turn('three', apply_mode=False)
        assert [text for _kind, text in shown(llm.seen[-1])] == ['one', 'reply one', 'two', 'reply two', 'three']
        await turn('four', apply_mode=False)
        assert [text for _kind, text in shown(llm.seen[-1])].count('two') == 1


async def test_notes_that_wait_come_before_what_was_said_since() -> None:
    with model('reply one', 'reply three') as llm:
        await turn('one')
        queue_user_event_note(state.sessions[SID], 'the user closed a terminal')
        await load(*ONE, *TWO)
        await turn('three', workspace_notes=['a file was reset'])
        texts = [text for _kind, text in shown(llm.seen[-1])]
        order = [texts.index(t) for t in ('reply one', 'the user closed a terminal', 'two', 'a file was reset', 'three')]
        assert order == sorted(order)


async def test_a_turn_on_subagent_reports_does_not_cost_the_thread() -> None:
    """Python keeps the reports as the user row, the saved chat a marker: the same turn all the same."""
    with model(LOOKED, 'reply one', 'took them in') as llm:
        await turn('one')
        await turn('', continue_with_subagent_results=True)
        marker = {'role': 'user', 'message': 'Results from sub-agents: Scout', 'subagentResults': True}
        rows = [
            {'role': 'user', 'message': 'one'},
            {'role': 'assistant', 'content': 'reply one'},
            marker,
            {'role': 'assistant', 'content': 'took them in'},
        ]
        result = await load_session(LoadRequest(session_id=SID, messages=rows, keep_matching_checkpoint=True))
        assert result['kept_checkpoint'] is True
        assert len(llm.seen) == 3


async def test_results_ready_is_not_announced_when_a_turn_follows(monkeypatch: pytest.MonkeyPatch) -> None:
    announced: list[str] = []
    monkeypatch.setattr('valkade_backend.routes.session.maybe_publish_results_ready', announced.append)
    await load(*ONE)
    assert announced == []
    await load_session(LoadRequest(session_id=SID, messages=[]))
    assert announced == [SID]


async def test_waiting_notes_survive_when_nothing_was_missed() -> None:
    """After Stop the conversation is loaded again; the next turn still hears that it was interrupted."""
    with model('reply one', 'reply two') as llm:
        await turn('one')
        queue_user_event_note(state.sessions[SID], 'your reply was interrupted')
        assert (await load(*ONE))['kept_checkpoint'] is True
        await turn('two')
        assert [text for _kind, text in shown(llm.seen[-1])] == ['one', 'reply one', 'your reply was interrupted', 'two']
