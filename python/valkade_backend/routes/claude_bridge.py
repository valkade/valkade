"""Local Streamable HTTP MCP bridge exposing ValkAde workspace tools to Claude Code CLI.

Mounted on the authenticated Python sidecar at ``POST /claude-bridge/mcp``. Electron passes
a per-turn ``--mcp-config`` file with ``Authorization: Bearer <sidecar-token>`` plus
``X-Valkade-Session-Id``, ``X-Valkade-Workspace-Root``, ``X-Valkade-Workspace-Id``,
and ``X-Valkade-Apply-Mode`` headers.

Exposes only the curated ValkAde-only tool groups that Claude Code lacks natively:
- LSP intelligence (all ``LSP_READ_TOOLS``, plus ``lsp_rename_symbol`` when Editor mode is on)
- Integrated user terminal inspection (``check_user_terminals``)
- Semantic workspace retrieval (``retrieve_workspace_semantic``)
- App theme proposals (``propose_theme``), queuing UI ``theme_proposal`` cards for Electron to drain
- The durable assistant's memory (``MEMORY_TOOLS``), in its own conversation only
- What the assistant's front agent (``X-Valkade-Front-Agent: 1``) and its agents have for each other
  (:func:`~valkade_backend.tools.agent_tools.agent_tools`), by who asks
"""

from __future__ import annotations

import asyncio
import contextvars
import dataclasses
import logging
import threading
import uuid
from collections import deque
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request, Response
from fastapi.responses import JSONResponse

from valkade_backend.lang_agent.assistant_agents import begin_front_turn, front_prompt
from valkade_backend.lang_agent.subagents import (
    CONTINUE_WITH_REPORTS_TEXT,
    NO_NEW_REPORTS_TEXT,
    SubagentRun,
    bind_subagent_role,
    claim_subagent_report,
    drain_subagent_reports,
    enabled_subagent_roles,
    find_subagent_role,
    fork_subagent_session,
    format_subagent_reports,
    is_subagent_session_id,
    maybe_publish_results_ready,
    requeue_subagent_reports,
    start_subagent,
    subagent_report,
    subagent_session,
    subagents_enabled,
    unique_subagent_name,
    wait_for_runs,
)
from valkade_backend.memory.service import memory_service
from valkade_backend.session import state
from valkade_backend.theme.propose_theme import (
    PROPOSE_THEME_NAME,
    build_theme_proposal_payload,
    propose_theme_tool,
    validate_theme_proposal,
)
from valkade_backend.tools.agent_tools import agent_kind_of, agent_tools
from valkade_backend.tools.browser_tools import (
    BROWSER_ACTION_TOOL_NAMES,
    BROWSER_ACTION_TOOLS,
    BROWSER_READ_TOOLS,
    BROWSER_SCREENSHOT_NAME,
    capture_browser_screenshot,
)
from valkade_backend.tools.deferred_hitl import deferred_tool_hitl_bypass
from valkade_backend.tools.lsp_rename import LSP_RENAME_SYMBOL_NAME, lsp_rename_symbol
from valkade_backend.tools.lsp_tools import LSP_READ_TOOLS
from valkade_backend.tools.memory_tools import MEMORY_TOOLS
from valkade_backend.tools.semantic import RETRIEVE_WORKSPACE_SEMANTIC_NAME, retrieve_workspace_semantic
from valkade_backend.tools.spawn_subagent import (
    SPAWN_SUBAGENT_NAME,
    _background_started_text,
    _clean_name,
    bound_spawn_subagent_tool,
)
from valkade_backend.tools.subagent_control import (
    STOP_SUBAGENT_NAME,
    WAIT_FOR_SUBAGENTS_NAME,
    stop_subagent_tool,
    wait_for_subagents_tool,
)
from valkade_backend.tools.user_terminals import CHECK_USER_TERMINALS_NAME, check_user_terminals_tool

logger = logging.getLogger('valkade.claude_bridge')

router = APIRouter(prefix='/claude-bridge', tags=['claude-bridge'])

_DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26'
_SERVER_INFO = {'name': 'valkade', 'version': '0.6.2'}

# Keep MCP `tools/call` responses well under Claude Code's ~60s HTTP MCP timeout so a first-time
# CPU index build or long-running sub-agent never causes a silent MCP timeout.
_SEMANTIC_BRIDGE_WAIT_SEC = 15.0
_SEMANTIC_BRIDGE_BUILD_WAIT_SEC = 20.0
_SEMANTIC_BRIDGE_QUERY_TIMEOUT_SEC = 25.0
_SUBAGENT_BRIDGE_WAIT_SEC = 40.0

_MAX_PENDING_EVENTS_PER_SESSION = 32
_MAX_PENDING_EVENT_SESSIONS = 64
_PENDING_BRIDGE_EVENTS: dict[str, deque[dict[str, Any]]] = {}

_PROPOSE_THEME_MCP_DESCRIPTION = (
    'Propose a complete ValkAde UI theme the user can preview live and save from a card in chat. '
    'Pass `theme` = {name, mode: "dark"|"light", description?, tokens: {"--t-bg-deep", "--t-bg-surface", '
    '"--t-fg", "--t-primary", "--t-border", ...}, groups?: {"<category>.<name>": {tokens?, css?, '
    'background?: {opacity, fit}}}, monaco?: {base, colors, rules}} and a short `summary` (1-2 sentences). '
    'Unknown token names are dropped and reported in the tool response.'
)


def _enqueue_bridge_event(session_id: str, event: dict[str, Any]) -> None:
    q = _PENDING_BRIDGE_EVENTS.get(session_id)
    if q is None:
        while len(_PENDING_BRIDGE_EVENTS) >= _MAX_PENDING_EVENT_SESSIONS:
            oldest = next(iter(_PENDING_BRIDGE_EVENTS))
            _PENDING_BRIDGE_EVENTS.pop(oldest, None)
        q = deque(maxlen=_MAX_PENDING_EVENTS_PER_SESSION)
        _PENDING_BRIDGE_EVENTS[session_id] = q
    q.append(event)


def drain_bridge_events(session_id: str) -> list[dict[str, Any]]:
    """Pop all queued side-channel UI events (such as ``theme_proposal``) for *session_id*."""
    sid = (session_id or '').strip()
    if not sid:
        return []
    q = _PENDING_BRIDGE_EVENTS.pop(sid, None)
    return list(q) if q else []


def _parse_bool_header(request: Request, name: str) -> bool:
    raw = (request.headers.get(name) or '').strip().lower()
    return raw in ('1', 'true', 'yes', 'on')


#: Main sessions whose live Claude Code Plan-mode turn had its plan approved (``ExitPlanMode``).
_plan_approved_sessions: set[str] = set()
#: Main sessions whose live Agent-mode Claude Code turn switched itself into plan mode (``EnterPlanMode``).
_plan_entered_sessions: set[str] = set()


def _parse_allowed_tool_groups(request: Request) -> frozenset[str] | None:
    raw = (request.headers.get('x-valkade-allowed-tool-groups') or '').strip()
    if not raw:
        return None
    if raw == '__none__':
        return frozenset()
    return frozenset(part.strip().lower() for part in raw.split(',') if part.strip())


def _ensure_bridge_session_workspace(
    session_id: str,
    workspace_root: str,
    workspace_id: str,
    *,
    user_message_id: str = '',
    apply_mode: bool | None = None,
    auto_apply_mode: bool | None = None,
) -> None:
    """Ensure the Python session knows the active workspace and turn metadata even before any LangGraph turn."""
    sess = state.get_session(session_id)
    root = (workspace_root or '').strip()
    wid = (workspace_id or '').strip()
    umid = (user_message_id or '').strip()
    if root:
        try:
            resolved = str(Path(root).expanduser().resolve())
        except OSError:
            resolved = root
        if resolved != (sess.workspace_path or '').strip():
            sess.workspace_path = resolved
    if wid and wid != (sess.workspace_id or '').strip():
        sess.workspace_id = wid
    if umid:
        sess.current_user_message_id = umid
    if apply_mode is not None:
        sess.worker_apply_mode = bool(apply_mode)
    if auto_apply_mode is not None:
        sess.auto_apply_mode = bool(auto_apply_mode)


def _bridge_tools_for_request(
    *,
    apply_mode: bool,
    is_subagent: bool = False,
    allowed_tool_groups: frozenset[str] | None = None,
    subagent_tools: bool = True,
    plan_research: bool = False,
    allow_browser: bool = False,
    memory: bool = False,
    agent_kind: str = '',
) -> list[Any]:
    """Curated ValkAde-only tool list available for this Claude Code turn.

    ``agent_kind``: ``front`` for the assistant in front mode, or the kind of its agent that asks.
    """
    front = agent_kind == 'front'
    if front or agent_kind == 'lead':
        apply_mode = False

    def _group_allowed(group: str) -> bool:
        return allowed_tool_groups is None or group in allowed_tool_groups

    tools: list[Any] = []
    if _group_allowed('lsp'):
        tools.extend(LSP_READ_TOOLS)
    # Read-only sub-agents get no terminals, except ones researching for a planning main agent.
    if _group_allowed('commands') and (not is_subagent or apply_mode or plan_research or agent_kind == 'lead'):
        tools.append(check_user_terminals_tool)
    if _group_allowed('search'):
        tools.append(retrieve_workspace_semantic)
    tools.extend(agent_tools(agent_kind))
    if not is_subagent:
        if not front:
            tools.append(propose_theme_tool)
            if subagent_tools and subagents_enabled():
                tools.extend([bound_spawn_subagent_tool(), wait_for_subagents_tool, stop_subagent_tool])
        if memory:
            tools.extend(MEMORY_TOOLS)
    if apply_mode and _group_allowed('edit'):
        tools.append(lsp_rename_symbol)
    # The shared, logged-in browser is never handed to sub-agents; actions need Editor mode, except for the
    # front agent, which has no agent it could leave them to.
    if (
        allow_browser
        and not is_subagent
        and bool(getattr(state.runtime_config.tools, 'allow_browser_control', False))
    ):
        tools.extend(BROWSER_READ_TOOLS)
        if apply_mode or front:
            tools.extend(BROWSER_ACTION_TOOLS)
    return tools


_INTERNAL_SCHEMA_FIELDS = frozenset({'tool_call_id', 'config', 'callbacks'})


def _tool_input_schema(tool_obj: Any) -> dict[str, Any]:
    """Extract a clean JSON Schema ``object`` descriptor from a LangChain tool."""
    schema_model = getattr(tool_obj, 'tool_call_schema', None) or getattr(tool_obj, 'args_schema', None)
    if schema_model is not None and hasattr(schema_model, 'model_json_schema'):
        try:
            raw = schema_model.model_json_schema()
            if isinstance(raw, dict):
                raw_props = raw.get('properties', {})
                props = (
                    {k: v for k, v in raw_props.items() if k not in _INTERNAL_SCHEMA_FIELDS}
                    if isinstance(raw_props, dict)
                    else {}
                )
                out: dict[str, Any] = {
                    'type': 'object',
                    'properties': props,
                }
                if isinstance(raw.get('required'), list):
                    req = [k for k in raw['required'] if k not in _INTERNAL_SCHEMA_FIELDS]
                    if req:
                        out['required'] = req
                if isinstance(raw.get('$defs'), dict) and raw['$defs']:
                    out['$defs'] = raw['$defs']
                return out
        except Exception:
            logger.debug('Failed to derive JSON schema for tool %s', getattr(tool_obj, 'name', '?'), exc_info=True)
    return {'type': 'object', 'properties': {}}


def _mcp_tool_descriptor(tool_obj: Any) -> dict[str, Any]:
    name = str(getattr(tool_obj, 'name', '') or '')
    desc = _PROPOSE_THEME_MCP_DESCRIPTION if name == PROPOSE_THEME_NAME else str(getattr(tool_obj, 'description', '') or '')
    return {
        'name': name,
        'description': desc,
        'inputSchema': _tool_input_schema(tool_obj),
    }


def _jsonrpc_result(req_id: Any, result: dict[str, Any]) -> JSONResponse:
    return JSONResponse({'jsonrpc': '2.0', 'id': req_id, 'result': result})


def _jsonrpc_error(req_id: Any, code: int, message: str, *, status_code: int = 200) -> JSONResponse:
    return JSONResponse(
        {'jsonrpc': '2.0', 'id': req_id, 'error': {'code': code, 'message': message}},
        status_code=status_code,
    )


def _run_propose_theme_bridge(session_id: str, arguments: dict[str, Any]) -> tuple[str, bool]:
    """Validate a theme proposal and queue a ``theme_proposal`` UI card for Electron to drain."""
    theme = arguments.get('theme')
    summary = str(arguments.get('summary') or '')
    doc, notes = validate_theme_proposal(theme)
    if doc is None:
        return 'Tool error: ' + '; '.join(notes), True

    payload = build_theme_proposal_payload(doc, summary, notes)
    _enqueue_bridge_event(session_id, {'type': 'theme_proposal', 'themeProposal': payload})

    token_count = len(doc['tokens'])
    group_count = len(doc['groups'])
    summary_line = (
        f"Proposed theme \"{doc['name']}\" ({doc['mode']}, {token_count} tokens, {group_count} group override"
        f"{'' if group_count == 1 else 's'}"
        f"{', custom Monaco palette' if doc.get('monaco') else ''}). "
        'The user can preview, save, or dismiss it from the card in chat.'
    )
    if notes:
        ordered = sorted(notes, key=lambda n: '.css' not in n.split(':', 1)[0])
        shown = ordered[:8]
        more = f' (+{len(notes) - 8} more)' if len(notes) > 8 else ''
        summary_line += ' Dropped/adjusted: ' + '; '.join(shown) + more + '.'
    return summary_line, False


def _maybe_warmup_semantic_index(session_id: str) -> None:
    """Kick off background semantic indexing early if this workspace has no compatible index yet."""
    try:
        from valkade_backend.workspace_index.embeddings_factory import (
            embeddings_available,
            resolve_embedding_model_id,
        )
        from valkade_backend.workspace_index.incremental import schedule_semantic_index_background
        from valkade_backend.workspace_index.index_build import (
            _manifest_compatible,
            manifest_embedding_model_id,
            read_manifest,
        )
        from valkade_backend.workspace_index.paths import workspace_index_persist_dir

        sess = state.get_session(session_id)
        root_s = (sess.workspace_path or '').strip()
        if not root_s:
            return
        conn = state.get_main_connection()
        ok, _ = embeddings_available(conn)
        if not ok:
            return
        root = Path(root_s).resolve()
        wid = (sess.workspace_id or '').strip()
        pdir = workspace_index_persist_dir(wid, root)
        model = manifest_embedding_model_id(resolve_embedding_model_id(conn))
        if not _manifest_compatible(read_manifest(pdir), root=root, model=model, pdir=pdir):
            schedule_semantic_index_background(session_id, ensure_corpus=True)
    except Exception:
        logger.debug('Claude bridge semantic warmup skipped session=%s', session_id, exc_info=True)


async def _run_semantic_bridge(session_id: str, arguments: dict[str, Any]) -> tuple[str, bool]:
    """Run ``retrieve_workspace_semantic`` with bounded wait so MCP HTTP never times out on full builds."""
    from valkade_backend.workspace_index.embeddings_factory import (
        build_embedding_model,
        resolve_embedding_model_id,
    )
    from valkade_backend.workspace_index.index_build import (
        _manifest_compatible,
        load_or_rebuild_workspace_index,
        manifest_embedding_model_id,
        read_manifest,
        workspace_index_lock,
    )
    from valkade_backend.workspace_index.paths import workspace_index_persist_dir

    query = str(arguments.get('query') or '').strip()
    if not query:
        return 'Semantic index: empty query.', False
    try:
        top_k = max(1, min(int(arguments.get('top_k', 8)), 25))
    except (TypeError, ValueError):
        top_k = 8

    sess = state.get_session(session_id)
    root_s = (sess.workspace_path or '').strip()
    if not root_s:
        return 'Semantic index: no workspace is attached to this conversation.', False

    conn = state.get_main_connection()
    mid = resolve_embedding_model_id(conn)
    embed_model, err = build_embedding_model(conn)
    if embed_model is None:
        return err or 'Semantic index unavailable.', False

    root = Path(root_s).resolve()
    wid = (sess.workspace_id or '').strip()
    pdir = workspace_index_persist_dir(wid, root)
    model_id = manifest_embedding_model_id(mid)
    lock = workspace_index_lock(wid, root)

    def _probe_or_wait_for_lock(wait_sec: float) -> tuple[bool, bool]:
        """Return ``(acquired, has_compatible_manifest)`` without holding the lock on return."""
        acquired = lock.acquire(timeout=max(0.01, wait_sec))
        if not acquired:
            return False, False
        try:
            compatible = _manifest_compatible(read_manifest(pdir), root=root, model=model_id, pdir=pdir)
            return True, compatible
        finally:
            lock.release()

    acquired, compatible = await asyncio.to_thread(_probe_or_wait_for_lock, 0.05)
    if not acquired:
        # Another thread is currently building or reconciling this workspace's index.
        # Wait briefly in case it is almost done, then return promptly before MCP times out.
        acquired, compatible = await asyncio.to_thread(_probe_or_wait_for_lock, _SEMANTIC_BRIDGE_WAIT_SEC)
        if not acquired:
            return (
                'Semantic index is currently building in the background for this workspace '
                '(first-time indexing on large repos can take 1–3 minutes on CPU). '
                'Use Grep/Glob/Read for now and retry `retrieve_workspace_semantic` once indexing completes.'
            ), False

    if not compatible:
        # First-ever build: run it on a daemon background thread and wait briefly so small
        # workspaces still answer on the first call, while large ones never time out MCP.
        done_evt = threading.Event()
        build_error: list[str] = []

        def _build_in_bg() -> None:
            try:
                load_or_rebuild_workspace_index(
                    root,
                    wid,
                    embed_model,
                    fingerprint_override=None,
                    embedding_model_id=mid,
                )
            except Exception as exc:
                logger.warning('Background semantic build failed for %s', root, exc_info=True)
                build_error.append(f'{type(exc).__name__}: {exc}')
            finally:
                done_evt.set()

        threading.Thread(target=_build_in_bg, name='claude-bridge-semantic-build', daemon=True).start()
        finished = await asyncio.to_thread(done_evt.wait, _SEMANTIC_BRIDGE_BUILD_WAIT_SEC)
        if not finished:
            return (
                'Semantic index build started in the background for this workspace and is still indexing. '
                'Use Grep/Glob/Read for now and retry `retrieve_workspace_semantic` in a moment.'
            ), False
        if build_error:
            return f'Tool error: Semantic index build failed: {build_error[0]}', True

    # Index exists on disk (or just finished building): run the actual semantic query with a bounded wait.
    tok_sid = state.current_session_id.set(session_id)
    tok_apply = state.current_stream_apply_mode.set(False)
    tok_call = state.current_tool_call_id.set(f'claude-mcp-{uuid.uuid4().hex[:12]}')
    try:
        ctx = contextvars.copy_context()
        raw = await asyncio.wait_for(
            asyncio.to_thread(ctx.run, retrieve_workspace_semantic.invoke, {'query': query, 'top_k': top_k}),
            timeout=_SEMANTIC_BRIDGE_QUERY_TIMEOUT_SEC,
        )
        text = raw if isinstance(raw, str) else str(raw)
        return text, text.startswith('Tool error:')
    except asyncio.TimeoutError:
        return (
            'Semantic index is still updating in the background for this workspace. '
            'Use Grep/Glob/Read for now and retry `retrieve_workspace_semantic` shortly.'
        ), False
    except Exception as exc:
        logger.warning('Claude MCP bridge semantic retrieval failed: %s', exc, exc_info=True)
        return f'Tool error: {type(exc).__name__}: {exc}', True
    finally:
        state.current_tool_call_id.reset(tok_call)
        state.current_stream_apply_mode.reset(tok_apply)
        state.current_session_id.reset(tok_sid)


def _claude_cli_main_connection(*, model: str = '', effort: str = '') -> Any:
    """Resolve the active Claude CLI connection for this turn with any per-conversation model/effort pin."""
    base = next((c for c in state.runtime_config.connections if c.provider == 'claude-cli'), None)
    if base is None:
        return None
    updates: dict[str, Any] = {}
    clean_model = (model or '').strip()
    clean_effort = (effort or '').strip()
    if clean_model and clean_model != base.model:
        updates['model'] = clean_model
    if clean_effort and clean_effort != base.reasoning_effort:
        updates['reasoning_effort'] = clean_effort
    return dataclasses.replace(base, **updates) if updates else base


async def _run_spawn_subagent_bridge(
    session_id: str,
    arguments: dict[str, Any],
    *,
    apply_mode: bool,
    plan_research: bool = False,
    main_model: str = '',
    main_effort: str = '',
) -> tuple[str, bool]:
    """Spawn a ValkAde sub-agent from a Claude Code main turn with bounded wait under the MCP timeout."""
    parent = state.get_session(session_id)
    if parent.subagent_parent_session_id:
        return 'Tool error: sub-agents cannot start sub-agents; do the work yourself.', True

    task_text = str(arguments.get('task') or '').strip()
    if not task_text:
        return 'Tool error: `task` is empty; describe the whole job the sub-agent should do.', True

    name = str(arguments.get('name') or '')
    role_name = str(arguments.get('role') or '').strip()
    background = bool(arguments.get('background', False))

    role = None
    if role_name:
        role = find_subagent_role(role_name)
        if role is None:
            known = ', '.join(f'`{r.name.strip()}`' for r in enabled_subagent_roles()) or 'none'
            return (
                f'Tool error: no role named `{role_name}`. Roles: {known}. '
                'Omit `role` for a copy of yourself.',
                True,
            )

    main_cli_conn = _claude_cli_main_connection(model=main_model, effort=main_effort)
    conn_tok = state.current_connection_override.set(main_cli_conn) if main_cli_conn is not None else None
    try:
        binding = bind_subagent_role(role)
    finally:
        if conn_tok is not None:
            state.current_connection_override.reset(conn_tok)
    if binding.error:
        return binding.error, True

    label = unique_subagent_name(parent, _clean_name(name))
    child_id = uuid.uuid4().hex
    child = fork_subagent_session(session_id, parent, child_id, label, role)
    run = SubagentRun(
        parent_session_id=session_id,
        parent=parent,
        child_id=child_id,
        child=child,
        name=label,
        task_text=task_text,
        background=background,
        parent_turn_id=parent.current_user_message_id,
        apply_mode=bool(apply_mode) and not (role is not None and role.read_only),
        plan_research=bool(plan_research),
        role=role,
        connection=binding.connection,
        role_note=binding.note,
    )
    # No LangGraph parent stream will announce this spawn, so release the child to announce itself at once.
    run.announced.set()
    child_task = start_subagent(run)
    _enqueue_bridge_event(
        session_id,
        {'type': 'subagent_spawned', 'subagent': {'conversationId': child_id, 'name': label}},
    )

    note = f'{run.role_note}\n\n' if run.role_note else ''
    if run.background:
        return note + _background_started_text(run), False

    await wait_for_runs([run], timeout=_SUBAGENT_BRIDGE_WAIT_SEC)
    if child_task.done():
        report = claim_subagent_report(parent, child_id)
        return note + (report.text if report is not None else subagent_report(run)), False

    wait_sec = int(_SUBAGENT_BRIDGE_WAIT_SEC)
    return (
        f'{note}Sub-agent `{run.name}` (id {run.child_id}) is still running after {wait_sec}s and will continue '
        'in the background. If you have other work, keep going; otherwise end your turn instead of polling '
        '`wait_for_subagents` in a loop — ValkAde will automatically resume you with its report when it finishes.'
    ), False


async def _run_wait_for_subagents_bridge(session_id: str, arguments: dict[str, Any]) -> tuple[str, bool]:
    """Run ``wait_for_subagents`` with timeout clamped below Claude Code's ~60s HTTP MCP timeout."""
    raw_names = arguments.get('names')
    names = [str(n) for n in raw_names] if isinstance(raw_names, list) else None
    try:
        req_timeout = int(arguments.get('timeout_seconds', int(_SUBAGENT_BRIDGE_WAIT_SEC)))
    except (TypeError, ValueError):
        req_timeout = int(_SUBAGENT_BRIDGE_WAIT_SEC)
    clamped = max(1, min(req_timeout, int(_SUBAGENT_BRIDGE_WAIT_SEC)))

    tok_sid = state.current_session_id.set(session_id)
    tok_call = state.current_tool_call_id.set(f'claude-mcp-{uuid.uuid4().hex[:12]}')
    try:
        raw = await wait_for_subagents_tool.ainvoke({'names': names, 'timeout_seconds': clamped})
        text = raw if isinstance(raw, str) else str(raw)
        if 'Still running after' in text:
            text += (
                '\n\nTip: Do not poll `wait_for_subagents` in a loop — if you have no other work right now, '
                'end your turn and ValkAde will automatically resume you with their reports as soon as they finish.'
            )
        return text, text.startswith('Tool error:')
    except Exception as exc:
        logger.warning('Claude MCP bridge wait_for_subagents failed: %s', exc, exc_info=True)
        return f'Tool error: {type(exc).__name__}: {exc}', True
    finally:
        state.current_tool_call_id.reset(tok_call)
        state.current_session_id.reset(tok_sid)


async def _run_browser_screenshot_bridge(
    session_id: str,
    arguments: dict[str, Any],
) -> tuple[list[dict[str, Any]], bool]:
    """Capture a live browser screenshot and return MCP text + image content blocks."""
    tok_sid = state.current_session_id.set(session_id)
    tok_call = state.current_tool_call_id.set(f'claude-mcp-{uuid.uuid4().hex[:12]}')
    tok_bypass = deferred_tool_hitl_bypass.set(True)
    try:
        tab_id = str(arguments.get('tab_id') or '')
        ref = str(arguments.get('ref') or '')
        full_page = arguments.get('full_page', False)
        focus = str(arguments.get('focus') or '')
        summary, payload = await capture_browser_screenshot(
            tab_id=tab_id,
            ref=ref,
            full_page=full_page,
            focus=focus,
            assume_vision=True,
        )
        is_err = summary.startswith('Tool error:')
        content: list[dict[str, Any]] = [{'type': 'text', 'text': summary}]
        if not is_err and payload is not None and ',' in payload.data_url:
            raw_b64 = payload.data_url.split(',', 1)[1]
            content.append({'type': 'image', 'data': raw_b64, 'mimeType': payload.mime_type})
        return content, is_err
    except Exception as exc:
        logger.warning('Claude MCP bridge browser_screenshot failed: %s', exc, exc_info=True)
        return [{'type': 'text', 'text': f'Tool error: {type(exc).__name__}: {exc}'}], True
    finally:
        deferred_tool_hitl_bypass.reset(tok_bypass)
        state.current_tool_call_id.reset(tok_call)
        state.current_session_id.reset(tok_sid)


async def _invoke_bridge_tool(
    tool_obj: Any,
    tool_name: str,
    arguments: dict[str, Any],
    *,
    session_id: str,
    apply_mode: bool,
    plan_research: bool = False,
    main_model: str = '',
    main_effort: str = '',
) -> tuple[list[dict[str, Any]], bool]:
    """Invoke one ValkAde tool with session/apply-mode ContextVars bound."""
    if tool_name == BROWSER_SCREENSHOT_NAME:
        return await _run_browser_screenshot_bridge(session_id, arguments)
    if tool_name == PROPOSE_THEME_NAME:
        text, is_err = _run_propose_theme_bridge(session_id, arguments)
        return [{'type': 'text', 'text': text}], is_err
    if tool_name == RETRIEVE_WORKSPACE_SEMANTIC_NAME:
        text, is_err = await _run_semantic_bridge(session_id, arguments)
        return [{'type': 'text', 'text': text}], is_err
    if tool_name == SPAWN_SUBAGENT_NAME:
        text, is_err = await _run_spawn_subagent_bridge(
            session_id,
            arguments,
            apply_mode=apply_mode,
            plan_research=plan_research,
            main_model=main_model,
            main_effort=main_effort,
        )
        return [{'type': 'text', 'text': text}], is_err
    if tool_name == WAIT_FOR_SUBAGENTS_NAME:
        text, is_err = await _run_wait_for_subagents_bridge(session_id, arguments)
        return [{'type': 'text', 'text': text}], is_err

    tok_sid = state.current_session_id.set(session_id)
    tok_apply = state.current_stream_apply_mode.set(apply_mode)
    tok_call = state.current_tool_call_id.set(f'claude-mcp-{uuid.uuid4().hex[:12]}')
    # Claude Code already approved this call (its own card, or bypassPermissions under Auto Run);
    # staging a second ValkAde card here would never be read on the CLI path.
    tok_bypass = deferred_tool_hitl_bypass.set(True)
    try:
        if getattr(tool_obj, 'coroutine', None) is not None:
            raw = await tool_obj.ainvoke(arguments)
        else:
            ctx = contextvars.copy_context()
            raw = await asyncio.to_thread(ctx.run, tool_obj.invoke, arguments)
        text = raw if isinstance(raw, str) else str(raw)
        is_err = text.startswith('Tool error:')
        return [{'type': 'text', 'text': text}], is_err
    except Exception as exc:
        logger.warning('Claude MCP bridge tool %s failed: %s', tool_name, exc, exc_info=True)
        return [{'type': 'text', 'text': f'Tool error: {type(exc).__name__}: {exc}'}], True
    finally:
        deferred_tool_hitl_bypass.reset(tok_bypass)
        state.current_tool_call_id.reset(tok_call)
        state.current_stream_apply_mode.reset(tok_apply)
        state.current_session_id.reset(tok_sid)


@router.get('/mcp')
async def claude_bridge_mcp_get() -> Response:
    """Stateless Streamable HTTP server: no server-initiated GET SSE stream."""
    return Response(status_code=405, headers={'Allow': 'POST, DELETE'})


@router.delete('/mcp')
async def claude_bridge_mcp_delete() -> JSONResponse:
    return JSONResponse({'ok': True})


@router.post('/mcp')
async def claude_bridge_mcp_post(request: Request) -> Response:
    """Handle one JSON-RPC 2.0 MCP message from Claude Code CLI."""
    try:
        body = await request.json()
    except Exception:
        return _jsonrpc_error(None, -32700, 'Parse error', status_code=400)

    if not isinstance(body, dict) or body.get('jsonrpc') != '2.0':
        return _jsonrpc_error(None, -32600, 'Invalid JSON-RPC 2.0 request', status_code=400)

    method = body.get('method')
    req_id = body.get('id')
    params = body.get('params') if isinstance(body.get('params'), dict) else {}

    # JSON-RPC notifications (no `id`) receive 202 Accepted with an empty body.
    if 'id' not in body or req_id is None:
        return Response(status_code=202)

    if not isinstance(method, str) or not method:
        return _jsonrpc_error(req_id, -32600, 'Missing method')

    if method == 'initialize':
        client_ver = params.get('protocolVersion')
        protocol_version = (
            client_ver.strip()
            if isinstance(client_ver, str) and client_ver.strip()
            else _DEFAULT_MCP_PROTOCOL_VERSION
        )
        return _jsonrpc_result(
            req_id,
            {
                'protocolVersion': protocol_version,
                'capabilities': {'tools': {}},
                'serverInfo': _SERVER_INFO,
            },
        )

    if method == 'ping':
        return _jsonrpc_result(req_id, {})

    session_id = (request.headers.get('x-valkade-session-id') or '').strip() or 'claude-bridge-default'
    workspace_root = (request.headers.get('x-valkade-workspace-root') or '').strip()
    workspace_id = (request.headers.get('x-valkade-workspace-id') or '').strip()
    user_message_id = (request.headers.get('x-valkade-user-message-id') or '').strip()
    main_model = (request.headers.get('x-valkade-model') or '').strip()
    main_effort = (request.headers.get('x-valkade-effort') or '').strip()
    apply_mode = _parse_bool_header(request, 'x-valkade-apply-mode')
    auto_apply_raw = request.headers.get('x-valkade-auto-apply')
    auto_apply_mode = _parse_bool_header(request, 'x-valkade-auto-apply') if auto_apply_raw is not None else None
    allow_browser = _parse_bool_header(request, 'x-valkade-allow-browser')
    is_subagent = _parse_bool_header(request, 'x-valkade-subagent')
    allowed_tool_groups = _parse_allowed_tool_groups(request) if is_subagent else None
    # Main turns that leave delegation to Claude Code's native `Agent` send `X-Valkade-Subagent-Tools: 0`.
    subagent_tools = request.headers.get('x-valkade-subagent-tools') is None or _parse_bool_header(
        request, 'x-valkade-subagent-tools'
    )
    # A Plan-mode turn (or an Agent turn that entered plan mode) lists its post-approval tools, but
    # only applies changes once the plan is approved.
    plan_pending = (
        not is_subagent
        and (_parse_bool_header(request, 'x-valkade-plan-mode') or session_id in _plan_entered_sessions)
        and session_id not in _plan_approved_sessions
    )
    known = state.sessions.get(session_id)
    agent_kind = ''
    if known is not None and known.assistant_agent is not None:
        agent_kind = agent_kind_of(known)
        is_subagent = True
    elif not is_subagent and _parse_bool_header(request, 'x-valkade-front-agent') and subagents_enabled():
        agent_kind = 'front'
        front_session = known if known is not None else state.get_session(session_id)
        front_session.front_agent = True
        # The headers have the user's own model and effort; the turn itself runs on the lowest.
        front_session.front_connection = _claude_cli_main_connection(model=main_model, effort=main_effort)
    if agent_kind in ('front', 'lead'):
        apply_mode = False
        plan_pending = False
    plan_research = is_subagent and _parse_bool_header(request, 'x-valkade-plan-research')
    effective_apply = apply_mode and not plan_pending

    if is_subagent_session_id(session_id) and subagent_session(session_id) is None:
        if method == 'tools/list':
            return _jsonrpc_result(req_id, {'tools': []})
        if method == 'tools/call':
            return _jsonrpc_result(
                req_id,
                {
                    'content': [{'type': 'text', 'text': 'Tool error: sub-agent session has already ended.'}],
                    'isError': True,
                },
            )

    tools = _bridge_tools_for_request(
        apply_mode=apply_mode,
        is_subagent=is_subagent,
        allowed_tool_groups=allowed_tool_groups,
        subagent_tools=subagent_tools,
        plan_research=plan_research,
        allow_browser=allow_browser,
        memory=memory_service.available_in(session_id),
        agent_kind=agent_kind,
    )

    if method == 'tools/list':
        if workspace_root or user_message_id or auto_apply_mode is not None:
            _ensure_bridge_session_workspace(
                session_id,
                workspace_root,
                workspace_id,
                user_message_id=user_message_id,
                apply_mode=effective_apply,
                auto_apply_mode=auto_apply_mode,
            )
            if workspace_root and (allowed_tool_groups is None or 'search' in allowed_tool_groups):
                _maybe_warmup_semantic_index(session_id)
        return _jsonrpc_result(req_id, {'tools': [_mcp_tool_descriptor(t) for t in tools]})

    if method == 'tools/call':
        tool_name = str(params.get('name') or '').strip()
        raw_args = params.get('arguments')
        arguments = raw_args if isinstance(raw_args, dict) else {}
        tool_map = {str(getattr(t, 'name', '')): t for t in tools}
        tool_obj = tool_map.get(tool_name)
        if tool_obj is None:
            return _jsonrpc_result(
                req_id,
                {
                    'content': [{'type': 'text', 'text': f'Tool error: `{tool_name}` is not enabled for this turn.'}],
                    'isError': True,
                },
            )
        if plan_pending and (tool_name == LSP_RENAME_SYMBOL_NAME or tool_name in BROWSER_ACTION_TOOL_NAMES):
            return _jsonrpc_result(
                req_id,
                {
                    'content': [
                        {
                            'type': 'text',
                            'text': f'Tool error: `{tool_name}` is available once the user approves your plan.',
                        }
                    ],
                    'isError': True,
                },
            )
        _ensure_bridge_session_workspace(
            session_id,
            workspace_root,
            workspace_id,
            user_message_id=user_message_id,
            apply_mode=effective_apply,
            auto_apply_mode=auto_apply_mode,
        )
        content, is_err = await _invoke_bridge_tool(
            tool_obj,
            tool_name,
            arguments,
            session_id=session_id,
            apply_mode=effective_apply,
            plan_research=plan_pending,
            main_model=main_model,
            main_effort=main_effort,
        )
        return _jsonrpc_result(
            req_id,
            {
                'content': content,
                'isError': is_err,
            },
        )

    return _jsonrpc_error(req_id, -32601, f'Method not found: {method}')


@router.post('/events/drain')
async def claude_bridge_drain_events(request: Request) -> JSONResponse:
    """Drain side-channel UI events (such as ``theme_proposal`` cards) for one conversation."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    raw_sid = ''
    if isinstance(body, dict):
        raw_sid = str(body.get('session_id') or body.get('sessionId') or '').strip()
    return JSONResponse({'events': drain_bridge_events(raw_sid)})


@router.post('/turn/begin')
async def claude_bridge_turn_begin(request: Request) -> JSONResponse:
    """Mark a Claude Code CLI main turn as live so sub-agent reports wait until it ends (or are claimed)."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    sid = str(body.get('session_id') or body.get('sessionId') or '').strip()
    if not sid:
        return JSONResponse({'ok': False}, status_code=400)
    workspace_root = str(body.get('workspace_root') or body.get('workspaceRoot') or '').strip()
    workspace_id = str(body.get('workspace_id') or body.get('workspaceId') or '').strip()
    user_message_id = str(body.get('user_message_id') or body.get('userMessageId') or '').strip()
    apply_raw = body.get('apply_mode') if 'apply_mode' in body else body.get('applyMode')
    auto_raw = body.get('auto_apply_mode') if 'auto_apply_mode' in body else body.get('autoApplyMode')
    _ensure_bridge_session_workspace(
        sid,
        workspace_root,
        workspace_id,
        user_message_id=user_message_id,
        apply_mode=bool(apply_raw) if apply_raw is not None else None,
        auto_apply_mode=bool(auto_raw) if auto_raw is not None else None,
    )
    sess = state.get_session(sid)
    if not sess.subagent_parent_session_id:
        if sess.subagent_live_turns == 0:
            sess.subagent_turn_reports.clear()
        sess.subagent_live_turns += 1
        _plan_approved_sessions.discard(sid)
        _plan_entered_sessions.discard(sid)
    front = bool(body.get('front_agent') or body.get('frontAgent')) and begin_front_turn(
        sess,
        projects=body.get('projects') if isinstance(body.get('projects'), list) else None,
        # Its tool calls bring the user's model and effort with them.
        connection=_claude_cli_main_connection(),
        user_text=str(body.get('user_text') or body.get('userText') or ''),
    )
    sess.front_agent = front
    return JSONResponse(
        {'ok': True, 'front_agent': front, 'agent_prompt': front_prompt(sess, claude_code=True) if front else ''}
    )


@router.post('/turn/plan-approved')
async def claude_bridge_turn_plan_approved(request: Request) -> JSONResponse:
    """Unlock a Plan-mode Claude Code turn after the user approves its plan (edits and writable sub-agents)."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    sid = str(body.get('session_id') or body.get('sessionId') or '').strip()
    if not sid:
        return JSONResponse({'ok': False}, status_code=400)
    sess = state.get_session(sid)
    if sess.subagent_parent_session_id:
        return JSONResponse({'ok': False}, status_code=400)
    _plan_approved_sessions.add(sid)
    _plan_entered_sessions.discard(sid)
    sess.worker_apply_mode = True
    return JSONResponse({'ok': True})


@router.post('/turn/plan-entered')
async def claude_bridge_turn_plan_entered(request: Request) -> JSONResponse:
    """An Agent-mode Claude Code turn entered plan mode: hold changes back until its plan is approved."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    sid = str(body.get('session_id') or body.get('sessionId') or '').strip()
    if not sid:
        return JSONResponse({'ok': False}, status_code=400)
    sess = state.get_session(sid)
    if sess.subagent_parent_session_id:
        return JSONResponse({'ok': False}, status_code=400)
    _plan_entered_sessions.add(sid)
    _plan_approved_sessions.discard(sid)
    sess.worker_apply_mode = False
    return JSONResponse({'ok': True})


@router.post('/turn/end')
async def claude_bridge_turn_end(request: Request) -> JSONResponse:
    """Finish a Claude Code CLI main turn and announce any waiting sub-agent reports."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    sid = str(body.get('session_id') or body.get('sessionId') or '').strip()
    if not sid:
        return JSONResponse({'ok': False}, status_code=400)
    requeue = bool(body.get('requeue_reports') or body.get('requeueReports'))
    failed = bool(body.get('failed'))
    sess = state.sessions.get(sid)
    if sess is not None and not sess.subagent_parent_session_id:
        sess.subagent_live_turns = max(0, sess.subagent_live_turns - 1)
        if requeue and sess.subagent_turn_reports:
            requeue_subagent_reports(sess, sess.subagent_turn_reports)
        if sess.subagent_live_turns == 0:
            sess.subagent_turn_reports.clear()
            _plan_approved_sessions.discard(sid)
            _plan_entered_sessions.discard(sid)
        if not requeue and not failed:
            maybe_publish_results_ready(sid, ending_turn=True)
    return JSONResponse({'ok': True})


@router.post('/subagent-reports/drain')
async def claude_bridge_drain_subagent_reports(request: Request) -> JSONResponse:
    """Drain waiting sub-agent reports as a formatted prompt for a resumed Claude Code CLI turn."""
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict):
        body = {}
    sid = str(body.get('session_id') or body.get('sessionId') or '').strip()
    raw_closing = body.get('include_closing') if 'include_closing' in body else body.get('includeClosing')
    include_closing = True if raw_closing is None else bool(raw_closing)
    sess = state.sessions.get(sid) if sid else None
    if sess is None or sess.subagent_parent_session_id:
        return JSONResponse({'count': 0, 'text': NO_NEW_REPORTS_TEXT if include_closing else ''})
    reports = drain_subagent_reports(sess)
    if not reports:
        return JSONResponse({'count': 0, 'text': NO_NEW_REPORTS_TEXT if include_closing else ''})
    closing = CONTINUE_WITH_REPORTS_TEXT if include_closing else ''
    return JSONResponse(
        {
            'count': len(reports),
            'text': format_subagent_reports(reports, closing=closing),
        }
    )


__all__ = [
    'CHECK_USER_TERMINALS_NAME',
    'LSP_RENAME_SYMBOL_NAME',
    'PROPOSE_THEME_NAME',
    'RETRIEVE_WORKSPACE_SEMANTIC_NAME',
    'SPAWN_SUBAGENT_NAME',
    'STOP_SUBAGENT_NAME',
    'WAIT_FOR_SUBAGENTS_NAME',
    'drain_bridge_events',
    'router',
]
