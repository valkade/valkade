"""Shared pytest fixtures for valkade_backend tests."""

from __future__ import annotations

import atexit
import os
import shutil
import tempfile
from pathlib import Path

# The suite never touches a running app's state, whoever starts it: a shell may export the sidecar's
# env, and so did commands the app's agent ran before ``with_subprocess_color_env`` dropped it. On the
# live checkpoint DB a test run's writes lock the app's turns out ("database is locked"). ``main``
# configures logging at import, so this runs before any ``valkade_backend`` import. Tests that
# need a path of their own still ``monkeypatch.setenv`` it.
_TEST_STATE_DIR = Path(tempfile.mkdtemp(prefix='clara-tests-'))
atexit.register(shutil.rmtree, _TEST_STATE_DIR, ignore_errors=True)
for _suffix, _path in (
    ('CHECKPOINT_DB', _TEST_STATE_DIR / 'checkpoints.sqlite'),
    ('LOG_DIR', _TEST_STATE_DIR / 'logs'),
    ('STAGING_DIR', _TEST_STATE_DIR / 'staging'),
    ('WORKSPACE_INDEX_DIR', _TEST_STATE_DIR / 'workspace-index'),
    ('MEMORY_DIR', _TEST_STATE_DIR / 'assistant-memory'),
):
    # Set under the legacy ``CLARA_`` name, which tests' own ``monkeypatch.setenv`` calls use: a
    # ``VALKADE_`` value would shadow those through the fallback. ``VALKADE_``/``NEMO_`` must not be set.
    os.environ[f'CLARA_{_suffix}'] = str(_path)
    os.environ.pop(f'VALKADE_{_suffix}', None)
    os.environ.pop(f'NEMO_{_suffix}', None)
# The rest of the running app's wiring goes too. Its bearer tokens: with its sidecar token set, auth is
# enforced and every route test gets a 401 (``CLARA_SIDECAR_AUTH_OPTIONAL`` only applies without a
# token), and a browser test would post to the live broker. Its dependency dirs: the runtime-provider
# tests would check, start and delete the installed language servers (a real gdls hangs the run) instead
# of falling back to a temp runtime dir. ``test_python_env`` checks this covers ``SIDECAR_PRIVATE_ENV_SUFFIXES``.
for _suffix in (
    'SIDECAR_TOKEN',
    'BROWSER_URL',
    'BROWSER_TOKEN',
    'PYTHON_PORT',
    'JAVA_LSP_CACHE_DIR',
    'RUNTIME_DIR',
    'RUNTIME_PYTHON_DIR',
    'RUNTIME_BIN_DIR',
    'CUSTOM_MODELS_DIR',
    'ELECTRON_EXEC_PATH',
    'RG_PATH',
    'BUNDLED_PYTHON',
    'BUNDLED_RUNTIME_DIR',
    'APP_VERSION',
):
    for _prefix in ('VALKADE_', 'CLARA_', 'NEMO_'):
        os.environ.pop(f'{_prefix}{_suffix}', None)

import pytest  # noqa: E402

from valkade_backend.domain import RuntimeToolsConfig  # noqa: E402
from valkade_backend.lsp.manager import shutdown_session_lsp  # noqa: E402
from valkade_backend.session.state import current_session_id, get_session, runtime_config, sessions  # noqa: E402


@pytest.fixture(autouse=True)
def _sidecar_auth_optional(monkeypatch):
    """Default the suite to sidecar-auth-optional so existing no-token route tests pass.

    The FastAPI ``SidecarBearerAuthMiddleware`` (security/python-sidecar-auth) is
    fail-closed when ``CLARA_SIDECAR_TOKEN`` is set and ``CLARA_SIDECAR_AUTH_OPTIONAL``
    is not. Most legacy tests hit routes without a bearer token, so opt out of
    auth by default here. Tests that exercise the auth gate live in
    ``tests/security_sidecar_auth/test_sidecar_auth.py`` and override this by
    setting ``CLARA_SIDECAR_TOKEN`` and deleting ``CLARA_SIDECAR_AUTH_OPTIONAL``
    in their own ``auth_on`` fixture.
    """
    monkeypatch.setenv('CLARA_SIDECAR_AUTH_OPTIONAL', '1')


@pytest.fixture(autouse=True)
def _runtime_config_already_synced():
    """The app syncs Settings at startup; tests that start a server without a sync would wait for one."""
    from valkade_backend.session.state import runtime_config_received

    runtime_config_received.set()


@pytest.fixture(autouse=True)
def _reset_turns_and_subagents():
    """Per-session turn locks bind to the loop that first waited on them; tests each get a new loop.

    The sub-agent registry and its event bus (buffered events, subscribers) are process-wide too, and
    so is the session store: past its prune threshold, a ``get_session`` evicts a test's untouched session.
    """
    from valkade_backend.lang_agent.subagents import reset_subagents_for_tests
    from valkade_backend.session.turns import reset_turns_for_tests

    reset_turns_for_tests()
    reset_subagents_for_tests()
    sessions.clear()
    yield
    reset_turns_for_tests()
    reset_subagents_for_tests()
    sessions.clear()


@pytest.fixture(autouse=True)
def _no_real_typescript_language_server(monkeypatch):
    """Keep tests from starting a real TypeScript language server.

    A developer machine may have vtsls installed from Dependencies, or a workspace ``node_modules``
    with vtsls in it; an edit tool writing a ``.ts`` file would then start it, and on Windows a server
    killed after its startup timeout leaves a child process that keeps the temp workspace open. With
    nothing installed the plugin would raise ``LspServerNotInstalledError`` instead, so tests would
    depend on the machine. The plugin gets a command that does not exist: starting it fails at once,
    the edit tools report the LSP sync as failed and carry on, and tests that inject a fake client
    never run the command. ``test_typescript_lsp_command.py`` calls the real resolver directly.
    """
    from valkade_backend.lsp.typescript_server import TypescriptLspSpawn

    monkeypatch.setattr(
        'valkade_backend.lsp.plugins.typescript_plugin.resolve_typescript_lsp_spawn',
        lambda _root: TypescriptLspSpawn(['clara-tests-no-typescript-language-server', '--stdio']),
    )


@pytest.fixture()
def workspace_env():
    """Editor-mode session with a temp workspace for the write-through edit tools."""
    saved_tools = runtime_config.tools

    td = tempfile.TemporaryDirectory()
    workspace = Path(td.name) / 'ws'
    workspace.mkdir()

    session_id = 'test-workspace-session'
    token = current_session_id.set(session_id)
    # Drop any LSP managers left by prior tests that reuse this session id.
    shutdown_session_lsp(session_id)
    session = get_session(session_id)
    session.workspace_path = str(workspace.resolve())
    session.auto_apply_mode = False
    session.worker_apply_mode = True
    session.current_user_message_id = 'turn-1'
    session.edits.journal_turn_id = ''
    session.edits.journaled_paths = set()
    session.edits.journal_earlier_turns = {}
    session.hitl_sse_queue = None
    session.hitl_sse_loop = None
    session.abort_event.clear()
    session.planning_nested_events_q = None
    session.lsp_active_scope = 'workspace'
    session.lsp_diagnostics_by_scope = {'workspace': {}, 'staging': {}}

    runtime_config.tools = RuntimeToolsConfig(
        edit_tools_strict=False,
        max_file_read_lines=400,
        max_search_results=40,
    )

    class _Env:
        pass

    env = _Env()
    env.workspace = workspace  # type: ignore[attr-defined]
    env.session = session  # type: ignore[attr-defined]
    env.session_id = session_id  # type: ignore[attr-defined]

    yield env

    shutdown_session_lsp(session_id)
    current_session_id.reset(token)
    runtime_config.tools = saved_tools
    td.cleanup()
