"""Settings → MCP servers forwarded to Claude Code CLI through the bridge. No live MCP server."""

from __future__ import annotations

from typing import Any

import pytest
from fastapi.testclient import TestClient
from mcp.types import CallToolResult, ImageContent, TextContent, Tool, ToolAnnotations

from valkade_backend.domain import RuntimeMcpServer
from valkade_backend.main import app
from valkade_backend.mcp.manager import McpNotConnected, mcp_manager
from valkade_backend.mcp.names import claude_bridge_server_key, claude_bridge_tool_name
from valkade_backend.routes import claude_bridge
from valkade_backend.session import state

_EDITOR = {'X-Valkade-Session-Id': 'fwd-main', 'X-Valkade-Apply-Mode': '1'}


def _rpc(method: str, params: dict[str, Any] | None = None, req_id: int | None = 1) -> dict[str, Any]:
    body: dict[str, Any] = {'jsonrpc': '2.0', 'method': method}
    if req_id is not None:
        body['id'] = req_id
    if params is not None:
        body['params'] = params
    return body


@pytest.fixture
def forwarded(monkeypatch: pytest.MonkeyPatch):
    """Two configured servers (one disabled) and a fake live connection for ``lin``."""

    monkeypatch.setenv('VALKADE_SIDECAR_AUTH_OPTIONAL', '1')
    monkeypatch.delenv('VALKADE_SIDECAR_TOKEN', raising=False)
    monkeypatch.delenv('CLARA_SIDECAR_TOKEN', raising=False)
    tools = [
        Tool(
            name='list_issues',
            description='List issues',
            inputSchema={'type': 'object', 'properties': {'team': {'type': 'string'}}},
            annotations=ToolAnnotations(readOnlyHint=True),
        ),
        Tool(name='create.issue', description='Create an issue', inputSchema={'type': 'object', 'properties': {}}),
    ]
    calls: list[tuple[str, str, dict[str, Any]]] = []
    result: dict[str, Any] = {
        'value': CallToolResult(content=[TextContent(type='text', text='ISSUE-1')], isError=False)
    }

    async def _ensure(server_id: str, timeout: float = 0) -> None:
        return None

    def _tools(server_id: str) -> list[Any] | None:
        return list(tools) if server_id == 'lin' else None

    async def _call(server_id: str, tool_name: str, arguments: dict[str, Any] | None) -> Any:
        calls.append((server_id, tool_name, dict(arguments or {})))
        value = result['value']
        if isinstance(value, Exception):
            raise value
        return value

    monkeypatch.setattr(mcp_manager, 'ensure_server', _ensure)
    monkeypatch.setattr(mcp_manager, 'server_tools', _tools)
    monkeypatch.setattr(mcp_manager, 'call_tool_raw', _call)
    previous = list(state.runtime_config.mcp_servers)
    servers = [
        RuntimeMcpServer(id='lin', name='Linear MCP', enabled=True, trust='ask', transport='http'),
        RuntimeMcpServer(id='off', name='Disabled', enabled=False),
    ]
    with TestClient(app) as client:
        # Set after startup so the app's own runtime sync cannot replace the fixture servers.
        state.runtime_config.mcp_servers = servers
        try:
            yield client, servers[0], calls, result
        finally:
            state.runtime_config.mcp_servers = previous


def test_server_keys_and_tool_names_follow_claude_code_rules() -> None:
    used: set[str] = set()
    assert claude_bridge_server_key('Linear MCP', 'id-1', used) == 'valkade-linear-mcp'
    assert claude_bridge_server_key('Linear MCP', 'id-2', used) == 'valkade-linear-mcp-2'
    assert claude_bridge_server_key('!!!', 'Abc_123', used) == 'valkade-abc-123'
    assert claude_bridge_server_key('', '', used) == 'valkade-mcp'
    long_key = claude_bridge_server_key('A very long server name that keeps going', 'x', used)
    assert long_key.startswith('valkade-') and len(long_key) <= len('valkade-') + 20
    assert '__' not in long_key
    assert claude_bridge_tool_name('create.issue') == 'create_issue'


def test_lists_enabled_servers_with_their_claude_code_keys(forwarded) -> None:
    client, _server, _calls, _result = forwarded
    rows = client.get('/claude-bridge/servers').json()['servers']
    assert rows == [{'id': 'lin', 'name': 'Linear MCP', 'key': 'valkade-linear-mcp'}]


def test_tools_list_forwards_schemas_with_claude_code_safe_names(forwarded) -> None:
    client, _server, _calls, _result = forwarded
    init = client.post('/claude-bridge/servers/lin/mcp', json=_rpc('initialize', {'protocolVersion': '2025-06-18'}))
    assert init.json()['result']['protocolVersion'] == '2025-06-18'
    assert init.json()['result']['serverInfo']['name'] == 'valkade:Linear MCP'

    tools = client.post('/claude-bridge/servers/lin/mcp', headers=_EDITOR, json=_rpc('tools/list')).json()['result']['tools']
    by_name = {tool['name']: tool for tool in tools}
    assert set(by_name) == {'list_issues', 'create_issue'}
    assert by_name['list_issues']['inputSchema']['properties'] == {'team': {'type': 'string'}}
    assert by_name['list_issues']['annotations'] == {'readOnlyHint': True}

    # Disabled or unknown servers list nothing.
    assert client.post('/claude-bridge/servers/off/mcp', json=_rpc('tools/list')).json()['result']['tools'] == []
    assert client.post('/claude-bridge/servers/nope/mcp', json=_rpc('tools/list')).json()['result']['tools'] == []


def test_trust_endpoint_maps_listed_names_back_to_remote_tools(forwarded) -> None:
    client, server, _calls, _result = forwarded
    r = client.get('/claude-bridge/servers/lin/trust', params={'tool': 'create_issue'})
    assert r.json() == {'decision': 'ask', 'name': 'Linear MCP', 'tool': 'create.issue'}

    server.tool_decisions['create.issue'] = 'deny'
    assert client.get('/claude-bridge/servers/lin/trust', params={'tool': 'create_issue'}).json()['decision'] == 'deny'
    server.trust = 'allow-all'
    assert client.get('/claude-bridge/servers/lin/trust', params={'tool': 'create_issue'}).json()['decision'] == 'allow'

    assert client.get('/claude-bridge/servers/off/trust', params={'tool': 'x'}).status_code == 404
    assert client.get('/claude-bridge/servers/lin/trust').status_code == 400


def test_tools_call_only_runs_what_the_user_allowed(forwarded) -> None:
    client, server, calls, _result = forwarded

    def _call(name: str, headers: dict[str, str] = _EDITOR) -> dict[str, Any]:
        r = client.post(
            '/claude-bridge/servers/lin/mcp',
            headers=headers,
            json=_rpc('tools/call', {'name': name, 'arguments': {'team': 'ENG'}}),
        )
        return r.json()['result']

    asked = _call('list_issues')
    assert asked['isError'] is True and "needs the user's approval" in asked['content'][0]['text']
    assert calls == []

    server.tool_decisions['list_issues'] = 'allow'
    ok = _call('list_issues')
    assert ok == {'content': [{'type': 'text', 'text': 'ISSUE-1'}], 'isError': False}
    assert calls == [('lin', 'list_issues', {'team': 'ENG'})]

    server.tool_decisions['create.issue'] = 'deny'
    denied = _call('create_issue')
    assert denied['isError'] is True and 'denied' in denied['content'][0]['text']

    # Allow all runs every tool, under its remote name.
    server.trust = 'allow-all'
    assert _call('create_issue')['isError'] is False
    assert calls[-1] == ('lin', 'create.issue', {'team': 'ENG'})


def test_tools_call_needs_editor_mode_and_an_approved_plan(forwarded) -> None:
    client, server, calls, _result = forwarded
    server.trust = 'allow-all'
    sid = 'fwd-plan'

    def _call(headers: dict[str, str]) -> str:
        r = client.post(
            '/claude-bridge/servers/lin/mcp',
            headers=headers,
            json=_rpc('tools/call', {'name': 'list_issues', 'arguments': {}}),
        )
        return r.json()['result']['content'][0]['text']

    assert 'Editor mode' in _call({'X-Valkade-Session-Id': sid, 'X-Valkade-Apply-Mode': '0'})
    plan = {'X-Valkade-Session-Id': sid, 'X-Valkade-Apply-Mode': '1', 'X-Valkade-Plan-Mode': '1'}
    try:
        assert 'approves your plan' in _call(plan)
        claude_bridge._plan_approved_sessions.add(sid)
        assert _call(plan) == 'ISSUE-1'
    finally:
        claude_bridge._plan_approved_sessions.discard(sid)
    assert len(calls) == 1


def test_tools_call_passes_images_and_reports_failures(forwarded) -> None:
    client, server, _calls, result = forwarded
    server.trust = 'allow-all'

    def _call() -> dict[str, Any]:
        r = client.post(
            '/claude-bridge/servers/lin/mcp',
            headers=_EDITOR,
            json=_rpc('tools/call', {'name': 'list_issues', 'arguments': {}}),
        )
        return r.json()['result']

    result['value'] = CallToolResult(
        content=[ImageContent(type='image', data='aGk=', mimeType='image/png')],
        structuredContent={'count': 1},
        isError=False,
    )
    out = _call()
    assert out['content'] == [{'type': 'image', 'data': 'aGk=', 'mimeType': 'image/png'}]
    assert out['structuredContent'] == {'count': 1}

    result['value'] = CallToolResult(content=[], isError=True)
    assert _call() == {'content': [{'type': 'text', 'text': 'MCP tool returned an error.'}], 'isError': True}

    result['value'] = McpNotConnected('Sign in required')
    failed = _call()
    assert failed['isError'] is True and 'Sign in required' in failed['content'][0]['text']

    result['value'] = RuntimeError('boom')
    assert 'boom' in _call()['content'][0]['text']


def test_structured_only_results_also_arrive_as_text(forwarded) -> None:
    client, server, _calls, result = forwarded
    server.trust = 'allow-all'
    result['value'] = CallToolResult(content=[], structuredContent={'count': 2}, isError=False)
    out = client.post(
        '/claude-bridge/servers/lin/mcp',
        headers=_EDITOR,
        json=_rpc('tools/call', {'name': 'list_issues', 'arguments': {}}),
    ).json()['result']
    assert out['content'] == [{'type': 'text', 'text': '{"count": 2}'}]
    assert out['structuredContent'] == {'count': 2}


def test_unknown_tools_and_dropped_connections_are_never_asked_or_called(
    forwarded, monkeypatch: pytest.MonkeyPatch
) -> None:
    client, server, calls, _result = forwarded
    server.trust = 'allow-all'

    def _call(name: str) -> str:
        r = client.post(
            '/claude-bridge/servers/lin/mcp',
            headers=_EDITOR,
            json=_rpc('tools/call', {'name': name, 'arguments': {}}),
        )
        out = r.json()['result']
        assert out['isError'] is True
        return out['content'][0]['text']

    # A name the server never listed is not guessed into a remote call, and has no trust to ask about.
    assert 'is not a tool on MCP server `Linear MCP`' in _call('drop_everything')
    assert 'A tool name is required' in _call('')
    assert client.get('/claude-bridge/servers/lin/trust', params={'tool': 'drop_everything'}).status_code == 409

    # The connection dropped after the turn listed its tools: nothing to approve, nothing stored
    # under the listed spelling (`create_issue` is `create.issue` on the server).
    monkeypatch.setattr(mcp_manager, 'server_tools', lambda _server_id: None)
    monkeypatch.setattr(mcp_manager, 'server_error', lambda _server_id: 'Sign in required')
    gone = client.get('/claude-bridge/servers/lin/trust', params={'tool': 'create_issue'})
    assert gone.status_code == 409 and 'Sign in required' in gone.json()['detail']
    assert 'is not connected. Sign in required' in _call('create_issue')
    assert calls == []


def test_sub_agents_without_the_mcp_group_get_no_forwarded_tools(forwarded) -> None:
    client, server, calls, _result = forwarded
    server.trust = 'allow-all'
    sub = {**_EDITOR, 'X-Valkade-Subagent': '1', 'X-Valkade-Allowed-Tool-Groups': 'read,search'}

    assert client.post('/claude-bridge/servers/lin/mcp', headers=sub, json=_rpc('tools/list')).json()['result'] == {
        'tools': []
    }
    refused = client.post(
        '/claude-bridge/servers/lin/mcp',
        headers=sub,
        json=_rpc('tools/call', {'name': 'list_issues', 'arguments': {}}),
    ).json()['result']
    assert refused['isError'] is True and 'not enabled for this sub-agent' in refused['content'][0]['text']
    assert calls == []

    # The `mcp` group (or no role at all) keeps them.
    allowed = {**sub, 'X-Valkade-Allowed-Tool-Groups': 'read,mcp'}
    ok = client.post(
        '/claude-bridge/servers/lin/mcp',
        headers=allowed,
        json=_rpc('tools/call', {'name': 'list_issues', 'arguments': {}}),
    ).json()['result']
    assert ok['isError'] is False
    assert len(calls) == 1
