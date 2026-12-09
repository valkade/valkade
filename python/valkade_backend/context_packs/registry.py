"""Registry of deferred context packs (workflow knowledge activated on demand)."""

from __future__ import annotations

from collections.abc import Sequence, Set as AbstractSet
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class ContextPack:
    """Deferred playbook knowledge (and optionally deferred tools) activated on demand.

    ``summary`` is advertised in the system-prompt catalog. ``body`` is injected once per
    session when the pack activates (first matching tool use or explicit ``activate_context``).
    Tools named in ``deferred_tool_names`` stay hidden from model requests until this pack
    (or another pack listing the same tool) is activated.
    """

    id: str
    summary: str
    body: str
    tool_prefixes: tuple[str, ...] = ()
    tool_names: tuple[str, ...] = ()
    #: When non-empty with ``tool_names``, activation also requires the tool's
    #: ``relative_path`` argument to end with one of these suffixes (case-insensitive).
    path_suffixes: tuple[str, ...] = ()
    #: Tool names hidden from model calls until this pack is active in the session.
    deferred_tool_names: tuple[str, ...] = ()


_PACKS: dict[str, ContextPack] = {}


def register_pack(pack: ContextPack) -> None:
    """Register or replace a pack by ``id``."""
    key = (pack.id or '').strip()
    if not key:
        raise ValueError('ContextPack.id must be non-empty')
    _PACKS[key] = pack


def get_pack(pack_id: str) -> ContextPack | None:
    return _PACKS.get((pack_id or '').strip())


def list_packs() -> list[ContextPack]:
    """Return packs sorted by id for stable catalogs."""
    return sorted(_PACKS.values(), key=lambda p: p.id)


def clear_registry_for_tests() -> None:
    """Empty the registry (tests only)."""
    _PACKS.clear()


def _path_matches(pack: ContextPack, relative_path: str | None) -> bool:
    if not pack.path_suffixes:
        return True
    path = (relative_path or '').strip().replace('\\', '/').lower()
    if not path:
        return False
    return any(path.endswith(suf.lower()) for suf in pack.path_suffixes)


def _name_matches(pack: ContextPack, tool_name: str) -> bool:
    name = (tool_name or '').strip()
    if not name:
        return False
    if name in pack.tool_names:
        return True
    return any(name.startswith(prefix) for prefix in pack.tool_prefixes if prefix)


def packs_for_tool(tool_name: str, *, relative_path: str | None = None) -> list[ContextPack]:
    """Packs whose tool binding matches ``tool_name`` (and optional path suffixes)."""
    out: list[ContextPack] = []
    for pack in list_packs():
        if not _name_matches(pack, tool_name):
            continue
        if not _path_matches(pack, relative_path):
            continue
        out.append(pack)
    return out


def deferred_tool_pack_ids() -> dict[str, set[str]]:
    """Map each deferred tool name to the set of pack ids that unlock it."""
    import valkade_backend.context_packs.packs  # noqa: F401

    mapping: dict[str, set[str]] = {}
    for pack in _PACKS.values():
        for name in pack.deferred_tool_names:
            if name:
                mapping.setdefault(name, set()).add(pack.id)
    return mapping


def _entry_tool_name(tool: Any) -> str:
    if isinstance(tool, dict):
        fn = tool.get('function')
        if isinstance(fn, dict) and fn.get('name'):
            return str(fn['name'])
        return str(tool.get('name') or '')
    return str(getattr(tool, 'name', '') or getattr(tool, '__name__', ''))


def filter_deferred_tools(tools: Sequence[Any], activated_packs: AbstractSet[str]) -> list[Any]:
    """Return ``tools`` minus any deferred tool whose unlocking packs are not yet active."""
    deferred = deferred_tool_pack_ids()
    if not deferred:
        return list(tools)
    out: list[Any] = []
    for tool in tools:
        required_any = deferred.get(_entry_tool_name(tool))
        if required_any and not (required_any & activated_packs):
            continue
        out.append(tool)
    return out


def format_context_catalog(*, exclude_ids: AbstractSet[str] = frozenset()) -> str:
    """Compact inventory of registered packs for the system prompt."""
    import valkade_backend.context_packs.packs  # noqa: F401

    packs = [p for p in list_packs() if p.id not in exclude_ids]
    if not packs:
        return ''
    lines = ['- **Context packs** (call `activate_context` to load guidance & unlock deferred tools):']
    for pack in packs:
        lines.append(f'  - `{pack.id}` — {pack.summary}')
    return '\n'.join(lines) + '\n'
