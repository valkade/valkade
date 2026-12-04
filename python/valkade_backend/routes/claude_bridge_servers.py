"""Settings → MCP servers forwarded to Claude Code CLI through the ValkAde bridge.

Each enabled server becomes its own Claude Code MCP server (``valkade-<name>``) at
``POST /claude-bridge/servers/{server_id}/mcp``, so its tools read ``mcp__valkade-<name>__<tool>``.
Calls go through ValkAde's live connection (:mod:`valkade_backend.mcp.manager`): OAuth sign-in,
token refresh, and per-server trust stay in one place for every provider.

Trust: the bridge only runs a tool the server's trust allows (Allow all, or a remembered Allow).
Electron asks first (``GET .../trust``) and shows ValkAde's MCP card, which stores the user's
answer before Claude Code calls the tool. Like the LangGraph runtime, tools only run on turns that
may change things (Editor mode, and in Plan mode only after the plan is approved).
"""

from __future__ import annotations

import json
import logging
from typing import Any

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from valkade_backend.domain import RuntimeMcpServer
from valkade_backend.lang_agent.subagents import is_subagent_session_id, subagent_session
from valkade_backend.mcp.manager import McpNotConnected, mcp_manager
from valkade_backend.mcp.names import claude_bridge_server_key, claude_bridge_tool_name
from valkade_backend.mcp.trust import denial_message, find_mcp_server, trust_decision
from valkade_backend.routes.claude_bridge import (
    _DEFAULT_MCP_PROTOCOL_VERSION,
    _jsonrpc_error,
    _jsonrpc_result,
    _parse_allowed_tool_groups,
    _parse_bool_header,
    _plan_approved_sessions,
    _plan_entered_sessions,
)
from valkade_backend.session import state

logger = logging.getLogger('valkade.claude_bridge.servers')

router = APIRouter(prefix='/claude-bridge/servers', tags=['claude-bridge'])

#: First ``tools/list`` of a turn may start the connection; stay well under Claude Code's MCP timeout.
_CONNECT_WAIT_SEC = 15.0
#: Text stand-in for a result that only carries ``structuredContent``.
_STRUCTURED_TEXT_MAX = 20_000


def _enabled_server(server_id: str) -> RuntimeMcpServer | None:
    server = find_mcp_server(server_id)
    if server is None or not server.enabled:
        return None
    return server


def _label(server: RuntimeMcpServer) -> str:
    return (server.name or server.id).strip() or 'MCP server'


def _exposed_tools(server_id: str) -> dict[str, Any]:
    """Listed name → remote tool. The first remote tool wins if two names sanitize alike."""

    exposed: dict[str, Any] = {}
    for tool in mcp_manager.server_tools(server_id) or []:
        remote = str(getattr(tool, 'name', '') or '').strip()
        if not remote:
            continue
        exposed.setdefault(claude_bridge_tool_name(remote), tool)
    return exposed


def _remote_tool_name(server_id: str, listed_name: str) -> str | None:
    """Remote name of a listed tool, or ``None`` when the server is not connected or has no such tool.

    Trust is stored under the remote name, so a name that cannot be resolved is never guessed: a
    decision saved under the listed spelling would not match the tool the user was asked about.
    """

    tool = _exposed_tools(server_id).get(listed_name)
    remote = str(getattr(tool, 'name', '') or '').strip() if tool is not None else ''
    return remote or None


def _unavailable_reason(server: RuntimeMcpServer, listed_name: str) -> str:
    """Why ``listed_name`` cannot run on ``server`` right now."""

    label = _label(server)
    if mcp_manager.server_tools(server.id) is None:
        detail = mcp_manager.server_error(server.id).strip()
        return f'MCP server `{label}` is not connected.' + (f' {detail}' if detail else '')
    if not listed_name:
        return 'A tool name is required.'
    return f'`{listed_name}` is not a tool on MCP server `{label}`.'


def _refused_subagent(request: Request) -> str:
    """Why a sub-agent request may not use forwarded servers; empty when it may (or is a main turn)."""

    session_id = (request.headers.get('x-valkade-session-id') or '').strip()
    if is_subagent_session_id(session_id) and subagent_session(session_id) is None:
        return 'sub-agent session has already ended.'
    if _parse_bool_header(request, 'x-valkade-subagent'):
        groups = _parse_allowed_tool_groups(request)
        if groups is not None and 'mcp' not in groups:
            return 'MCP tools are not enabled for this sub-agent.'
    return ''


def _tool_descriptor(listed_name: str, tool: Any) -> dict[str, Any]:
    schema = getattr(tool, 'inputSchema', None)
    descriptor: dict[str, Any] = {
        'name': listed_name,
        'description': str(getattr(tool, 'description', '') or ''),
        'inputSchema': schema if isinstance(schema, dict) and schema else {'type': 'object', 'properties': {}},
    }
    title = getattr(tool, 'title', None)
    if title:
        descriptor['title'] = str(title)
    annotations = getattr(tool, 'annotations', None)
    if annotations is not None and hasattr(annotations, 'model_dump'):
        dumped = annotations.model_dump(mode='json', by_alias=True, exclude_none=True)
        if dumped:
            descriptor['annotations'] = dumped
    return descriptor


def _content_blocks(result: Any) -> list[dict[str, Any]]:
    blocks: list[dict[str, Any]] = []
    for block in getattr(result, 'content', None) or []:
        if hasattr(block, 'model_dump'):
            blocks.append(block.model_dump(mode='json', by_alias=True, exclude_none=True))
    return blocks


def _tool_error(req_id: Any, text: str) -> JSONResponse:
    return _jsonrpc_result(req_id, {'content': [{'type': 'text', 'text': f'Tool error: {text}'}], 'isError': True})


@router.get('')
async def claude_bridge_servers() -> JSONResponse:
    """Enabled Settings → MCP servers, with the Claude Code server name each is attached under."""

    used: set[str] = set()
    rows = []
    for server in state.runtime_config.mcp_servers:
        if not server.enabled:
            continue
        rows.append({'id': server.id, 'name': _label(server), 'key': claude_bridge_server_key(server.name, server.id, used)})
    return JSONResponse({'servers': rows})


@router.get('/{server_id}/trust')
async def claude_bridge_server_trust(server_id: str, tool: str = '') -> JSONResponse:
    """What the user decided for one tool: ``allow``, ``deny``, or ``ask`` (show ValkAde's MCP card)."""

    server = _enabled_server(server_id)
    if server is None:
        return JSONResponse({'detail': 'MCP server is not configured.'}, status_code=404)
    listed = (tool or '').strip()
    if not listed:
        return JSONResponse({'detail': 'A tool name is required.'}, status_code=400)
    remote = _remote_tool_name(server.id, listed)
    if remote is None:
        # Not connected (or no such tool): the call cannot run, so there is nothing to ask the user.
        return JSONResponse({'detail': _unavailable_reason(server, listed)}, status_code=409)
    return JSONResponse({'decision': trust_decision(server, remote), 'name': _label(server), 'tool': remote})


@router.get('/{server_id}/mcp')
async def claude_bridge_server_mcp_get(server_id: str) -> Response:
    return Response(status_code=405, headers={'Allow': 'POST, DELETE'})


@router.delete('/{server_id}/mcp')
async def claude_bridge_server_mcp_delete(server_id: str) -> JSONResponse:
    return JSONResponse({'ok': True})


@router.post('/{server_id}/mcp')
async def claude_bridge_server_mcp_post(server_id: str, request: Request) -> Response:
    """One JSON-RPC 2.0 message from Claude Code for a forwarded server."""

    try:
        body = await request.json()
    except Exception:
        return _jsonrpc_error(None, -32700, 'Parse error', status_code=400)
    if not isinstance(body, dict) or body.get('jsonrpc') != '2.0':
        return _jsonrpc_error(None, -32600, 'Invalid JSON-RPC 2.0 request', status_code=400)

    method = body.get('method')
    req_id = body.get('id')
    params = body.get('params') if isinstance(body.get('params'), dict) else {}
    if 'id' not in body or req_id is None:
        return Response(status_code=202)
    if not isinstance(method, str) or not method:
        return _jsonrpc_error(req_id, -32600, 'Missing method')

    server = _enabled_server(server_id)

    if method == 'initialize':
        client_ver = params.get('protocolVersion')
        protocol_version = (
            client_ver.strip() if isinstance(client_ver, str) and client_ver.strip() else _DEFAULT_MCP_PROTOCOL_VERSION
        )
        name = f'valkade:{_label(server)}' if server is not None else 'valkade:mcp'
        return _jsonrpc_result(
            req_id,
            {
                'protocolVersion': protocol_version,
                'capabilities': {'tools': {}},
                'serverInfo': {'name': name, 'version': '1'},
            },
        )
    if method == 'ping':
        return _jsonrpc_result(req_id, {})

    refused = _refused_subagent(request) if method in ('tools/list', 'tools/call') else ''

    if method == 'tools/list':
        if server is None or refused:
            return _jsonrpc_result(req_id, {'tools': []})
        await mcp_manager.ensure_server(server.id, _CONNECT_WAIT_SEC)
        tools = [_tool_descriptor(name, tool) for name, tool in _exposed_tools(server.id).items()]
        return _jsonrpc_result(req_id, {'tools': tools})

    if method == 'tools/call':
        listed = str(params.get('name') or '').strip()
        raw_args = params.get('arguments')
        arguments = raw_args if isinstance(raw_args, dict) else {}
        if server is None:
            return _tool_error(req_id, 'this MCP server is no longer enabled in ValkAde.')
        if refused:
            return _tool_error(req_id, refused)

        session_id = (request.headers.get('x-valkade-session-id') or '').strip()
        is_subagent = _parse_bool_header(request, 'x-valkade-subagent')
        plan_pending = (
            not is_subagent
            and (_parse_bool_header(request, 'x-valkade-plan-mode') or session_id in _plan_entered_sessions)
            and session_id not in _plan_approved_sessions
        )
        if plan_pending:
            return _tool_error(req_id, f'`{listed}` is available once the user approves your plan.')
        if not _parse_bool_header(request, 'x-valkade-apply-mode'):
            return _tool_error(req_id, 'MCP tools need Editor mode in ValkAde.')

        remote = _remote_tool_name(server.id, listed)
        if remote is None:
            return _tool_error(req_id, _unavailable_reason(server, listed))
        decision = trust_decision(server, remote)
        if decision == 'deny':
            return _tool_error(req_id, denial_message(_label(server), remote))
        if decision == 'ask':
            return _tool_error(
                req_id,
                f'`{remote}` on `{_label(server)}` needs the user\'s approval. The user can allow it from the '
                'approval card in ValkAde or in Settings → MCP.',
            )

        try:
            result = await mcp_manager.call_tool_raw(server.id, remote, arguments)
        except McpNotConnected as exc:
            return _tool_error(req_id, str(exc))
        except Exception as exc:
            logger.info('forwarded mcp tool call failed server=%s tool=%s', server.id, remote)
            return _tool_error(req_id, f'MCP tool `{remote}` failed: {type(exc).__name__}: {exc}')

        is_error = bool(getattr(result, 'isError', False))
        content = _content_blocks(result)
        payload: dict[str, Any] = {'content': content, 'isError': is_error}
        structured = getattr(result, 'structuredContent', None)
        if structured is not None:
            payload['structuredContent'] = structured
        if not content:
            # Clients that only read ``content`` still get the structured result, as JSON text.
            text = ''
            if structured is not None:
                try:
                    text = json.dumps(structured, ensure_ascii=False)
                except (TypeError, ValueError):
                    text = ''
                if len(text) > _STRUCTURED_TEXT_MAX:
                    text = text[:_STRUCTURED_TEXT_MAX] + '... [truncated]'
            payload['content'] = [
                {'type': 'text', 'text': text or ('MCP tool returned an error.' if is_error else '(empty)')}
            ]
        return _jsonrpc_result(req_id, payload)

    return _jsonrpc_error(req_id, -32601, f'Method not found: {method}')


__all__ = ['router']
