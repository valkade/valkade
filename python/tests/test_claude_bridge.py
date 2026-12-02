"""Tests for the Phase 2 Claude Code local Streamable HTTP MCP bridge."""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi.testclient import TestClient

from valkade_backend.main import app
from valkade_backend.routes import claude_bridge
from valkade_backend.session import state
from valkade_backend.tools.user_terminals import (
    append_user_pty_output,
    clear_all_user_pty_terminals,
    register_user_pty_terminal,
)


def _rpc(method: str, params: dict[str, Any] | None = None, req_id: int | None = 1) -> dict[str, Any]:
    body: dict[str, Any] = {'jsonrpc': '2.0', 'method': method}
    if req_id is not None:
        body['id'] = req_id
    if params is not None:
        body['params'] = params
    return body


def test_mcp_initialize_ping_and_notification(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)

    with TestClient(app) as client:
        r_init = client.post('/claude-bridge/mcp', json=_rpc('initialize', {'protocolVersion': '2025-03-26'}))
        assert r_init.status_code == 200
        data = r_init.json()
        assert data['id'] == 1
        assert data['result']['protocolVersion'] == '2025-03-26'
        assert data['result']['serverInfo']['name'] == 'valkade'

        r_notif = client.post('/claude-bridge/mcp', json=_rpc('notifications/initialized', {}, req_id=None))
        assert r_notif.status_code == 202

        r_ping = client.post('/claude-bridge/mcp', json=_rpc('ping', {}, req_id=2))
        assert r_ping.status_code == 200
        assert r_ping.json()['result'] == {}

        r_get = client.get('/claude-bridge/mcp')
        assert r_get.status_code == 405


def test_mcp_tools_list_respects_apply_mode(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    prev_web = state.runtime_config.tools.allow_web_access

    try:
        with TestClient(app) as client:
            # Ask / read-only
            state.runtime_config.tools.allow_web_access = False
            r1 = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '0'},
                json=_rpc('tools/list'),
            )
            names1 = {t['name'] for t in r1.json()['result']['tools']}
            assert 'lsp_get_diagnostics' in names1
            assert 'check_user_terminals' in names1
            assert 'retrieve_workspace_semantic' in names1
            assert 'propose_theme' in names1
            assert 'lsp_rename_symbol' not in names1
            # Structured zoom tools were excluded by design
            assert 'structured_overview' not in names1

            # Editor mode; web access no longer adds bridge tools (Claude Code has its own)
            state.runtime_config.tools.allow_web_access = True
            r2 = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '1'},
                json=_rpc('tools/list'),
            )
            names2 = {t['name'] for t in r2.json()['result']['tools']}
            assert 'lsp_rename_symbol' in names2
            assert 'screenshot_webpage' not in names2

            # Calling lsp_rename_symbol when apply_mode=0 must be refused
            r_denied = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '0'},
                json=_rpc('tools/call', {'name': 'lsp_rename_symbol', 'arguments': {}}),
            )
            assert r_denied.json()['result']['isError'] is True
            assert 'not enabled' in r_denied.json()['result']['content'][0]['text']
    finally:
        state.runtime_config.tools.allow_web_access = prev_web


def test_mcp_browser_screenshot_returns_an_image_block(monkeypatch) -> None:
    from valkade_backend.domain import RuntimeToolsConfig
    from valkade_backend.tools.workspace_image import VisionImagePayload

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    monkeypatch.setattr(state.runtime_config, 'tools', RuntimeToolsConfig(allow_browser_control=True))
    calls: list[dict[str, Any]] = []

    async def fake_capture(**kwargs: Any) -> tuple[str, VisionImagePayload | None]:
        calls.append(kwargs)
        payload = VisionImagePayload(
            relative_path='https://example.com/',
            mime_type='image/jpeg',
            width=4,
            height=3,
            size_bytes=3,
            data_url='data:image/jpeg;base64,AAAA',
            focus='',
        )
        return 'Browser screenshot captured (4 × 3, viewport)', payload

    monkeypatch.setattr(claude_bridge, 'capture_browser_screenshot', fake_capture)
    headers = {'X-Valkade-Session-Id': 'bridge-shot', 'X-Valkade-Apply-Mode': '0', 'X-Valkade-Allow-Browser': '1'}
    with TestClient(app) as client:
        r = client.post(
            '/claude-bridge/mcp',
            headers=headers,
            json=_rpc('tools/call', {'name': 'browser_screenshot', 'arguments': {'full_page': True, 'focus': 'chart'}}),
        )
    result = r.json()['result']
    assert result['isError'] is False
    assert result['content'] == [
        {'type': 'text', 'text': 'Browser screenshot captured (4 × 3, viewport)'},
        {'type': 'image', 'data': 'AAAA', 'mimeType': 'image/jpeg'},
    ]
    assert calls == [{'tab_id': '', 'ref': '', 'full_page': True, 'focus': 'chart', 'assume_vision': True}]

    with TestClient(app) as client:
        r_ref = client.post(
            '/claude-bridge/mcp',
            headers=headers,
            json=_rpc('tools/call', {'name': 'browser_screenshot', 'arguments': {'ref': 'e4', 'focus': 'logo'}}),
        )
    assert r_ref.json()['result']['isError'] is False
    assert calls[-1] == {'tab_id': '', 'ref': 'e4', 'full_page': False, 'focus': 'logo', 'assume_vision': True}

    async def failing_capture(**_kwargs: Any) -> tuple[str, VisionImagePayload | None]:
        return 'Tool error: the browser did not answer in time.', None

    monkeypatch.setattr(claude_bridge, 'capture_browser_screenshot', failing_capture)
    with TestClient(app) as client:
        r = client.post(
            '/claude-bridge/mcp', headers=headers, json=_rpc('tools/call', {'name': 'browser_screenshot', 'arguments': {}})
        )
    result = r.json()['result']
    assert result['isError'] is True
    assert result['content'] == [{'type': 'text', 'text': 'Tool error: the browser did not answer in time.'}]


def test_mcp_deferred_tool_runs_after_claude_code_approval(monkeypatch) -> None:
    """Claude Code owns approval on the CLI path; the bridge must not stage a second ValkAde card."""
    from valkade_backend.domain import RuntimeToolsConfig
    from valkade_backend.tools import browser_tools

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    monkeypatch.setattr(state.runtime_config, 'tools', RuntimeToolsConfig(allow_browser_control=True))
    calls: list[tuple[Any, ...]] = []
    tab = '0f8fad5b-d9cb-469f-a165-70867728950e'

    def fake_broker(op: str, body: dict[str, Any], _timeout: float, **_kw: Any) -> tuple[dict[str, Any], None]:
        calls.append((op, body))
        return {'tab_id': tab, 'url': 'https://example.com/', 'title': 'Example', 'http_status': 200}, None

    monkeypatch.setattr(browser_tools, '_broker_call', fake_broker)
    sid = 'claude-bridge-deferred-bypass'
    sess = state.get_session(sid)
    sess.pending_accept_command_request = None
    try:
        with TestClient(app) as client:
            r = client.post(
                '/claude-bridge/mcp',
                headers={
                    'X-Valkade-Session-Id': sid,
                    'X-Valkade-Apply-Mode': '1',
                    'X-Valkade-Auto-Apply': '0',
                    'X-Valkade-Allow-Browser': '1',
                },
                json=_rpc('tools/call', {'name': 'browser_navigate', 'arguments': {'url': 'https://example.com/'}}),
            )
        result = r.json()['result']
        assert result['isError'] is False
        assert result['content'][0]['text'].startswith('Opened https://example.com/ (HTTP 200)')
        assert calls == [('navigate', {'url': 'https://example.com/'})]
        assert state.get_session(sid).pending_accept_command_request is None
    finally:
        state.get_session(sid).pending_accept_command_request = None


def test_mcp_check_user_terminals_and_propose_theme_drain(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    clear_all_user_pty_terminals()
    sid = 'claude-bridge-test-sess'
    claude_bridge.drain_bridge_events(sid)

    try:
        register_user_pty_terminal(
            session_id='pty-1',
            workspace_root=str(tmp_path),
            cwd=str(tmp_path),
            shell='powershell',
        )
        append_user_pty_output('pty-1', 'pytest passed 12 tests\n')

        with TestClient(app) as client:
            r_term = client.post(
                '/claude-bridge/mcp',
                headers={
                    'X-Valkade-Session-Id': sid,
                    'X-Valkade-Workspace-Root': str(tmp_path),
                    'X-Valkade-Apply-Mode': '0',
                },
                json=_rpc('tools/call', {'name': 'check_user_terminals', 'arguments': {}}),
            )
            assert r_term.status_code == 200
            res_term = r_term.json()['result']
            assert res_term['isError'] is False
            assert 'pytest passed 12 tests' in res_term['content'][0]['text']

            # Propose theme validates and queues a theme_proposal UI event for Electron to drain
            r_theme = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Session-Id': sid, 'X-Valkade-Apply-Mode': '1'},
                json=_rpc(
                    'tools/call',
                    {
                        'name': 'propose_theme',
                        'arguments': {
                            'theme': {
                                'name': 'Solarized Dusk',
                                'mode': 'dark',
                                'tokens': {'--t-primary': '#d4af37', '--t-bg-deep': '#10141c'},
                            },
                            'summary': 'Warm dusk theme with gold accent.',
                        },
                    },
                ),
            )
            res_theme = r_theme.json()['result']
            assert res_theme['isError'] is False
            assert 'Solarized Dusk' in res_theme['content'][0]['text']

            r_drain = client.post('/claude-bridge/events/drain', json={'session_id': sid})
            events = r_drain.json()['events']
            assert len(events) == 1
            assert events[0]['type'] == 'theme_proposal'
            assert events[0]['themeProposal']['theme']['name'] == 'Solarized Dusk'

            # Second drain is empty
            r_drain2 = client.post('/claude-bridge/events/drain', json={'session_id': sid})
            assert r_drain2.json()['events'] == []
    finally:
        clear_all_user_pty_terminals()
        state.sessions.pop(sid, None)
        claude_bridge.drain_bridge_events(sid)


def test_mcp_semantic_returns_promptly_while_index_lock_is_held(monkeypatch, tmp_path: Path) -> None:
    import threading
    from unittest.mock import MagicMock
    from valkade_backend.workspace_index import embeddings_factory as ef
    from valkade_backend.workspace_index.index_build import workspace_index_lock

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    monkeypatch.setattr(claude_bridge, '_SEMANTIC_BRIDGE_WAIT_SEC', 0.15)
    monkeypatch.setattr(ef, 'build_embedding_model', lambda _conn: (MagicMock(), ''))

    sid = 'claude-bridge-sem-lock'
    wid = 'ws-sem-lock'
    lock = workspace_index_lock(wid, tmp_path)
    hold_ready = threading.Event()
    release_hold = threading.Event()

    def _holder() -> None:
        with lock:
            hold_ready.set()
            release_hold.wait(timeout=5.0)

    t = threading.Thread(target=_holder, daemon=True)
    t.start()
    assert hold_ready.wait(timeout=2.0)

    try:
        with TestClient(app) as client:
            resp = client.post(
                '/claude-bridge/mcp',
                headers={
                    'X-Valkade-Session-Id': sid,
                    'X-Valkade-Workspace-Root': str(tmp_path),
                    'X-Valkade-Workspace-Id': wid,
                    'X-Valkade-Apply-Mode': '0',
                },
                json=_rpc(
                    'tools/call',
                    {'name': 'retrieve_workspace_semantic', 'arguments': {'query': 'where is auth?'}},
                ),
            )
            assert resp.status_code == 200
            result = resp.json()['result']
            assert result['isError'] is False
            text = result['content'][0]['text']
            assert 'building in the background' in text
    finally:
        release_hold.set()
        t.join(timeout=2.0)
        state.sessions.pop(sid, None)


def test_semantic_walk_skips_venv_git_and_node_modules_even_when_expose_all_enabled(tmp_path: Path) -> None:
    from valkade_backend.workspace_index.walk import is_indexable_workspace_relative_path, iter_index_workspace_files

    (tmp_path / 'src').mkdir()
    (tmp_path / 'src' / 'app.ts').write_text('export const x = 1;\n', encoding='utf-8')
    (tmp_path / '.venv' / 'Lib').mkdir(parents=True)
    (tmp_path / '.venv' / 'Lib' / 'pkg.py').write_text('x = 1\n', encoding='utf-8')
    (tmp_path / '.git' / 'objects').mkdir(parents=True)
    (tmp_path / '.git' / 'objects' / 'pack.txt').write_text('pack\n', encoding='utf-8')
    (tmp_path / 'node_modules' / 'foo').mkdir(parents=True)
    (tmp_path / 'node_modules' / 'foo' / 'index.js').write_text('module.exports = 1;\n', encoding='utf-8')

    prev = state.runtime_config.tools.expose_all_workspace_files
    try:
        state.runtime_config.tools.expose_all_workspace_files = True
        found = [p.relative_to(tmp_path).as_posix() for p in iter_index_workspace_files(tmp_path, max_files=100)]
        assert found == ['src/app.ts']
        assert is_indexable_workspace_relative_path(tmp_path, 'src/app.ts') is True
        assert is_indexable_workspace_relative_path(tmp_path, '.venv/Lib/pkg.py') is False
        assert is_indexable_workspace_relative_path(tmp_path, '.git/objects/pack.txt') is False
    finally:
        state.runtime_config.tools.expose_all_workspace_files = prev


def test_mcp_semantic_reports_background_build_error_immediately(monkeypatch, tmp_path: Path) -> None:
    from unittest.mock import MagicMock
    from valkade_backend.workspace_index import embeddings_factory as ef
    from valkade_backend.workspace_index import index_build

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    monkeypatch.setattr(ef, 'build_embedding_model', lambda _conn: (MagicMock(), ''))

    def _boom(*_args, **_kwargs):
        raise RuntimeError('disk full')

    monkeypatch.setattr(index_build, 'load_or_rebuild_workspace_index', _boom)

    sid = 'claude-bridge-sem-err'
    try:
        with TestClient(app) as client:
            resp = client.post(
                '/claude-bridge/mcp',
                headers={
                    'X-Valkade-Session-Id': sid,
                    'X-Valkade-Workspace-Root': str(tmp_path),
                    'X-Valkade-Workspace-Id': 'ws-sem-err',
                    'X-Valkade-Apply-Mode': '0',
                },
                json=_rpc(
                    'tools/call',
                    {'name': 'retrieve_workspace_semantic', 'arguments': {'query': 'auth'}},
                ),
            )
            assert resp.status_code == 200
            result = resp.json()['result']
            assert result['isError'] is True
            assert 'disk full' in result['content'][0]['text']
    finally:
        state.sessions.pop(sid, None)


def test_mcp_subagent_tools_list_and_role_filtering(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    prev_enabled = state.runtime_config.subagents.enabled

    try:
        with TestClient(app) as client:
            state.runtime_config.subagents.enabled = True
            r_main = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '1'},
                json=_rpc('tools/list'),
            )
            tools_main = {t['name']: t for t in r_main.json()['result']['tools']}
            assert 'spawn_subagent' in tools_main
            assert 'wait_for_subagents' in tools_main
            assert 'stop_subagent' in tools_main
            # Injected LangChain fields must never leak into the MCP schema
            spawn_props = tools_main['spawn_subagent']['inputSchema']['properties']
            assert 'task' in spawn_props
            assert 'name' in spawn_props
            assert 'tool_call_id' not in spawn_props
            assert 'config' not in spawn_props
            assert 'callbacks' not in spawn_props

            # Sub-agent turns get neither sub-agent tools nor propose_theme, and obey allowed tool groups
            r_sub = client.post(
                '/claude-bridge/mcp',
                headers={
                    'X-Valkade-Apply-Mode': '1',
                    'X-Valkade-Subagent': '1',
                    'X-Valkade-Allowed-Tool-Groups': 'search',
                },
                json=_rpc('tools/list'),
            )
            sub_names = {t['name'] for t in r_sub.json()['result']['tools']}
            assert sub_names == {'retrieve_workspace_semantic'}

            # Disabling sub-agents in Settings removes the tools on main turns too
            state.runtime_config.subagents.enabled = False
            r_off = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '1'},
                json=_rpc('tools/list'),
            )
            off_names = {t['name'] for t in r_off.json()['result']['tools']}
            assert 'spawn_subagent' not in off_names
            assert 'wait_for_subagents' not in off_names
            assert 'stop_subagent' not in off_names
    finally:
        state.runtime_config.subagents.enabled = prev_enabled


def test_claude_cli_subagent_bus_dispatch_complete_and_bridge_turn_lifecycle(monkeypatch, tmp_path: Path) -> None:
    import asyncio
    import time

    from valkade_backend.domain import RuntimeConnection, RuntimeSubagentRole
    from valkade_backend.lang_agent import subagents as sub_mod
    from valkade_backend.lang_agent.subagent_bus import SUBAGENT_BUS

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)

    prev_conns = list(state.runtime_config.connections)
    prev_active = state.runtime_config.active_connection_id
    prev_subagents = state.runtime_config.subagents
    sid = 'claude-main-parent-1'
    sub_mod.reset_subagents_for_tests()
    claude_bridge.drain_bridge_events(sid)

    try:
        cli_conn = RuntimeConnection(
            id='conn-claude-cli',
            name='Claude Code',
            provider='claude-cli',
            base_url='',
            model='claude-sonnet-5-5',
            reasoning_effort='medium',
        )
        state.runtime_config.connections = [cli_conn]
        state.runtime_config.active_connection_id = cli_conn.id
        state.runtime_config.subagents.enabled = True
        state.runtime_config.subagents.roles = [
            RuntimeSubagentRole(
                id='role-rev',
                name='reviewer',
                description='Reviews code read-only',
                enabled=True,
                connection_id=cli_conn.id,
                model='claude-haiku-5-5',
                read_only=True,
                tool_groups=frozenset({'read', 'search'}),
                instructions='Keep it concise.',
            )
        ]

        # 1. Readiness check triggers fallback when rate-limited
        limited_conn = RuntimeConnection(
            id='conn-claude-cli',
            name='Claude Code',
            provider='claude-cli',
            base_url='',
            model='claude-sonnet-5-5',
            claude_cli_rate_limited_until=(time.time() + 3600) * 1000.0,
        )
        assert 'rate limit' in sub_mod._source_problem(limited_conn)

        # 2. Live turn holds subagent_results_ready until turn/end, and Electron-hosted claude-cli subagent completes via POST
        async def _exercise() -> None:
            q = SUBAGENT_BUS.subscribe()
            try:
                parent = state.get_session(sid)
                parent.workspace_path = str(tmp_path)
                parent.current_user_message_id = 'turn-msg-7'
                parent.subagent_live_turns = 1

                text, is_err = await claude_bridge._run_spawn_subagent_bridge(
                    sid,
                    {'task': 'Audit auth.py', 'name': 'audit', 'role': 'reviewer', 'background': True},
                    apply_mode=True,
                )
                assert is_err is False
                assert 'Started sub-agent `audit` in the background' in text

                # Wait for subagent_claude_cli_run on SUBAGENT_BUS
                run_ev = None
                for _ in range(10):
                    ev = await asyncio.wait_for(q.get(), timeout=2.0)
                    if ev.get('type') == 'subagent_claude_cli_run':
                        run_ev = ev
                        break
                assert run_ev is not None
                child_id = run_ev['conversation_id']
                assert run_ev['parent_conversation_id'] == sid
                assert run_ev['parent_turn_id'] == 'turn-msg-7'
                assert run_ev['model'] == 'claude-haiku-5-5'
                assert run_ev['apply_mode'] is False
                assert run_ev['plan_research'] is False
                assert run_ev['role']['read_only'] is True
                assert run_ev['role']['tools'] == ['read', 'search']

                # Complete from Electron side
                ok = sub_mod.complete_claude_cli_subagent(
                    child_id,
                    outcome='completed',
                    final_text='No auth issues found.',
                    touched_paths=['src/auth.py'],
                )
                assert ok is True

                # Wait for subagent_finished
                fin_ev = None
                for _ in range(10):
                    ev = await asyncio.wait_for(q.get(), timeout=2.0)
                    if ev.get('type') == 'subagent_finished':
                        fin_ev = ev
                        break
                assert fin_ev is not None
                assert fin_ev['outcome'] == 'completed'
                # Because parent.subagent_live_turns == 1, results_ready is NOT emitted yet
                assert q.empty()
                assert child_id in parent.subagent_pending_reports
                assert 'No auth issues found.' in parent.subagent_pending_reports[child_id].text
                assert '`src/auth.py`' in parent.subagent_pending_reports[child_id].text

                # Ending the live Claude CLI turn emits subagent_results_ready
                parent.subagent_live_turns = 0
                assert sub_mod.maybe_publish_results_ready(sid, ending_turn=True) is True
                ready_ev = await asyncio.wait_for(q.get(), timeout=1.0)
                assert ready_ev['type'] == 'subagent_results_ready'
                assert ready_ev['parent_conversation_id'] == sid
                assert ready_ev['names'] == ['audit']
            finally:
                SUBAGENT_BUS.unsubscribe(q)

        asyncio.run(_exercise())

        # 3. Drain & requeue via HTTP endpoints
        with TestClient(app) as client:
            r_begin = client.post(
                '/claude-bridge/turn/begin',
                json={'session_id': sid, 'user_message_id': 'turn-msg-8'},
            )
            assert r_begin.status_code == 200
            r_drain = client.post('/claude-bridge/subagent-reports/drain', json={'session_id': sid})
            assert r_drain.status_code == 200
            drained = r_drain.json()
            assert drained['count'] == 1
            assert 'No auth issues found.' in drained['text']

            # Simulate failed/aborted continue turn -> requeue puts report back
            r_end_fail = client.post(
                '/claude-bridge/turn/end',
                json={'session_id': sid, 'requeue_reports': True, 'failed': True},
            )
            assert r_end_fail.status_code == 200
            r_drain2 = client.post(
                '/claude-bridge/subagent-reports/drain',
                json={'session_id': sid, 'include_closing': False},
            )
            drained2 = r_drain2.json()
            assert drained2['count'] == 1
            assert 'Continue the task with these results.' not in drained2['text']
    finally:
        sub_mod.reset_subagents_for_tests()
        state.sessions.pop(sid, None)
        state.runtime_config.connections = prev_conns
        state.runtime_config.active_connection_id = prev_active
        state.runtime_config.subagents = prev_subagents


def test_mcp_plain_clone_inherits_claude_cli_headers_and_readonly_hides_terminals(monkeypatch, tmp_path: Path) -> None:
    import asyncio

    from valkade_backend.domain import RuntimeConnection
    from valkade_backend.lang_agent import subagents as sub_mod
    from valkade_backend.lang_agent.subagent_bus import SUBAGENT_BUS

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)

    prev_conns = list(state.runtime_config.connections)
    prev_active = state.runtime_config.active_connection_id
    prev_subagents = state.runtime_config.subagents
    sid = 'claude-main-override-1'
    sub_mod.reset_subagents_for_tests()

    try:
        other_conn = RuntimeConnection(
            id='conn-other',
            name='Other',
            provider='openai',
            base_url='https://api.example.com/v1',
            model='gpt-5',
        )
        cli_conn = RuntimeConnection(
            id='conn-claude-cli',
            name='Claude Code',
            provider='claude-cli',
            base_url='',
            model='claude-opus-5-5',
            reasoning_effort='high',
        )
        # Global active connection is NOT claude-cli, but this conversation is running Claude CLI with Sonnet/low.
        state.runtime_config.connections = [other_conn, cli_conn]
        state.runtime_config.active_connection_id = other_conn.id
        state.runtime_config.subagents.enabled = True

        with TestClient(app) as client:
            r_ro = client.post(
                '/claude-bridge/mcp',
                headers={
                    'X-Valkade-Apply-Mode': '0',
                    'X-Valkade-Subagent': '1',
                    'X-Valkade-Allowed-Tool-Groups': 'read,commands',
                },
                json=_rpc('tools/list'),
            )
            ro_names = {t['name'] for t in r_ro.json()['result']['tools']}
            assert 'check_user_terminals' not in ro_names

        async def _exercise_clone() -> None:
            q = SUBAGENT_BUS.subscribe()
            try:
                parent = state.get_session(sid)
                parent.workspace_path = str(tmp_path)
                text, is_err = await claude_bridge._run_spawn_subagent_bridge(
                    sid,
                    {'task': 'Inspect repo', 'name': 'clone', 'background': True},
                    apply_mode=True,
                    main_model='claude-sonnet-5-5',
                    main_effort='low',
                )
                assert is_err is False
                assert 'Started sub-agent `clone`' in text
                run_ev = None
                for _ in range(10):
                    ev = await asyncio.wait_for(q.get(), timeout=2.0)
                    if ev.get('type') == 'subagent_claude_cli_run':
                        run_ev = ev
                        break
                assert run_ev is not None
                assert run_ev['model'] == 'claude-sonnet-5-5'
                assert run_ev['effort'] == 'low'
                sub_mod.complete_claude_cli_subagent(run_ev['conversation_id'], outcome='completed', final_text='ok')
                for _ in range(10):
                    ev = await asyncio.wait_for(q.get(), timeout=2.0)
                    if ev.get('type') == 'subagent_finished':
                        break
                if sub_mod._background:
                    await asyncio.wait(list(sub_mod._background), timeout=2.0)
            finally:
                SUBAGENT_BUS.unsubscribe(q)

        asyncio.run(_exercise_clone())
    finally:
        sub_mod.reset_subagents_for_tests()
        state.sessions.pop(sid, None)
        state.runtime_config.connections = prev_conns
        state.runtime_config.active_connection_id = prev_active
        state.runtime_config.subagents = prev_subagents





def test_mcp_plan_mode_gates_apply_until_plan_approved(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    prev_enabled = state.runtime_config.subagents.enabled
    sid = 'claude-plan-main-1'
    spawn_calls: list[dict[str, Any]] = []

    async def _fake_spawn(session_id: str, arguments: dict[str, Any], **kwargs: Any) -> tuple[str, bool]:
        spawn_calls.append({'session_id': session_id, **kwargs})
        return 'Started.', False

    monkeypatch.setattr(claude_bridge, '_run_spawn_subagent_bridge', _fake_spawn)
    plan_headers = {
        'X-Valkade-Session-Id': sid,
        'X-Valkade-Apply-Mode': '1',
        'X-Valkade-Plan-Mode': '1',
    }

    def _rename(client: TestClient) -> str:
        r = client.post(
            '/claude-bridge/mcp',
            headers=plan_headers,
            json=_rpc('tools/call', {'name': 'lsp_rename_symbol', 'arguments': {}}),
        )
        return r.json()['result']['content'][0]['text']

    def _spawn(client: TestClient) -> None:
        client.post(
            '/claude-bridge/mcp',
            headers=plan_headers,
            json=_rpc('tools/call', {'name': 'spawn_subagent', 'arguments': {'task': 'Look around'}}),
        )

    try:
        state.runtime_config.subagents.enabled = True
        with TestClient(app) as client:
            assert client.post('/claude-bridge/turn/begin', json={'session_id': sid, 'apply_mode': False}).status_code == 200

            # The plan turn lists its post-approval tools so the CLI knows them from the start.
            r_list = client.post('/claude-bridge/mcp', headers=plan_headers, json=_rpc('tools/list'))
            names = {t['name'] for t in r_list.json()['result']['tools']}
            assert 'lsp_rename_symbol' in names
            assert 'spawn_subagent' in names
            assert state.get_session(sid).worker_apply_mode is False

            # Before approval: rename refused, sub-agents spawn read-only as plan research.
            assert 'approves your plan' in _rename(client)
            _spawn(client)
            assert spawn_calls[-1]['apply_mode'] is False
            assert spawn_calls[-1]['plan_research'] is True

            r_ok = client.post('/claude-bridge/turn/plan-approved', json={'session_id': sid})
            assert r_ok.json() == {'ok': True}
            assert state.get_session(sid).worker_apply_mode is True

            # After approval: rename passes the plan gate, sub-agents may change files.
            assert 'approves your plan' not in _rename(client)
            _spawn(client)
            assert spawn_calls[-1]['apply_mode'] is True
            assert spawn_calls[-1]['plan_research'] is False

            # The next turn starts unapproved again.
            client.post('/claude-bridge/turn/end', json={'session_id': sid, 'failed': True})
            client.post('/claude-bridge/turn/begin', json={'session_id': sid, 'apply_mode': False})
            assert 'approves your plan' in _rename(client)

            assert client.post('/claude-bridge/turn/plan-approved', json={}).status_code == 400
    finally:
        state.runtime_config.subagents.enabled = prev_enabled
        claude_bridge._plan_approved_sessions.discard(sid)
        state.sessions.pop(sid, None)


def test_mcp_subagent_tools_header_hides_spawn_tools_for_native_agent(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    prev_enabled = state.runtime_config.subagents.enabled

    try:
        state.runtime_config.subagents.enabled = True
        with TestClient(app) as client:
            r_native = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '1', 'X-Valkade-Subagent-Tools': '0'},
                json=_rpc('tools/list'),
            )
            native_names = {t['name'] for t in r_native.json()['result']['tools']}
            assert 'spawn_subagent' not in native_names
            assert 'wait_for_subagents' not in native_names
            assert 'propose_theme' in native_names

            r_valkade = client.post(
                '/claude-bridge/mcp',
                headers={'X-Valkade-Apply-Mode': '1', 'X-Valkade-Subagent-Tools': '1'},
                json=_rpc('tools/list'),
            )
            assert 'spawn_subagent' in {t['name'] for t in r_valkade.json()['result']['tools']}
    finally:
        state.runtime_config.subagents.enabled = prev_enabled


def test_mcp_agent_turn_entering_plan_mode_holds_changes_until_approved(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    sid = 'claude-agent-enters-plan-1'
    headers = {'X-Valkade-Session-Id': sid, 'X-Valkade-Apply-Mode': '1'}

    def _rename_text(client: TestClient) -> str:
        r = client.post(
            '/claude-bridge/mcp',
            headers=headers,
            json=_rpc('tools/call', {'name': 'lsp_rename_symbol', 'arguments': {}}),
        )
        return r.json()['result']['content'][0]['text']

    try:
        with TestClient(app) as client:
            client.post('/claude-bridge/turn/begin', json={'session_id': sid, 'apply_mode': True})
            assert 'approves your plan' not in _rename_text(client)

            assert client.post('/claude-bridge/turn/plan-entered', json={'session_id': sid}).json() == {'ok': True}
            assert state.get_session(sid).worker_apply_mode is False
            assert 'approves your plan' in _rename_text(client)

            client.post('/claude-bridge/turn/plan-approved', json={'session_id': sid})
            assert 'approves your plan' not in _rename_text(client)

            # The next turn starts outside plan mode again.
            client.post('/claude-bridge/turn/plan-entered', json={'session_id': sid})
            client.post('/claude-bridge/turn/end', json={'session_id': sid, 'failed': True})
            client.post('/claude-bridge/turn/begin', json={'session_id': sid, 'apply_mode': True})
            assert 'approves your plan' not in _rename_text(client)
    finally:
        claude_bridge._plan_approved_sessions.discard(sid)
        claude_bridge._plan_entered_sessions.discard(sid)
        state.sessions.pop(sid, None)


def test_mcp_plan_research_sub_agents_may_read_terminals(monkeypatch) -> None:
    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    base = {'X-Valkade-Apply-Mode': '0', 'X-Valkade-Subagent': '1', 'X-Valkade-Allowed-Tool-Groups': 'read,commands'}
    with TestClient(app) as client:
        plain = client.post('/claude-bridge/mcp', headers=base, json=_rpc('tools/list'))
        assert 'check_user_terminals' not in {t['name'] for t in plain.json()['result']['tools']}
        research = client.post(
            '/claude-bridge/mcp',
            headers={**base, 'X-Valkade-Plan-Research': '1'},
            json=_rpc('tools/list'),
        )
        assert 'check_user_terminals' in {t['name'] for t in research.json()['result']['tools']}


def test_mcp_browser_tools_follow_header_setting_mode_and_subagent(monkeypatch) -> None:
    from valkade_backend.domain import RuntimeToolsConfig

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    monkeypatch.setattr(state.runtime_config, 'tools', RuntimeToolsConfig(allow_browser_control=True))
    actions = {
        'browser_navigate',
        'browser_click',
        'browser_hover',
        'browser_type',
        'browser_scroll',
        'browser_press_key',
        'browser_history',
        'browser_video_control',
    }
    reads = {'browser_tabs', 'browser_snapshot', 'browser_screenshot', 'browser_wait', 'browser_video_state', 'browser_video_overlays'}

    def names(headers: dict[str, str]) -> set[str]:
        with TestClient(app) as client:
            r = client.post('/claude-bridge/mcp', headers=headers, json=_rpc('tools/list'))
        return {t['name'] for t in r.json()['result']['tools']}

    editor = names({'X-Valkade-Apply-Mode': '1', 'X-Valkade-Allow-Browser': '1'})
    assert reads | actions <= editor
    ask = names({'X-Valkade-Apply-Mode': '0', 'X-Valkade-Allow-Browser': '1'})
    assert reads <= ask and not ask & actions
    assert not names({'X-Valkade-Apply-Mode': '1'}) & (reads | actions)
    assert not names({'X-Valkade-Apply-Mode': '1', 'X-Valkade-Allow-Browser': '1', 'X-Valkade-Subagent': '1'}) & (reads | actions)
    monkeypatch.setattr(state.runtime_config.tools, 'allow_browser_control', False)
    assert not names({'X-Valkade-Apply-Mode': '1', 'X-Valkade-Allow-Browser': '1'}) & (reads | actions)
