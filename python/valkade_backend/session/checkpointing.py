"""LangGraph AsyncSqliteSaver lifecycle and outer-agent thread_id helpers.

Electron sets ``CLARA_CHECKPOINT_DB`` to a file under userData (see ``server.ts``).
Without it, a tempfile under the system temp directory is used (durability only for
that path; intended for dev/tests without the desktop shell).

Each settled outer ``single`` thread has a sync row (:data:`SYNC_TABLE`): the history it
covers, as a user-turn count and a digest of the last user message. ``/load`` keeps a thread
whose row matches the loaded history, or how it begins, so a reopened conversation continues with
its tool calls and results instead of a text-only rebuild. What came after (turns the Claude Code
app answered) is appended by the next turn. Threads keep only their latest checkpoint
(resume needs nothing older); startup prunes the rest and reclaims the space once.
"""

from __future__ import annotations

from valkade_backend.config import env_clara

import asyncio
import hashlib
import logging
import os
import sqlite3
import tempfile
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any, NamedTuple

import aiosqlite
from langgraph.checkpoint.sqlite.aio import AsyncSqliteSaver

if TYPE_CHECKING:
    pass

logger = logging.getLogger('valkade.checkpointing')

_checkpointer: AsyncSqliteSaver | None = None
_conn: aiosqlite.Connection | None = None

SYNC_TABLE = 'clara_outer_thread_sync'
#: Startup VACUUM only when at least this share of the file is free pages (and over the floor).
_VACUUM_FREE_RATIO = 0.25
_VACUUM_FREE_BYTES_FLOOR = 64 * 1024 * 1024


def default_checkpoint_db_path() -> str:
    raw = env_clara('CLARA_CHECKPOINT_DB', '').strip()
    if raw:
        return raw
    return str(Path(tempfile.gettempdir()) / 'nemo-langgraph-checkpoints.sqlite')


def outer_agent_thread_id(
    session_id: str,
    thread_kind: str,
    *,
    apply_mode: bool,
) -> str:
    """Stable per-conversation thread id.

    ``apply_mode`` keeps read vs editor tool-graph shapes separate.
    """
    mode = 'apply' if apply_mode else 'read'
    return f'{session_id}:{thread_kind}:{mode}'


async def init_graph_checkpointing() -> None:
    """Open Sqlite, construct :class:`AsyncSqliteSaver`, run ``setup()`` (idempotent)."""
    global _checkpointer, _conn
    if _checkpointer is not None:
        return
    path = default_checkpoint_db_path()
    parent = Path(path).parent
    if str(parent) not in ('', '.'):
        parent.mkdir(parents=True, exist_ok=True)
    _conn = await aiosqlite.connect(path)
    _checkpointer = AsyncSqliteSaver(_conn)
    await _checkpointer.setup()
    await _conn.execute(
        f'CREATE TABLE IF NOT EXISTS {SYNC_TABLE} ('
        'thread_id TEXT PRIMARY KEY, user_turns INTEGER NOT NULL, last_user_digest TEXT NOT NULL,'
        ' context_tokens INTEGER)'
    )
    async with _conn.execute(f'PRAGMA table_info({SYNC_TABLE})') as cur:
        columns = {row[1] for row in await cur.fetchall()}
    if 'context_tokens' not in columns:
        await _conn.execute(f'ALTER TABLE {SYNC_TABLE} ADD COLUMN context_tokens INTEGER')
    await _conn.commit()


async def compact_checkpoint_db() -> None:
    """Drop every thread's older checkpoints, then VACUUM when that freed a large share of the file.

    Run once at startup, in the background: older checkpoints are never read (turns and
    interrupted-call repairs read the latest), and the file grew without bound before pruning
    existed. A turn's own latest checkpoint always survives. The VACUUM holds the connection while
    it runs.
    """
    if _conn is None:
        return
    started = time.monotonic()
    cur = await _conn.execute(
        'DELETE FROM checkpoints WHERE checkpoint_id NOT IN ('
        ' SELECT MAX(c2.checkpoint_id) FROM checkpoints c2'
        ' WHERE c2.thread_id = checkpoints.thread_id AND c2.checkpoint_ns = checkpoints.checkpoint_ns)'
    )
    pruned = cur.rowcount
    await _conn.execute(
        'DELETE FROM writes WHERE NOT EXISTS ('
        ' SELECT 1 FROM checkpoints c WHERE c.thread_id = writes.thread_id'
        ' AND c.checkpoint_ns = writes.checkpoint_ns AND c.checkpoint_id = writes.checkpoint_id)'
    )
    await _conn.commit()
    page_size = await _pragma_int('page_size')
    free_bytes = await _pragma_int('freelist_count') * page_size
    total_bytes = await _pragma_int('page_count') * page_size
    vacuumed = False
    if free_bytes >= _VACUUM_FREE_BYTES_FLOOR and total_bytes and free_bytes / total_bytes >= _VACUUM_FREE_RATIO:
        vacuumed = await _vacuum()
    if pruned or vacuumed:
        logger.info(
            'checkpoint db: pruned %d old checkpoint(s), vacuum=%s (freed %.0f MB) in %.1fs',
            pruned,
            vacuumed,
            free_bytes / (1024 * 1024) if vacuumed else 0,
            time.monotonic() - started,
        )


async def _vacuum() -> bool:
    """VACUUM on the shared connection, retrying while another request's write is still open."""
    assert _conn is not None
    for attempt in range(5):
        if _conn.in_transaction:
            await _conn.commit()
        try:
            await _conn.execute('VACUUM')
            return True
        except sqlite3.OperationalError as exc:
            if 'within a transaction' not in str(exc):
                raise
            await asyncio.sleep(0.5 * (attempt + 1))
    logger.info('checkpoint db: VACUUM skipped (connection stayed busy); next startup retries')
    return False


async def _pragma_int(name: str) -> int:
    assert _conn is not None
    async with _conn.execute(f'PRAGMA {name}') as cur:
        row = await cur.fetchone()
    return int(row[0]) if row else 0


async def shutdown_graph_checkpointing() -> None:
    """Close the Sqlite connection (FastAPI shutdown)."""
    global _checkpointer, _conn
    if _conn is not None:
        await _conn.close()
    _conn = None
    _checkpointer = None


def get_graph_checkpointer() -> AsyncSqliteSaver:
    if _checkpointer is None:
        raise RuntimeError(
            'Graph checkpointing not initialized; ensure FastAPI lifespan or tests call init_graph_checkpointing()'
        )
    return _checkpointer


def reset_graph_checkpointing_for_tests() -> None:
    """Clear module globals after tests that closed the connection (best-effort)."""
    global _checkpointer, _conn
    _conn = None
    _checkpointer = None


# Legacy thread kind ``moe`` (old outer graph id) is still cleared alongside ``single``.
OUTER_AGENT_THREAD_KINDS: tuple[str, ...] = ('single', 'moe', 'plan')
# Plan phases run on threads of their own under the checkpoint key ``{session_id}:{kind}``, so the id repeats the kind.
# ``plan_discover_followup`` (removed follow-up discovery pass) stays so old threads are still cleared.
PLAN_PHASE_THREAD_KINDS: tuple[str, ...] = ('plan_exec', 'plan_discover', 'plan_answer_lookup', 'plan_discover_followup')


#: Set on a history row whose user message is the sub-agent reports a turn started from.
SUBAGENT_RESULTS_KEY = 'subagent_results'


class KeptThread(NamedTuple):
    """A checkpoint ``/load`` kept."""

    #: Recorded context tokens (0 when unknown).
    context_tokens: int
    #: How many rows of the loaded history it covers, from the first.
    rows: int


def history_fingerprint(history: list[dict[str, Any]]) -> tuple[int, str]:
    """``(user turns, digest of the last user message's text)`` of a session history.

    The same for Python's own history and one ``/load`` rebuilt from Electron SQLite, which keep
    the same user rows. A turn on sub-agent reports counts as such, whatever its text: Python has the
    reports there, Electron a marker with the names. A turn the two record differently only costs a
    text-only rebuild.
    """
    from valkade_backend.llm.messages import stringify_content

    users = [item for item in history if item.get('role') == 'user']
    if not users:
        return 0, ''
    text = (
        SUBAGENT_RESULTS_KEY
        if users[-1].get(SUBAGENT_RESULTS_KEY)
        else stringify_content(users[-1].get('content', '')).strip()
    )
    return len(users), hashlib.sha256(text.encode('utf-8')).hexdigest()


async def settle_outer_thread(
    session_id: str,
    *,
    apply_mode: bool,
    history: list[dict[str, Any]],
) -> None:
    """A turn on this ``single`` thread finished and its history row is committed.

    Records what the thread covers (for ``/load``), drops its older checkpoints, and deletes the
    other Editor mode's thread: it no longer has this turn, so its next turn rebuilds from history.
    The record also keeps the context meter's reading: the last model call's prompt tokens.
    """
    if _checkpointer is None or _conn is None:
        return
    tid = outer_agent_thread_id(session_id, 'single', apply_mode=apply_mode)
    user_turns, digest = history_fingerprint(history)
    input_tokens = await _last_prompt_tokens(tid)
    context_tokens = input_tokens if input_tokens > 0 else None
    await _conn.execute(
        f'INSERT OR REPLACE INTO {SYNC_TABLE} (thread_id, user_turns, last_user_digest, context_tokens)'
        ' VALUES (?, ?, ?, ?)',
        (tid, user_turns, digest, context_tokens),
    )
    await _prune_thread(tid)
    await _conn.commit()
    await delete_outer_thread(session_id, 'single', apply_mode=not apply_mode)


async def forget_outer_thread_sync(session_id: str) -> None:
    """A turn starts: drop both ``single`` threads' sync rows until :func:`settle_outer_thread`.

    A turn that never settles (the app quits or the process dies mid-turn) leaves its thread ahead
    of the old row, so ``/load`` must not keep it on that row's match.
    """
    if _conn is None:
        return
    tids = [outer_agent_thread_id(session_id, 'single', apply_mode=mode) for mode in (True, False)]
    await _conn.execute(f'DELETE FROM {SYNC_TABLE} WHERE thread_id IN (?, ?)', tids)
    await _conn.commit()


async def _last_prompt_tokens(thread_id: str) -> int:
    """``input_tokens`` of the thread's last AI message with usage metadata (0 when none)."""
    assert _checkpointer is not None
    tup = await _checkpointer.aget_tuple({'configurable': {'thread_id': thread_id}})
    if tup is None:
        return 0
    messages = (tup.checkpoint.get('channel_values') or {}).get('messages') or []
    for msg in reversed(messages):
        usage = getattr(msg, 'usage_metadata', None)
        if isinstance(usage, dict) and isinstance(usage.get('input_tokens'), int):
            return int(usage['input_tokens'])
    return 0


async def _prune_thread(thread_id: str) -> None:
    """Keep only the latest checkpoint (and its pending writes) in each namespace of a thread."""
    assert _conn is not None
    await _conn.execute(
        'DELETE FROM checkpoints WHERE thread_id = ? AND checkpoint_id NOT IN ('
        ' SELECT MAX(c2.checkpoint_id) FROM checkpoints c2'
        ' WHERE c2.thread_id = checkpoints.thread_id AND c2.checkpoint_ns = checkpoints.checkpoint_ns)',
        (thread_id,),
    )
    await _conn.execute(
        'DELETE FROM writes WHERE thread_id = ? AND NOT EXISTS ('
        ' SELECT 1 FROM checkpoints c WHERE c.thread_id = writes.thread_id'
        ' AND c.checkpoint_ns = writes.checkpoint_ns AND c.checkpoint_id = writes.checkpoint_id)',
        (thread_id,),
    )


async def prune_outer_thread(session_id: str, thread_kind: str, *, apply_mode: bool) -> None:
    """Drop the older checkpoints of a thread that is kept without being settled (an agent of the assistant)."""
    if _conn is None:
        return
    await _prune_thread(outer_agent_thread_id(session_id, thread_kind, apply_mode=apply_mode))
    await _conn.commit()


def _rows_of_turns(history: list[dict[str, Any]], user_turns: int) -> int:
    """How many rows the first ``user_turns`` turns of ``history`` take."""
    seen = 0
    for index, item in enumerate(history):
        if item.get('role') == 'user':
            seen += 1
            if seen > user_turns:
                return index
    return len(history)


async def _matching_thread(thread_id: str, history: list[dict[str, Any]]) -> KeptThread | None:
    """The thread if it covers ``history`` or the turns it begins with, else None."""
    if _conn is None:
        return None
    async with _conn.execute(
        f'SELECT user_turns, last_user_digest, context_tokens FROM {SYNC_TABLE} WHERE thread_id = ?',
        (thread_id,),
    ) as cur:
        row = await cur.fetchone()
    if row is None:
        return None
    covered = (int(row[0]), str(row[1]))
    rows = _rows_of_turns(history, covered[0])
    if covered[0] == 0 or history_fingerprint(history[:rows]) != covered:
        return None
    return KeptThread(int(row[2] or 0), rows)


async def _delete_thread(thread_id: str) -> None:
    assert _checkpointer is not None
    await _checkpointer.adelete_thread(thread_id)
    if _conn is not None:
        await _conn.execute(f'DELETE FROM {SYNC_TABLE} WHERE thread_id = ?', (thread_id,))
        await _conn.commit()


async def delete_outer_threads_for_session(
    session_id: str,
    thread_kind: str | None = None,
    *,
    keep_matching: list[dict[str, Any]] | None = None,
) -> KeptThread | None:
    """Remove LangGraph checkpoints for outer threads (conversation reset or resync).

    Called from ``/clear``, ``/dispose``, and ``/load`` so Electron SQLite history is the
    source of truth for the next model turn.

    ``keep_matching`` (``/load`` of a reopened conversation): a ``single`` thread whose sync row
    matches this history, or the turns it begins with, is kept, so the next turn continues from its
    checkpoint. Returns it when one was kept, else None.

    When ``thread_kind`` is None, clears every known outer graph kind (see ``OUTER_AGENT_THREAD_KINDS``)
    and the plan phases' threads (see ``PLAN_PHASE_THREAD_KINDS``).
    Deletes current thread-id shapes (apply × orchestration) and legacy ids without ``:orch*``.
    """
    if _checkpointer is None:
        return None
    kept: KeptThread | None = None
    kinds: tuple[str, ...] = (thread_kind,) if thread_kind else OUTER_AGENT_THREAD_KINDS
    for kind in kinds:
        for apply_mode in (True, False):
            tid = outer_agent_thread_id(session_id, kind, apply_mode=apply_mode)
            if keep_matching is not None and kind == 'single':
                matching = await _matching_thread(tid, keep_matching)
                if matching is not None:
                    kept = matching
                    continue
            await delete_outer_thread(session_id, kind, apply_mode=apply_mode)
    if not thread_kind:
        for kind in PLAN_PHASE_THREAD_KINDS:
            for apply_mode in (True, False):
                await delete_outer_thread(f'{session_id}:{kind}', kind, apply_mode=apply_mode)
    return kept


async def delete_outer_thread(session_id: str, thread_kind: str, *, apply_mode: bool) -> None:
    """Remove checkpoints for one outer thread (e.g. failed/aborted turn)."""
    if _checkpointer is None:
        return
    tid = outer_agent_thread_id(
        session_id,
        thread_kind,
        apply_mode=apply_mode,
    )
    await _delete_thread(tid)
    mode = 'apply' if apply_mode else 'read'
    for orch in ('0', '1'):
        legacy_orch = f'{session_id}:{thread_kind}:{mode}:orch{orch}'
        if legacy_orch != tid:
            await _checkpointer.adelete_thread(legacy_orch)
