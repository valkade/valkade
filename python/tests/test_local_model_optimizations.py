"""Regression guards for local-model prompt & tool schema optimizations."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace

import pytest
from langchain_core.utils.function_calling import convert_to_openai_tool

import valkade_backend.context_packs  # noqa: F401
from valkade_backend.context_packs.activation import activate_pack, maybe_activate_for_tool
from valkade_backend.domain import RuntimeConnection, RuntimeSubagentRole, SessionState
from valkade_backend.hitl.tool_registry import worker_tools_and_map
from valkade_backend.llm.messages import build_system_prompt, outer_turn_authority_preamble
from valkade_backend.llm.model_tuning import qwen_vision_prompt_suffix
from valkade_backend.middleware.context_pack_activation_middleware import _filter_request_tools
from valkade_backend.session.state import (
    current_session_id,
    current_stream_apply_mode,
    get_session,
    runtime_config,
)
from valkade_backend.theme.propose_theme import propose_theme_tool
from valkade_backend.tools.edit import write_workspace_file
from valkade_backend.tools.java_bootstrap import java_bootstrap_project
from valkade_backend.tools.lsp_tools import (
    LSP_NAVIGATE_NAME,
    lsp_call_hierarchy,
    lsp_find_implementations,
    lsp_navigate,
    lsp_type_hierarchy,
)
from valkade_backend.tools.run_command import (
    BACKGROUND_COMMAND_NAME,
    background_command_tool,
    run_command_tool,
    wait_for_command_tool,
)
from valkade_backend.tools.subagent_control import wait_for_subagents_tool
from valkade_backend.tools.tool_conventions import describe
from valkade_backend.tools.workspace import read_workspace_file, search_workspace


def test_describe_preserves_numeric_ranges_and_ellipses() -> None:
    out = describe(
        'Control video',
        shape='frames (-300..300), rate (0.25..4.0), volume (0..1)',
        verify='browser_screenshot(ref=...)',
    )
    assert '-300..300' in out
    assert '0.25..4.0' in out
    assert '0..1' in out
    assert 'ref=...' in out


def test_no_anyof_in_any_bound_tool_schema(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime_config.tools, 'allow_web_access', True)
    monkeypatch.setattr(runtime_config.tools, 'allow_browser_control', True)
    tools, _ = worker_tools_and_map(True, session=None, include_subagent_tool=True)
    offenders: list[str] = []
    for t in tools:
        schema = convert_to_openai_tool(t)
        if '"anyOf"' in json.dumps(schema):
            offenders.append(t.name)
    assert offenders == [], f'Tools emitting anyOf: {offenders}'


def test_read_search_edit_tools_omit_encoding_and_newline_params() -> None:
    tools, by_name = worker_tools_and_map(True, session=None, include_subagent_tool=False)
    assert tools
    for name in (
        'read_workspace_file',
        'search_workspace',
        'lsp_get_diagnostics',
        'write_workspace_file',
        'replace_workspace_lines',
        'replace_workspace_snippet',
    ):
        props = convert_to_openai_tool(by_name[name])['function']['parameters']['properties']
        assert 'encoding' not in props, name
        assert 'newline' not in props, name


def test_consolidated_tools_replace_multi_tool_families() -> None:
    tools, by_name = worker_tools_and_map(True, session=None, include_subagent_tool=False)
    names = {t.name for t in tools}
    assert BACKGROUND_COMMAND_NAME in names
    assert {'wait_for_command', 'kill_background_command', 'list_background_commands'}.isdisjoint(names)
    assert LSP_NAVIGATE_NAME in names
    assert {'lsp_find_implementations', 'lsp_call_hierarchy', 'lsp_type_hierarchy'}.isdisjoint(names)
    # JSON enum present on both consolidated tools.
    bg_action = convert_to_openai_tool(by_name[BACKGROUND_COMMAND_NAME])['function']['parameters']['properties']['action']
    assert bg_action.get('enum') == ['wait', 'kill', 'list']
    lsp_action = convert_to_openai_tool(by_name[LSP_NAVIGATE_NAME])['function']['parameters']['properties']['action']
    assert lsp_action.get('enum') == ['implementations', 'callers', 'callees', 'supertypes', 'subtypes']


def test_deferred_tools_hidden_until_context_pack_activated(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime_config.tools, 'allow_browser_control', True)
    sid = 'test-deferred-pack-tools'
    token = current_session_id.set(sid)
    try:
        session = get_session(sid)
        session.workspace_path = '/tmp/ws'
        session.activated_context_packs.clear()
        tools, _ = worker_tools_and_map(True, session=session, include_subagent_tool=False)
        req = SimpleNamespace(tools=tools, override=lambda **kw: SimpleNamespace(tools=kw['tools']))

        hidden_initial = {t.name for t in _filter_request_tools(req).tools}
        for deferred_name in (
            'propose_theme',
            'structured_overview',
            'search_structured',
            'read_structured_section',
            'java_bootstrap_project',
            'browser_video_state',
            'browser_video_overlays',
            'browser_video_control',
        ):
            assert deferred_name not in hidden_initial

        out = activate_pack(session, 'theme')
        assert 'Unlocked tools (now callable): `propose_theme`' in out
        after_theme = {t.name for t in _filter_request_tools(req).tools}
        assert 'propose_theme' in after_theme
        assert 'java_bootstrap_project' not in after_theme

        activate_pack(session, 'json')
        after_json = {t.name for t in _filter_request_tools(req).tools}
        assert {'structured_overview', 'search_structured', 'read_structured_section'} <= after_json

        activate_pack(session, 'browser_video')
        after_video = {t.name for t in _filter_request_tools(req).tools}
        assert {'browser_video_state', 'browser_video_overlays', 'browser_video_control'} <= after_video
    finally:
        current_session_id.reset(token)


def test_capability_gating_hides_unavailable_tools(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr('valkade_backend.tools.workspace_image._server_reports_no_vision', lambda: True)
    monkeypatch.setattr(
        'valkade_backend.workspace_index.embeddings_factory.embeddings_available',
        lambda _conn: (False, 'no embeddings'),
    )
    monkeypatch.setattr('valkade_backend.tools.user_terminals.has_active_user_pty_terminals', lambda _ws='': False)

    session_no_ws = SessionState(workspace_path='')
    names = {t.name for t in worker_tools_and_map(True, session=session_no_ws)[0]}
    assert 'read_workspace_image' not in names
    assert 'retrieve_workspace_semantic' not in names
    assert 'check_user_terminals' not in names
    assert 'lsp_get_diagnostics' not in names
    assert 'lsp_rename_symbol' not in names


def test_turn_preamble_is_compact_and_preserves_prefix() -> None:
    session = SessionState(workspace_path='/tmp/ws')
    preamble = outer_turn_authority_preamble(session, apply_mode=True)
    assert preamble.startswith('**Session truth')
    assert len(preamble) < 100
    assert '\n\n' not in preamble
    assert preamble.endswith('\n')


@pytest.mark.asyncio
async def test_background_command_list_and_unknown_id() -> None:
    sid = 'test-bg-cmd-consolidated'
    token = current_session_id.set(sid)
    try:
        get_session(sid)
        assert 'No background commands' in await background_command_tool.ainvoke({'action': 'list'})
        assert 'Tool error' in await background_command_tool.ainvoke({'action': 'wait', 'command_id': 'missing'})
        assert 'Tool error' in await background_command_tool.ainvoke({'action': 'kill', 'command_id': 'missing'})
    finally:
        current_session_id.reset(token)


def test_lsp_navigate_rejects_bad_action_via_schema() -> None:
    with pytest.raises(ValueError):
        lsp_navigate.invoke({'action': 'bogus', 'relative_path': 'a.py', 'line': 1, 'character': 1})


@pytest.mark.asyncio
async def test_propose_theme_accepts_json_string_without_anyof() -> None:
    schema = convert_to_openai_tool(propose_theme_tool)
    assert '"anyOf"' not in json.dumps(schema)

    sid = 'test-propose-theme-json-str'
    token = current_session_id.set(sid)
    session = get_session(sid)
    queue: asyncio.Queue = asyncio.Queue()
    session.planning_nested_events_q = queue
    try:
        out = await propose_theme_tool.ainvoke(
            {'theme': json.dumps({'name': 'Ocean String', 'mode': 'dark', 'tokens': {'--t-primary': '#00aaff'}})}
        )
    finally:
        session.planning_nested_events_q = None
        current_session_id.reset(token)

    assert 'Proposed theme "Ocean String"' in out
    _tag, ev = queue.get_nowait()
    assert ev['data']['theme']['name'] == 'Ocean String'


@pytest.mark.asyncio
async def test_tools_accept_explicit_null_for_optional_params() -> None:
    from valkade_backend.tools import browser_tools as bt

    sid = 'test-null-optional-params'
    token = current_session_id.set(sid)
    try:
        get_session(sid)
        assert isinstance(await bt.browser_press_key_tool.ainvoke({'key': 'Escape', 'modifiers': None}), str)
        assert isinstance(await bt.browser_video_state_tool.ainvoke({'video_index': None}), str)
        assert isinstance(await bt.browser_video_overlays_tool.ainvoke({'video_index': None}), str)
        assert isinstance(
            await bt.browser_video_control_tool.ainvoke(
                {'action': 'seek', 'time_seconds': 5, 'delta_seconds': None, 'video_index': None}
            ),
            str,
        )
        assert isinstance(
            await bt.browser_video_control_tool.ainvoke({'action': 'step_frame', 'frames': None}),
            str,
        )
        assert isinstance(
            await bt.browser_video_control_tool.ainvoke(
                {'action': 'captions', 'captions_mode': 'showing', 'captions_track': None}
            ),
            str,
        )
        assert isinstance(
            java_bootstrap_project.invoke({'build_tool': 'maven', 'main_class': 'app.Main', 'dependencies': None}),
            str,
        )
        assert isinstance(await run_command_tool.ainvoke({'command': 'echo hi', 'wait_seconds': None}), str)
        assert isinstance(
            await background_command_tool.ainvoke({'action': 'wait', 'command_id': 'missing', 'wait_seconds': None}),
            str,
        )
        assert isinstance(
            await wait_for_command_tool.ainvoke({'command_id': 'missing', 'wait_seconds': None}),
            str,
        )
        assert isinstance(await wait_for_subagents_tool.ainvoke({'names': None}), str)
    finally:
        current_session_id.reset(token)


def test_qwen_vision_prompt_suffix_uses_passed_connection_not_global(monkeypatch: pytest.MonkeyPatch) -> None:
    global_vision_conn = RuntimeConnection(
        id='global',
        name='Global',
        provider='llamacpp',
        base_url='http://127.0.0.1:8080/v1',
        model='Qwen3.5-27B',
        optimization_preset='qwen',
        chat_template_reasoning={'vision': True},
    )
    monkeypatch.setattr('valkade_backend.tools.workspace_image.get_active_connection', lambda: global_vision_conn)

    text_only_conn = RuntimeConnection(
        id='sub',
        name='Sub',
        provider='llamacpp',
        base_url='http://127.0.0.1:8081/v1',
        model='Qwen3.5-27B',
        optimization_preset='qwen',
        chat_template_reasoning={'vision': False},
    )
    assert qwen_vision_prompt_suffix(text_only_conn) == ''
    assert 'read_workspace_image' in qwen_vision_prompt_suffix(global_vision_conn)


def test_capability_gating_safe_with_no_connections_and_no_workspace(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(runtime_config, 'connections', [])
    session = SessionState(workspace_path='')
    tools, _ = worker_tools_and_map(True, session=session)
    names = {t.name for t in tools}
    assert 'retrieve_workspace_semantic' not in names
    assert 'lsp_get_diagnostics' not in names

    # With a workspace attached but embeddings still unavailable due to no connections, still no crash.
    session_ws = SessionState(workspace_path='/tmp/ws')
    tools_ws, _ = worker_tools_and_map(True, session=session_ws)
    assert 'retrieve_workspace_semantic' not in {t.name for t in tools_ws}


def test_context_pack_activation_only_claims_callable_and_newly_unlocked_tools(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(runtime_config.tools, 'allow_browser_control', True)
    session = SessionState(workspace_path='/tmp/ws')

    # Ask mode: browser_video_control and java_bootstrap_project are not bound.
    tok = current_stream_apply_mode.set(False)
    try:
        video_out = activate_pack(session, 'browser_video')
        assert '`browser_video_state`' in video_out
        assert '`browser_video_overlays`' in video_out
        assert 'Unlocked tools (now callable): `browser_video_state`, `browser_video_overlays`\n' in video_out
        assert 'Unlocked tools (now callable): `browser_video_state`, `browser_video_overlays`, `browser_video_control`' not in video_out

        java_out = activate_pack(session, 'java')
        assert 'Unlocked tools (now callable):' not in java_out

        unknown_out = activate_pack(session, 'nope')
        assert '`java`' not in unknown_out
    finally:
        current_stream_apply_mode.reset(tok)

    # Sub-agent without edit group: theme/java never claim unbound tools, and prompt catalog hides java.
    child = SessionState(workspace_path='/tmp/ws')
    child.subagent_parent_session_id = 'parent-1'
    child.subagent_role = RuntimeSubagentRole(id='r1', name='reader', tool_groups=frozenset({'read'}))
    theme_out = activate_pack(child, 'theme')
    assert 'Unlocked tools (now callable):' not in theme_out

    conn = RuntimeConnection(id='c', name='t', provider='openai', base_url='http://127.0.0.1:1/v1', model='m')
    monkeypatch.setattr('valkade_backend.llm.messages.get_active_connection', lambda: conn)
    prompt = build_system_prompt(child, apply_mode=True)
    assert '`java`' not in prompt

    # Activating json unlocks structured_*; auto-activating wsdl later does not repeat the unlocked line.
    structured_sess = SessionState(workspace_path='/tmp/ws')
    json_out = activate_pack(structured_sess, 'json')
    assert 'Unlocked tools (now callable): `structured_overview`' in json_out
    wsdl_out = maybe_activate_for_tool(structured_sess, 'structured_overview', 'OK', relative_path='svc.wsdl')
    assert 'Context pack `wsdl` (activated):' in wsdl_out
    assert 'Unlocked tools (now callable):' not in wsdl_out


def test_single_line_existing_file_honors_default_crlf_newline(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sid = 'test-single-line-crlf'
    token = current_session_id.set(sid)
    monkeypatch.setattr(runtime_config.tools, 'default_workspace_newline', 'crlf')
    try:
        session = get_session(sid)
        session.workspace_path = str(tmp_path)
        session.worker_apply_mode = True
        target = tmp_path / 'single.txt'
        target.write_bytes(b'first')

        out = write_workspace_file.invoke({'relative_path': 'single.txt', 'content': 'first\nsecond\n'})
        assert out.startswith('Updated'), out
        assert target.read_bytes() == b'first\r\nsecond\r\n'
    finally:
        current_session_id.reset(token)


def test_whitespace_default_encoding_falls_back_to_utf8(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    sid = 'test-whitespace-encoding'
    token = current_session_id.set(sid)
    monkeypatch.setattr(runtime_config.tools, 'default_workspace_encoding', '   ')
    try:
        session = get_session(sid)
        session.workspace_path = str(tmp_path)
        (tmp_path / 'hello.txt').write_text('hello world\n', encoding='utf-8')

        read_out = read_workspace_file.invoke({'relative_path': 'hello.txt'})
        assert 'hello world' in read_out
        search_out = search_workspace.invoke({'query': 'hello'})
        assert 'hello.txt' in search_out
    finally:
        current_session_id.reset(token)


def test_lsp_compat_wrappers_delegate_to_navigate_impl(monkeypatch: pytest.MonkeyPatch) -> None:
    calls: list[tuple[str, str, int, int]] = []
    monkeypatch.setattr(
        'valkade_backend.tools.lsp_tools._lsp_navigate_impl',
        lambda action, rel, line, ch: calls.append((action, rel, line, ch)) or f'ok:{action}',
    )
    assert lsp_find_implementations.invoke({'relative_path': 'a.py', 'line': 1, 'character': 2}) == 'ok:implementations'
    assert (
        lsp_call_hierarchy.invoke({'relative_path': 'a.py', 'line': 3, 'character': 4, 'direction': 'outgoing'})
        == 'ok:callees'
    )
    assert (
        lsp_type_hierarchy.invoke({'relative_path': 'a.py', 'line': 5, 'character': 6, 'direction': 'subtypes'})
        == 'ok:subtypes'
    )
    assert calls == [
        ('implementations', 'a.py', 1, 2),
        ('callees', 'a.py', 3, 4),
        ('subtypes', 'a.py', 5, 6),
    ]
