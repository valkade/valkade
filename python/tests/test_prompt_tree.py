"""Workspace context in the system prompt and `/workspace-context` sync behavior."""

from __future__ import annotations

import asyncio
from pathlib import Path
from typing import Any

import pytest

from valkade_backend.domain import RuntimeConnection, SessionState
from valkade_backend.llm.messages import (
    build_system_prompt,
    compose_outer_turn_human_content,
    outer_turn_authority_preamble,
)
from valkade_backend.routes.session import set_workspace_context
from valkade_backend.session import state
from valkade_backend.session.schemas import WorkspaceContextRequest

BARE_TREE = '|-- python/\n|  `-- setup.py\n`-- README.md\n'


@pytest.fixture()
def connection(monkeypatch: pytest.MonkeyPatch) -> RuntimeConnection:
    conn = RuntimeConnection(
        id='c',
        name='test',
        provider='openai',
        base_url='http://127.0.0.1:1234/v1',
        model='test-model',
    )
    monkeypatch.setattr('valkade_backend.llm.messages.get_active_connection', lambda: conn)
    return conn


@pytest.fixture()
def quiet_route(monkeypatch: pytest.MonkeyPatch) -> None:
    """No background index build or language-server thread from the pushes under test."""
    monkeypatch.setattr('valkade_backend.routes.session.embeddings_available', lambda _conn: (False, ''))
    monkeypatch.setattr('valkade_backend.routes.session.notify_session_lsp_disk_changes', lambda *a, **k: None)


def _request(
    sid: str,
    workspace: Path | str,
    context: str = '',
    changes: dict[str, str] | None = None,
    **extra: Any,
) -> WorkspaceContextRequest:
    return WorkspaceContextRequest(
        session_id=sid,
        workspace_path=str(workspace),
        workspace_context=context,
        workspace_file_changes=(
            {'paths': list(changes), 'kinds': list(changes.values())} if changes else None
        ),
        skip_env_bootstrap=True,
        **extra,
    )


def _push(*args: Any, **kwargs: Any) -> None:
    asyncio.run(set_workspace_context(_request(*args, **kwargs)))


@pytest.fixture(autouse=True)
def _clean_sessions():
    before = set(state.sessions)
    yield
    for sid in set(state.sessions) - before:
        state.sessions.pop(sid, None)


def test_system_prompt_shows_workspace_path_without_filesystem_snapshot(connection: RuntimeConnection) -> None:
    session = SessionState(workspace_path='C:\\work\\proj', workspace_context=BARE_TREE)
    prompt = build_system_prompt(session, apply_mode=True)
    assert 'Workspace path: C:\\work\\proj' in prompt
    assert 'Workspace tree snapshot:' not in prompt
    assert 'README.md' not in prompt
    assert 'setup.py' not in prompt


def test_no_workspace_shows_unattached_hint(connection: RuntimeConnection) -> None:
    session = SessionState(workspace_path='', workspace_context=BARE_TREE)
    prompt = build_system_prompt(session, apply_mode=False)
    assert 'No workspace is attached to this conversation.' in prompt
    assert 'Workspace tree snapshot:' not in prompt


def test_watcher_pushes_leave_system_prompt_and_preamble_stable(
    connection: RuntimeConnection,
    quiet_route: None,
    tmp_path: Path,
) -> None:
    sid = 'workspace-prompt-stable'
    _push(sid, tmp_path, BARE_TREE)
    session = state.get_session(sid)
    before_prompt = build_system_prompt(session, apply_mode=True)

    _push(sid, tmp_path, '', {'new.py': 'created', 'README.md': 'deleted'})
    after_prompt = build_system_prompt(session, apply_mode=True)

    assert after_prompt == before_prompt
    assert 'Workspace tree snapshot:' not in after_prompt
    preamble = outer_turn_authority_preamble(session, apply_mode=True)
    assert 'Workspace changes since the tree above:' not in preamble
    turn = compose_outer_turn_human_content(session, True, 'Do the thing')
    assert isinstance(turn, str)
    assert turn.startswith('**Session truth')
    assert turn.endswith('\nDo the thing')


# ---------------------------------------------------------------------------
# Python language server across pushes
# ---------------------------------------------------------------------------


@pytest.fixture()
def interpreter_route(monkeypatch: pytest.MonkeyPatch, quiet_route: None) -> list[str]:
    """Interpreter discovery and env writes stubbed; returns the sessions whose Python LSP was stopped."""
    stops: list[str] = []

    def apply_entry(session: SessionState, _root: Path, entry: dict[str, Any]) -> None:
        session.python_interpreter_choice_id = entry['id']

    monkeypatch.setattr(
        'valkade_backend.routes.session.find_interpreter_entry_by_id',
        lambda _root, wanted: {'id': wanted} if wanted != 'unknown' else None,
    )
    monkeypatch.setattr('valkade_backend.routes.session.apply_python_interpreter_entry', apply_entry)
    monkeypatch.setattr('valkade_backend.routes.session.shutdown_session_python_lsp', stops.append)
    return stops


def test_the_same_interpreter_id_keeps_the_language_server(interpreter_route: list[str], tmp_path: Path) -> None:
    sid = 'prompt-tree-lsp-same'
    _push(sid, tmp_path, BARE_TREE, python_interpreter_id='dot-venv')
    assert interpreter_route == [sid]
    assert state.get_session(sid).python_interpreter_choice_id == 'dot-venv'

    _push(sid, tmp_path, '', {'a.py': 'updated'}, python_interpreter_id='dot-venv')
    _push(sid, tmp_path, '', {'b.py': 'updated'}, python_interpreter_id='dot-venv')

    assert interpreter_route == [sid]


def test_a_new_interpreter_id_restarts_the_language_server(interpreter_route: list[str], tmp_path: Path) -> None:
    sid = 'prompt-tree-lsp-new'
    _push(sid, tmp_path, BARE_TREE, python_interpreter_id='dot-venv')
    _push(sid, tmp_path, BARE_TREE, python_interpreter_id='other-venv')
    assert interpreter_route == [sid, sid]
    assert state.get_session(sid).python_interpreter_choice_id == 'other-venv'


def test_an_unknown_interpreter_id_keeps_the_language_server(interpreter_route: list[str], tmp_path: Path) -> None:
    sid = 'prompt-tree-lsp-unknown'
    _push(sid, tmp_path, BARE_TREE, python_interpreter_id='dot-venv')
    _push(sid, tmp_path, BARE_TREE, python_interpreter_id='unknown')
    assert interpreter_route == [sid]
    assert state.get_session(sid).python_interpreter_choice_id == 'dot-venv'
