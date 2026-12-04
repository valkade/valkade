"""Bound MCP tool names. Prefixed so they cannot collide with ValkAde tools."""

from __future__ import annotations

import hashlib
import re

MCP_TOOL_PREFIX = 'mcp__'
_MAX_LEN = 64
_SAFE = re.compile(r'[^A-Za-z0-9_-]+')


def sanitize_mcp_token(raw: str) -> str:
    """Collapse a server id or remote tool name to a tool-name token."""

    text = _SAFE.sub('_', (raw or '').strip()).strip('_')
    return text or 'tool'


def bound_mcp_tool_name(server_id: str, tool_name: str) -> str:
    """Return ``mcp__{serverId}__{toolName}``, shortened when the pair is too long."""

    sid = sanitize_mcp_token(server_id)
    tool = sanitize_mcp_token(tool_name)
    name = f'{MCP_TOOL_PREFIX}{sid}__{tool}'
    if len(name) <= _MAX_LEN:
        return name
    digest = hashlib.sha256(name.encode('utf-8')).hexdigest()[:8]
    keep = _MAX_LEN - len(digest) - 1
    return f'{name[:keep]}_{digest}'


def is_mcp_tool_name(name: str) -> bool:
    return (name or '').startswith(MCP_TOOL_PREFIX)


#: Claude Code server names for Settings → MCP servers forwarded through the bridge. Never equal to
#: ``valkade`` (the bridge's own tools), so ``mcp__valkade__*`` stays ValkAde's built-in tools.
CLAUDE_BRIDGE_SERVER_PREFIX = 'valkade-'
_BRIDGE_SLUG_MAX = 20
_BRIDGE_SLUG_UNSAFE = re.compile(r'[^a-z0-9]+')


def claude_bridge_server_key(name: str, server_id: str, used: set[str]) -> str:
    """Claude Code MCP server name for one forwarded server, e.g. ``valkade-linear``.

    Only ``[a-z0-9-]``, so Claude Code's tool names read ``mcp__valkade-linear__<tool>`` unchanged
    and the key never contains the ``__`` separator. Short, to leave room for the tool name.
    """

    def _slug(raw: str) -> str:
        return _BRIDGE_SLUG_UNSAFE.sub('-', (raw or '').strip().lower()).strip('-')[:_BRIDGE_SLUG_MAX].strip('-')

    slug = _slug(name) or _slug(server_id) or 'mcp'
    key = f'{CLAUDE_BRIDGE_SERVER_PREFIX}{slug}'
    suffix = 2
    while key in used:
        key = f'{CLAUDE_BRIDGE_SERVER_PREFIX}{slug}-{suffix}'
        suffix += 1
    used.add(key)
    return key


def claude_bridge_tool_name(remote_name: str) -> str:
    """Tool name the bridge lists for a remote tool: Claude Code's own name rules (``[A-Za-z0-9_-]``)."""

    return sanitize_mcp_token(remote_name)
