"""Session-scoped inject-once helpers for context packs."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from valkade_backend.context_packs.registry import ContextPack, get_pack, list_packs, packs_for_tool
from valkade_backend.domain import SessionState


def _stringify_content(content: Any) -> str:
    """Local stringify to avoid importing ``llm.messages`` at module load (circular import)."""
    if content is None:
        return ''
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for block in content:
            if isinstance(block, str):
                parts.append(block)
            elif isinstance(block, dict) and block.get('type') == 'text':
                parts.append(str(block.get('text') or ''))
            else:
                parts.append(str(block))
        return ''.join(parts)
    return str(content)


def _ensure_builtin_packs_loaded() -> None:
    """Import pack modules so ``register_pack`` side effects run."""
    import valkade_backend.context_packs.packs  # noqa: F401


_EDITOR_ONLY_DEFERRED_TOOLS = frozenset({'browser_video_control', 'java_bootstrap_project'})
_BROWSER_DEFERRED_TOOLS = frozenset({'browser_video_state', 'browser_video_overlays', 'browser_video_control'})


def _callable_deferred_tools(session: SessionState, pack: ContextPack) -> tuple[str, ...]:
    """Subset of ``pack.deferred_tool_names`` actually bound for ``session`` in the active stream mode."""
    if not pack.deferred_tool_names:
        return ()
    from valkade_backend.hitl.tool_registry import subagent_tool_group
    from valkade_backend.session.state import current_stream_apply_mode, runtime_config

    is_subagent = bool(getattr(session, 'subagent_parent_session_id', ''))
    role = getattr(session, 'subagent_role', None) if is_subagent else None
    stream_apply = current_stream_apply_mode.get()
    allow_browser = bool(getattr(runtime_config.tools, 'allow_browser_control', False)) and not is_subagent

    out: list[str] = []
    for name in pack.deferred_tool_names:
        if stream_apply is False and name in _EDITOR_ONLY_DEFERRED_TOOLS:
            continue
        if name == 'propose_theme' and (is_subagent or getattr(session, 'front_agent', False)):
            continue
        if name in _BROWSER_DEFERRED_TOOLS and not allow_browser:
            continue
        if role is not None and subagent_tool_group(name) not in role.tool_groups:
            continue
        out.append(name)
    return tuple(out)


def _available_pack_ids(session: SessionState) -> list[str]:
    """Pack ids relevant to ``session`` in the current stream mode (for unknown-pack hints)."""
    from valkade_backend.session.state import current_stream_apply_mode, runtime_config

    is_subagent = bool(getattr(session, 'subagent_parent_session_id', ''))
    role = getattr(session, 'subagent_role', None) if is_subagent else None
    stream_apply = current_stream_apply_mode.get()
    allow_browser = bool(getattr(runtime_config.tools, 'allow_browser_control', False)) and not is_subagent
    excluded: set[str] = set()
    if is_subagent or getattr(session, 'front_agent', False):
        excluded.add('theme')
    if stream_apply is False or (role is not None and 'edit' not in role.tool_groups):
        excluded.add('java')
    if not allow_browser:
        excluded.add('browser_video')
    return [p.id for p in list_packs() if p.id not in excluded]


def _already_unlocked_tools(session: SessionState) -> set[str]:
    unlocked: set[str] = set()
    for active_id in session.activated_context_packs:
        active_pack = get_pack(active_id)
        if active_pack is not None:
            unlocked.update(active_pack.deferred_tool_names)
    return unlocked


def format_pack_injection(
    pack: ContextPack,
    *,
    unlocked_tool_names: Sequence[str] | None = None,
) -> str:
    """Labeled knowledge block prepended to a tool result on first activation."""
    body = (pack.body or '').strip()
    tool_names = pack.deferred_tool_names if unlocked_tool_names is None else tuple(unlocked_tool_names)
    unlocked = ''
    if tool_names:
        names = ', '.join(f'`{name}`' for name in tool_names)
        unlocked = f'\nUnlocked tools (now callable): {names}'
    return f'---\nContext pack `{pack.id}` (activated):{unlocked}\n{body}\n---\n'


def is_pack_activated(session: SessionState, pack_id: str) -> bool:
    return (pack_id or '').strip() in session.activated_context_packs


def mark_pack_activated(session: SessionState, pack_id: str) -> bool:
    """Mark pack active. Returns True if this was the first activation."""
    key = (pack_id or '').strip()
    if not key:
        return False
    if key in session.activated_context_packs:
        return False
    session.activated_context_packs.add(key)
    return True


def activate_pack(session: SessionState, pack_id: str) -> str:
    """Explicit activation: return pack body or an already-active / unknown note."""
    _ensure_builtin_packs_loaded()
    key = (pack_id or '').strip()
    pack = get_pack(key)
    if pack is None:
        ids = ', '.join(f'`{pid}`' for pid in _available_pack_ids(session)) or '(none registered)'
        return f'Tool note: unknown context pack `{key or "(empty)"}`. Available: {ids}.'
    prior_unlocked = _already_unlocked_tools(session)
    if not mark_pack_activated(session, pack.id):
        return f'Tool note: context pack `{pack.id}` is already active for this session.'
    newly_unlocked = tuple(t for t in _callable_deferred_tools(session, pack) if t not in prior_unlocked)
    return format_pack_injection(pack, unlocked_tool_names=newly_unlocked).rstrip()


def relative_path_from_tool_args(args: Any) -> str | None:
    if not isinstance(args, dict):
        return None
    raw = args.get('relative_path')
    if raw is None:
        return None
    text = str(raw).strip()
    return text or None


def maybe_activate_for_tool(
    session: SessionState,
    tool_name: str,
    tool_result: Any,
    *,
    relative_path: str | None = None,
) -> Any:
    """Prepend newly activated pack bodies to a tool result (once per pack per session)."""
    _ensure_builtin_packs_loaded()
    packs = packs_for_tool(tool_name, relative_path=relative_path)
    if not packs:
        return tool_result

    injections: list[str] = []
    for pack in packs:
        prior_unlocked = _already_unlocked_tools(session)
        if mark_pack_activated(session, pack.id):
            newly_unlocked = tuple(t for t in _callable_deferred_tools(session, pack) if t not in prior_unlocked)
            injections.append(format_pack_injection(pack, unlocked_tool_names=newly_unlocked))

    if not injections:
        return tool_result

    prefix = ''.join(injections)
    if isinstance(tool_result, str):
        return prefix + tool_result
    return prefix + _stringify_content(tool_result)
