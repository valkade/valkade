"""Generic shell command execution with managed background command jobs.

``run_command`` starts a shell command as a session-scoped background job and waits a
bounded window (default :data:`CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC`) for it to finish.
When the command outlives the window the job stays alive and the model manages it with
``wait_for_command`` (extend the wait / collect new output), ``kill_background_command``,
and ``list_background_commands``.

**HITL** — ``run_command`` rides the deferred-tool accept-command pause
(:mod:`valkade_backend.tools.deferred_hitl`) when auto-apply is off; the wait/kill/list
tools only operate on jobs the user already approved, so they run without a pause.
Output is captured into a bounded rolling buffer (oldest output dropped past
:data:`_MAX_CAPTURE_CHARS`) and each report returns only output that is new since the
previous report for that job.
"""

from __future__ import annotations

import asyncio
import codecs
import os
import re
import signal
import sys
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from typing import Annotated, Literal

from langchain_core.tools import tool

from valkade_backend.config import (
    CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC,
    CLARA_RUN_COMMAND_MAX_WAIT_SEC,
)
from valkade_backend.runtime.admin_exec import (
    ElevatedJobHandle,
    admin_elevation_supported,
    elevation_privilege_label,
    is_currently_privileged,
    shutdown_session_broker,
    start_elevated_job,
)
from valkade_backend.runtime.agent_shell import (
    agent_shell_command_problem,
    agent_shell_error_hints,
    spawn_agent_shell,
)
from valkade_backend.session.state import current_session_id, get_session, mutation_tools_blocked_reason
from valkade_backend.tools.terminal_text import plain_terminal_text
from valkade_backend.tools.tool_conventions import describe, none_to_default

RUN_COMMAND_NAME = 'run_command'
BACKGROUND_COMMAND_NAME = 'background_command'
WAIT_FOR_COMMAND_NAME = 'wait_for_command'
KILL_BACKGROUND_COMMAND_NAME = 'kill_background_command'
LIST_BACKGROUND_COMMANDS_NAME = 'list_background_commands'
RUN_COMMAND_STREAM_TAG_PREFIX = 'run-command:'
_RUN_COMMAND_LABEL_MAX = 28

# Rolling capture cap per job (oldest output dropped first, like a terminal scrollback).
_MAX_CAPTURE_CHARS = 2_000_000
# Cap for the output slice embedded in a single tool report.
_MAX_REPORT_CHARS = 30_000
_MAX_RUNNING_JOBS_PER_SESSION = 8
_READ_BLOCK_BYTES = 65_536
_KILL_REPORT_TIMEOUT_SEC = 20.0
#: After the shell exits, keep reading this long for its last output; a background grandchild that inherited
#: the pipe (dev servers, ``start /b``, daemons) would otherwise keep the job "running" forever.
_PIPE_DRAIN_GRACE_SEC = 2.0
#: Finished jobs nobody waited on are dropped this long after they exit (each holds up to 2 MB of output).
_FINISHED_JOB_TTL_SEC = 30 * 60
_MAX_COMMAND_CHARS = 8_192

# Structural denylist — reject before HITL / subprocess. Patterns are intentionally coarse.
# Defense-in-depth only; HITL still gates approval for non-matching commands. Chaining (`;`, `&&`, `|`,
# new lines), `$( )` and backticks are allowed so agents can bundle steps; the rules below target what a
# command does (sh, cmd and PowerShell spellings), not how it is joined.
#: Where a command word starts: text start, a separator, or a wrapper that runs the next word as a command.
_COMMAND_START = r'(?:^|[\n;&|({}]|\b(?:sudo|exec|nohup|start|xargs)\s|\s(?:/c|/k|-c|-command)\s)\s*[\'"]?'
#: A delete target that wipes a whole drive, the OS, or a user's home folder.
_WIDE_DELETE_TARGET = (
    r'[\'"]?(?:[a-z]:[\\/]?|[a-z]:[\\/](?:windows|users|program files(?: \(x86\))?|programdata)[\\/]?'
    r'|~[\\/]?|\$home[\\/]?'
    r'|\$env:(?:userprofile|systemroot|windir|systemdrive|homedrive|programfiles)[\\/]?'
    r'|%(?:userprofile|systemroot|windir|systemdrive|homedrive|programfiles)%[\\/]?)'
    r'\*?[\'"]?(?=\s|$|[;&|)])'
)
_REMOTE_FETCH = r'(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|downloadstring|net\.webclient)'
_POSIX_SHELL = r'(?:sudo\s+)?(?:ba|z|da|k)?sh\b'
#: PowerShell ways to run a string as code.
_RUN_AS_CODE = r'(?:\b(?:iex|invoke-expression)\b|\[scriptblock\]::create\b)'
_DENIED_COMMAND_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = tuple(
    (re.compile(pat, re.IGNORECASE | re.DOTALL), label)
    for pat, label in (
        # Text the approval card would not show faithfully.
        (r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]', 'invisible control or text-direction characters'),
        (r'\r(?!\n)', 'carriage return that hides text'),
        # Secrets in the environment.
        (_COMMAND_START + r'(?:env|printenv)\s*(?:$|[\n;&|)>])', 'environment dump (env / printenv)'),
        (_COMMAND_START + r'set\s*(?:$|[\n;&|)>])', 'environment dump (set)'),
        (r'\b(?:get-childitem|gci|dir|ls|get-item|gi)\s+(?:-path\s+)?[\'"]?env:[\\/]?\*?[\'"]?(?=\s|$|[;&|)])', 'environment dump (Env: drive)'),
        (r'\[(?:system\.)?environment\]::getenvironmentvariables\b', 'environment dump (GetEnvironmentVariables)'),
        # Wiping drives, the OS or home folders.
        (
            r'\brm\s+(?:-[a-z]*\s+|--[a-z-]+\s+)*[\'"]?(?:/|/\*|~/?\*?|\$home/?\*?|/(?:home|users)(?:/[^/\s\'"]+)?/?\*?'
            r'|/(?:bin|boot|dev|etc|lib|lib64|opt|proc|root|sbin|srv|sys|usr|var)/?\*?)[\'"]?(?=\s|$|[;&|)])',
            'rm -rf / (or similar)',
        ),
        (_COMMAND_START + r'(?:remove-item|ri|rm|rmdir|rd|del|erase)\b[^\n;|&]*?\s' + _WIDE_DELETE_TARGET, 'delete of a drive root, system or home folder'),
        (r':\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:', 'fork bomb'),
        (r'\bdd\b[^\n]*\bof\s*=\s*/dev/', 'dd of=/dev/...'),
        (r'\bmkfs(\.\w+)?\b', 'mkfs'),
        (r'\b(?:format-volume|clear-disk|initialize-disk|remove-partition)\b', 'disk format / wipe'),
        (_COMMAND_START + r'(?:format(?:\.com)?\s+[a-z]:|diskpart\b)', 'disk format / wipe'),
        (_COMMAND_START + r'(?:shutdown|reboot|poweroff|halt|stop-computer|restart-computer)\b', 'shutdown/reboot'),
        (r'>\s*/dev/sd[a-z]\b', 'redirect to /dev/sdX'),
        (r'\bchmod\s+(-[a-zA-Z]*R[a-zA-Z]*\s+|--recursive\s+)*777\s+/', 'chmod -R 777 /'),
        # Running code fetched from the network or hidden in an encoding.
        (r'\b(curl|wget)\b[\s\S]*\|\s*' + _POSIX_SHELL, 'network download piped to shell'),
        (r'\b(ba)?sh\b[\s\S]*-c[\s\S]*\b(curl|wget)\b', 'shell -c fetching remote script'),
        (r'\b(?:eval|source)\b[\s\S]*\b(?:curl|wget)\b', 'eval / source of a remote script'),
        (r'(?:^|[\s;&|])(?:\.|source)\s+<\(\s*(?:curl|wget)\b', 'eval / source of a remote script'),
        (r'\b' + _REMOTE_FETCH + r'\b[\s\S]*\|\s*(?:iex|invoke-expression)\b', 'remote script run with Invoke-Expression'),
        (_RUN_AS_CODE + r'[\s\S]*\b' + _REMOTE_FETCH + r'\b', 'remote script run with Invoke-Expression'),
        (r'\b(?:powershell|pwsh)(?:\.exe)?\b[^\n;|&]*\s-e(?:c|n\w*)?\s', 'encoded PowerShell command (-EncodedCommand)'),
        (r'(?:^|\s)-encodedcommand\b', 'encoded PowerShell command (-EncodedCommand)'),
        (r'\bfrombase64string\b[\s\S]*' + _RUN_AS_CODE, 'decoded base64 run as code'),
        (_RUN_AS_CODE + r'[\s\S]*\bfrombase64string\b', 'decoded base64 run as code'),
        (r'\bbase64\s+(?:-d|-D|--decode)\b[\s\S]*\|\s*' + _POSIX_SHELL, 'decoded base64 piped to a shell'),
        # Exfiltration and disabling protections.
        (r'\bbase64\b[\s\S]*\|\s*(curl|wget|nc|ncat|netcat)\b', 'base64 pipe to network exfil'),
        (r'\b(nc|ncat|netcat)\b[^\n]*\s+-e\s+', 'netcat exec (-e)'),
        (r'\bcurl\b[^\n]*\s(--data|-d|--upload-file|-T)\b[^\n]*(/etc/passwd|/etc/shadow|\.ssh/)', 'credential exfil via curl'),
        (
            r'\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n]*-(?:infile|body)\b[^\n]*'
            r'(?:\.ssh[\\/]|id_rsa|id_ed25519|/etc/(?:passwd|shadow)|\.aws[\\/]credentials)',
            'credential exfil via web request',
        ),
        (r'\b(?:set|add)-mppreference\b[^\n]*\s-(?:disable\w*|exclusion\w*)\b', 'Microsoft Defender tampering'),
        (r'\bset-executionpolicy\b(?![^\n;|]*-scope\s+process\b)', 'persistent execution-policy change'),
    )
)
#: Line continuations (sh ``\``, PowerShell backtick, cmd ``^``) that could split a denied pattern over lines.
_LINE_CONTINUATION = re.compile(r'[\\`^]\r?\n')


def validate_run_command_text(command: str) -> str | None:
    """Return an error string if ``command`` is too long or matches a denylist pattern."""
    text = (command or '').strip()
    if not text:
        return 'Tool error: `command` must not be empty.'
    if len(text) > _MAX_COMMAND_CHARS:
        return f'Tool error: `command` is too long (max {_MAX_COMMAND_CHARS} characters).'
    variants = (text, _LINE_CONTINUATION.sub(' ', text))
    for pattern, label in _DENIED_COMMAND_PATTERNS:
        if any(pattern.search(variant) for variant in variants):
            return f'Tool error: command blocked by safety policy ({label}).'
    return None


def _command_preview(command: str) -> str:
    """One-line form of a (possibly multi-line) command for reports and listings."""
    lines = [line.strip() for line in (command or '').strip().splitlines() if line.strip()]
    if len(lines) <= 1:
        return lines[0] if lines else ''
    return f'{lines[0]} … (+{len(lines) - 1} more lines)'

STATUS_RUNNING = 'running'
STATUS_EXITED = 'exited'
STATUS_KILLED = 'killed'

__all__ = [
    'BACKGROUND_COMMAND_NAME',
    'HarnessCommandResult',
    'KILL_BACKGROUND_COMMAND_NAME',
    'LIST_BACKGROUND_COMMANDS_NAME',
    'RUN_COMMAND_NAME',
    'RUN_COMMAND_STREAM_TAG_PREFIX',
    'WAIT_FOR_COMMAND_NAME',
    'background_command_jobs',
    'background_command_tool',
    'background_command_tools',
    'handle_background_command_terminal_closed',
    'kill_background_command_tool',
    'kill_session_background_commands',
    'list_background_commands_tool',
    'normalize_run_command_elevation',
    'run_command_tool',
    'run_harness_command',
    'validate_run_command_text',
    'wait_for_command_tool',
]


_LEADING_SUDO_VALUE_FLAGS = frozenset({'-u', '-g', '-C', '-D', '-p', '-r', '-t', '-U'})


def _split_first_token(text: str) -> tuple[str, str]:
    """``'a  b c'`` -> ``('a', 'b c')``; the remainder keeps its own internal spacing."""

    parts = re.split(r'\s+', text, maxsplit=1)
    head = parts[0] if parts else ''
    rest = parts[1] if len(parts) > 1 else ''
    return head, rest


def normalize_run_command_elevation(command: str, elevate: bool = False) -> tuple[str, bool]:
    """Strip a leading ``sudo`` (and common flags) and return ``(command, elevate)``.

    Only the ``sudo …`` prefix is consumed; the rest of the line is returned
    verbatim so quoting and internal whitespace of the real command survive.
    """

    text = (command or '').strip()
    head, rest = _split_first_token(text)
    if head.lower() != 'sudo':
        return text, bool(elevate)
    while rest:
        token, remainder = _split_first_token(rest)
        if token == '--':
            rest = remainder
            break
        if token in _LEADING_SUDO_VALUE_FLAGS:
            _, rest = _split_first_token(remainder)
            continue
        if token.startswith('-'):
            rest = remainder
            continue
        break
    return rest, True


@dataclass
class CommandJob:
    """One spawned shell command and its rolling output buffer."""

    job_id: str
    session_id: str
    command_text: str
    cwd_label: str
    proc: asyncio.subprocess.Process | None
    started_at: float  # time.monotonic()
    #: Rolling output as appended chunks (joined on demand); bounded by ``_MAX_CAPTURE_CHARS``.
    buffer_chunks: deque[str] = field(default_factory=deque)
    buffer_len: int = 0
    #: Absolute char index of ``buffer[0]`` in the full output stream (grows when old output is dropped).
    buffer_start: int = 0
    #: Absolute char index up to which output was already reported to the model.
    read_offset: int = 0
    status: str = STATUS_RUNNING
    exit_code: int | None = None
    done: asyncio.Event = field(default_factory=asyncio.Event)
    reader_task: asyncio.Task | None = None
    elevated: bool = False
    elevated_handle: ElevatedJobHandle | None = None
    #: ``time.monotonic()`` when the job finished (for TTL eviction of unreported jobs).
    finished_at: float | None = None

    @property
    def buffer(self) -> str:
        return ''.join(self.buffer_chunks)

    def elapsed_sec(self) -> int:
        return max(0, int(time.monotonic() - self.started_at))


_JOBS: dict[str, CommandJob] = {}


def background_command_jobs() -> dict[str, CommandJob]:
    """Live job registry (exposed for tests and session cleanup)."""
    return _JOBS


def _run_command_stream_tag(command_id: str) -> str:
    return f'{RUN_COMMAND_STREAM_TAG_PREFIX}{command_id}'


def _run_command_tab_label(command_text: str) -> str:
    text = (command_text or '').strip().replace('\n', ' ')
    if len(text) <= _RUN_COMMAND_LABEL_MAX:
        return text or RUN_COMMAND_NAME
    return text[: _RUN_COMMAND_LABEL_MAX - 1] + '…'


async def _emit_run_command_nested(
    session_id: str,
    stream_tag: str,
    event: str,
    data: dict[str, object],
) -> None:
    session = get_session(session_id)
    queue = session.planning_nested_events_q
    if queue is None:
        return
    await queue.put((stream_tag, {'event': event, 'data': data}))


async def _emit_run_command_chunk(session_id: str, job: CommandJob, delta: str) -> None:
    if not delta:
        return
    await _emit_run_command_nested(
        session_id,
        _run_command_stream_tag(job.job_id),
        'tool_exec_chunk',
        {
            'delta': delta,
            'stream_tag': _run_command_stream_tag(job.job_id),
            'label': _run_command_tab_label(job.command_text),
        },
    )


async def _emit_run_command_open(session_id: str, job: CommandJob) -> None:
    label = _run_command_tab_label(job.command_text)
    stream_tag = _run_command_stream_tag(job.job_id)
    await _emit_run_command_nested(
        session_id,
        stream_tag,
        'background_command_open',
        {
            'command_id': job.job_id,
            'command_text': job.command_text,
            'cwd_label': job.cwd_label,
            'label': label,
            'stream_tag': stream_tag,
        },
    )


async def _emit_run_command_complete(session_id: str, job: CommandJob) -> None:
    label = _run_command_tab_label(job.command_text)
    stream_tag = _run_command_stream_tag(job.job_id)
    await _emit_run_command_nested(
        session_id,
        stream_tag,
        'tool_exec_complete',
        {
            'stream_tag': stream_tag,
            'label': label,
            'exit_code': job.exit_code,
        },
    )


def _append_output(job: CommandJob, text: str) -> None:
    """Append without copying the whole buffer; drop the oldest output past ``_MAX_CAPTURE_CHARS``."""
    if not text:
        return
    job.buffer_chunks.append(text)
    job.buffer_len += len(text)
    overflow = job.buffer_len - _MAX_CAPTURE_CHARS
    while overflow > 0 and job.buffer_chunks:
        head = job.buffer_chunks[0]
        if len(head) <= overflow:
            job.buffer_chunks.popleft()
            cut = len(head)
        else:
            job.buffer_chunks[0] = head[overflow:]
            cut = overflow
        job.buffer_len -= cut
        job.buffer_start += cut
        overflow -= cut


def _consume_new_output(job: CommandJob) -> tuple[str, bool]:
    """Return output since the last report and whether some of it was already dropped."""
    dropped = job.read_offset < job.buffer_start
    start = max(job.read_offset - job.buffer_start, 0)
    text = job.buffer[start:]
    job.read_offset = job.buffer_start + job.buffer_len
    return text, dropped


async def _deliver(job: CommandJob, decoder: codecs.IncrementalDecoder, block: bytes, *, final: bool = False) -> None:
    chunk = decoder.decode(block, final)
    _append_output(job, chunk)
    await _emit_run_command_chunk(job.session_id, job, chunk)


async def _drain_detached(job: CommandJob, read_task: asyncio.Task, decoder: codecs.IncrementalDecoder) -> None:
    """Keep collecting output a still-running grandchild writes after the shell exited (until EOF)."""
    stdout = job.proc.stdout if job.proc is not None else None
    try:
        block = await read_task
        while block and stdout is not None:
            await _deliver(job, decoder, block)
            block = await stdout.read(_READ_BLOCK_BYTES)
        await _deliver(job, decoder, b'', final=True)
    except (asyncio.CancelledError, OSError, ValueError):
        pass


async def _wait_for_returncode(proc: asyncio.subprocess.Process, poll_sec: float = 0.2) -> int:
    while proc.returncode is None:
        await asyncio.sleep(poll_sec)
    return proc.returncode


async def _pump_pipe(job: CommandJob, decoder: codecs.IncrementalDecoder) -> None:
    """Read stdout until EOF, or until the shell exited and the pipe stayed quiet for the drain grace."""
    proc = job.proc
    stdout = proc.stdout if proc is not None else None
    if proc is None or stdout is None:
        return
    # ``proc.wait()`` only resolves once every pipe is closed too, so it cannot detect "shell exited, pipe still
    # held"; ``proc.returncode`` is set as soon as the process itself exits.
    exit_task = asyncio.ensure_future(_wait_for_returncode(proc))
    read_task: asyncio.Task | None = None
    try:
        while True:
            if read_task is None:
                read_task = asyncio.ensure_future(stdout.read(_READ_BLOCK_BYTES))
            if exit_task.done():
                done, _ = await asyncio.wait({read_task}, timeout=_PIPE_DRAIN_GRACE_SEC)
                if not done:
                    # Inherited pipe still open: report the exit now, keep draining in the background.
                    asyncio.create_task(_drain_detached(job, read_task, decoder))
                    read_task = None
                    return
            else:
                await asyncio.wait({read_task, exit_task}, return_when=asyncio.FIRST_COMPLETED)
                if not read_task.done():
                    continue
            block = read_task.result()
            read_task = None
            if not block:
                break
            await _deliver(job, decoder, block)
        await _deliver(job, decoder, b'', final=True)
    finally:
        if read_task is not None and not read_task.done():
            read_task.cancel()
        if not exit_task.done():
            exit_task.cancel()


def _evict_finished_jobs(now: float | None = None) -> None:
    """Drop finished jobs whose output nobody collected within ``_FINISHED_JOB_TTL_SEC``."""
    ts = time.monotonic() if now is None else now
    stale = [
        job_id
        for job_id, job in _JOBS.items()
        if job.status != STATUS_RUNNING and job.finished_at is not None and ts - job.finished_at > _FINISHED_JOB_TTL_SEC
    ]
    for job_id in stale:
        _JOBS.pop(job_id, None)


async def _pump_output(job: CommandJob) -> None:
    """Stream merged stdout+stderr into the rolling buffer, then record the exit."""
    decoder = codecs.getincrementaldecoder('utf-8')('replace')
    try:
        handle = job.elevated_handle
        if handle is not None:
            async for block in handle.iter_chunks():
                chunk = decoder.decode(block)
                _append_output(job, chunk)
                await _emit_run_command_chunk(job.session_id, job, chunk)
            tail = decoder.decode(b'', True)
            _append_output(job, tail)
            await _emit_run_command_chunk(job.session_id, job, tail)
        else:
            await _pump_pipe(job, decoder)
    finally:
        if job.elevated_handle is not None:
            code = await job.elevated_handle.wait()
        elif job.proc is not None:
            code = job.proc.returncode if job.proc.returncode is not None else await job.proc.wait()
        else:
            code = 1
        job.exit_code = code
        if job.status == STATUS_RUNNING:
            job.status = STATUS_EXITED
        job.finished_at = time.monotonic()
        job.done.set()
        await _emit_run_command_complete(job.session_id, job)


def _normalize_wait_seconds(wait_seconds: object, *, default: float) -> tuple[float | None, str | None]:
    if wait_seconds is None:
        return float(default), None
    if isinstance(wait_seconds, bool) or not isinstance(wait_seconds, (int, float)):
        return None, 'Tool error: `wait_seconds` must be a number.'
    value = float(wait_seconds)
    if value < 0:
        return None, 'Tool error: `wait_seconds` must be zero or positive.'
    return min(value, float(CLARA_RUN_COMMAND_MAX_WAIT_SEC)), None


def _truncate_report_output(text: str) -> str:
    from valkade_backend.tools.workspace import truncate_text_head_tail

    return truncate_text_head_tail(text, _MAX_REPORT_CHARS)


def _running_session_jobs(session_id: str) -> list[CommandJob]:
    return [job for job in _JOBS.values() if job.session_id == session_id and job.status == STATUS_RUNNING]


def _format_report(job: CommandJob, *, waited_sec: float) -> str:
    new_output, dropped = _consume_new_output(job)
    # Colors are forced on for the terminal tab; the model gets the text without escapes and redraws.
    new_output = plain_terminal_text(new_output)
    lines = [
        'Command report:',
        f'- Command id: `{job.job_id}`',
        f'- Command: `{_command_preview(job.command_text)}`',
        f'- Working directory: `{job.cwd_label}`',
    ]
    if job.elevated:
        lines.append(f'- Elevation: `{elevation_privilege_label()}`')
    if job.status == STATUS_RUNNING:
        lines.append(f'- Status: still running after {job.elapsed_sec()}s (waited {int(waited_sec)}s this call)')
    elif job.status == STATUS_KILLED:
        lines.append(f'- Status: killed after {job.elapsed_sec()}s')
    else:
        lines.append(f'- Status: exited with code {job.exit_code} after {job.elapsed_sec()}s')
    if dropped:
        lines.append(f'- Note: older output beyond the {_MAX_CAPTURE_CHARS}-char capture buffer was dropped.')
    lines.append('')
    if new_output.strip():
        lines.append('New output:')
        lines.append(_truncate_report_output(new_output).rstrip())
    else:
        lines.append('New output: (none)')
    # Scan the whole new output (not the truncated slice) for bash habits the shell rejected.
    hints = agent_shell_error_hints(new_output)
    if hints:
        lines.append('')
        lines.append('Shell hints:')
        lines.extend(f'- {hint}' for hint in hints)
    if job.status == STATUS_RUNNING:
        lines.append('')
        lines.append(
            f'Next: `{BACKGROUND_COMMAND_NAME}` (action="wait" or "kill", command_id `{job.job_id}`), '
            'or leave it running (e.g. dev servers) and continue with other work.'
        )
    return '\n'.join(lines) + '\n'


async def _wait_and_report(job: CommandJob, wait_sec: float) -> str:
    started = time.monotonic()
    if wait_sec > 0 and not job.done.is_set():
        try:
            await asyncio.wait_for(asyncio.shield(job.done.wait()), timeout=wait_sec)
        except asyncio.TimeoutError:
            pass
    report = _format_report(job, waited_sec=time.monotonic() - started)
    if job.status != STATUS_RUNNING:
        _JOBS.pop(job.job_id, None)
    return report


async def _kill_job(job: CommandJob) -> None:
    from valkade_backend.runtime.python_env import _terminate_subprocess_tree

    if job.status == STATUS_RUNNING:
        job.status = STATUS_KILLED
    if job.elevated_handle is not None:
        await job.elevated_handle.kill()
        return
    if job.proc is not None:
        await _terminate_subprocess_tree(job.proc)
        _kill_orphaned_group(job.proc)


def _kill_orphaned_group(proc: asyncio.subprocess.Process) -> None:
    """POSIX: the shell may be gone while children it started live on in its session's process group.

    Jobs spawn with ``start_new_session=True``, so the group id is the shell's pid and never ours.
    """
    if sys.platform.startswith('win') or not isinstance(proc.pid, int) or proc.pid <= 0:
        return
    try:
        if os.getpgid(0) == proc.pid:
            return
        os.killpg(proc.pid, signal.SIGTERM)
    except (ProcessLookupError, PermissionError, OSError):
        pass


async def _start_job(
    session_id: str,
    *,
    command: str,
    cwd_label: str,
    cwd: str,
    env: dict[str, str] | None,
    elevated: bool = False,
) -> tuple[CommandJob | None, str | None]:
    shell_problem = agent_shell_command_problem(command)
    if shell_problem:
        return None, shell_problem
    try:
        proc = await spawn_agent_shell(
            command,
            cwd=cwd,
            env=env,
            stdin=asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            start_new_session=True,
        )
    except (OSError, NotImplementedError) as exc:
        # NotImplementedError: a SelectorEventLoop on Windows (e.g. uvicorn reload) cannot spawn subprocesses.
        return None, f'Tool error: command failed to start: {exc!r}'
    _evict_finished_jobs()
    job = CommandJob(
        job_id=uuid.uuid4().hex[:8],
        session_id=session_id,
        command_text=command,
        cwd_label=cwd_label,
        proc=proc,
        started_at=time.monotonic(),
        elevated=elevated,
    )
    job.reader_task = asyncio.create_task(_pump_output(job))
    _JOBS[job.job_id] = job
    await _emit_run_command_open(session_id, job)
    return job, None


async def _start_elevated_job(
    session_id: str,
    *,
    command: str,
    cwd_label: str,
    cwd: str,
    env: dict[str, str] | None,
    persist: bool,
) -> tuple[CommandJob | None, str | None]:
    if not admin_elevation_supported():
        return None, 'Tool error: admin commands are supported on Windows and Linux only.'
    if is_currently_privileged():
        return await _start_job(
            session_id,
            command=command,
            cwd_label=cwd_label,
            cwd=cwd,
            env=env,
            elevated=True,
        )
    job_id = uuid.uuid4().hex[:8]
    handle, err = await start_elevated_job(
        session_id,
        job_id=job_id,
        command=command,
        cwd=cwd,
        env=env,
        persist=persist,
    )
    if err or handle is None:
        return None, err or 'Tool error: elevated command failed to start.'
    job = CommandJob(
        job_id=job_id,
        session_id=session_id,
        command_text=command,
        cwd_label=cwd_label,
        proc=None,
        started_at=time.monotonic(),
        elevated=True,
        elevated_handle=handle,
    )
    job.reader_task = asyncio.create_task(_pump_output(job))
    _JOBS[job.job_id] = job
    await _emit_run_command_open(session_id, job)
    return job, None


@dataclass(frozen=True)
class HarnessCommandResult:
    """Outcome of :func:`run_harness_command`."""

    exit_code: int | None
    output: str
    duration_sec: float
    timed_out: bool = False
    stopped: bool = False
    start_error: str = ''

    @property
    def passed(self) -> bool:
        return not (self.start_error or self.timed_out or self.stopped) and self.exit_code == 0


async def run_harness_command(
    session_id: str,
    *,
    command: str,
    cwd_label: str,
    cwd: str,
    timeout_sec: float,
    stop_event: asyncio.Event | None = None,
) -> HarnessCommandResult:
    """Run one command to its end for the harness itself: no approval card, never left in the background.

    The caller decides that the command may run (see :mod:`valkade_backend.verify`). Output streams to
    the same terminal tab a ``run_command`` job gets. A timeout, ``stop_event`` or cancellation kills it.
    """
    from valkade_backend.runtime.python_env import session_workspace_subprocess_env, with_subprocess_color_env

    env = session_workspace_subprocess_env(get_session(session_id)) or with_subprocess_color_env()
    job, start_err = await _start_job(session_id, command=command, cwd_label=cwd_label, cwd=cwd, env=env)
    if job is None:
        return HarnessCommandResult(None, '', 0.0, start_error=start_err or 'Tool error: command failed to start.')
    done = asyncio.ensure_future(job.done.wait())
    stop = asyncio.ensure_future(stop_event.wait()) if stop_event is not None else None
    timed_out = stopped = False
    try:
        finished, _ = await asyncio.wait(
            {done} if stop is None else {done, stop},
            timeout=timeout_sec,
            return_when=asyncio.FIRST_COMPLETED,
        )
        if done not in finished:
            stopped = stop is not None and stop in finished
            timed_out = not stopped
    finally:
        if stop is not None:
            stop.cancel()
        if not job.done.is_set():
            await _kill_job(job)
            try:
                await asyncio.wait_for(asyncio.shield(done), timeout=_KILL_REPORT_TIMEOUT_SEC)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                pass
        done.cancel()
        _JOBS.pop(job.job_id, None)
    return HarnessCommandResult(
        exit_code=job.exit_code,
        output=job.buffer,
        duration_sec=time.monotonic() - job.started_at,
        timed_out=timed_out,
        stopped=stopped,
    )


def _find_session_job(session_id: str, command_id: str) -> tuple[CommandJob | None, str | None]:
    cleaned = (command_id or '').strip()
    job = _JOBS.get(cleaned)
    if job is None or job.session_id != session_id:
        running = _running_session_jobs(session_id)
        hint = (
            f' Running commands: {", ".join(f"`{j.job_id}`" for j in running)}.'
            if running
            else ' No background commands are running in this session.'
        )
        return None, f'Tool error: no background command with id `{cleaned or "(empty)"}`.{hint}'
    return job, None


@tool(RUN_COMMAND_NAME, description=describe(
    'Run a shell command as a managed background job (stdout+stderr merged)',
    when='builds, tests, git, scripts, and dev servers',
    not_='interactive commands (stdin is closed)',
    shape=(
        f'waits `wait_seconds` (default {CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC}s, max {CLARA_RUN_COMMAND_MAX_WAIT_SEC}s); '
        f'if still running, returns a command id for `{BACKGROUND_COMMAND_NAME}`; `elevate` requires Admin'
    ),))
async def run_command_tool(
    command: Annotated[str, 'command line or short script'],
    cwd: Annotated[str, 'workspace-relative working dir (empty = root)'] = '',
    wait_seconds: Annotated[
        float,
        none_to_default(float(CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC)),
        'seconds to wait; 0 = fire and forget',
    ] = float(CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC),
    elevate: Annotated[bool, 'run as admin/root (needs Admin)'] = False,
) -> str:

    sid = (current_session_id.get() or '').strip()
    if not sid:
        return 'Tool error: no active session.'
    blocked = mutation_tools_blocked_reason(sid)
    if blocked:
        return blocked
    session = get_session(sid)

    if isinstance(elevate, str):
        elevate = elevate.strip().lower() in {'1', 'true', 'yes', 'on'}
    else:
        elevate = bool(elevate)
    command_text, elevate = normalize_run_command_elevation((command or '').replace('\r\n', '\n'), elevate)
    denied = validate_run_command_text(command_text) or agent_shell_command_problem(command_text)
    if denied:
        return denied
    if elevate and not admin_elevation_supported():
        return 'Tool error: admin commands are supported on Windows and Linux only.'
    wait_sec, wait_err = _normalize_wait_seconds(wait_seconds, default=CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC)
    if wait_err:
        return wait_err
    assert wait_sec is not None
    if elevate and not session.admin_elevation_granted:
        from valkade_backend.tools.deferred_hitl import (
            deferred_tool_hitl_bypass,
            maybe_await_hitl_for_admin_elevation,
        )

        if deferred_tool_hitl_bypass.get():
            return (
                'Tool error: administrator access is off. The user must enable Admin in the composer '
                '(shield chip) before elevated `run_command` / `sudo` can run.'
            )
        return maybe_await_hitl_for_admin_elevation(
            session,
            tool_name=RUN_COMMAND_NAME,
            tool_input={
                'command': command_text,
                'cwd': cwd,
                'wait_seconds': wait_sec,
                'elevate': True,
            },
        )

    from valkade_backend.tools.deferred_hitl import maybe_await_hitl_for_deferred_tool

    pending = maybe_await_hitl_for_deferred_tool(
        session,
        tool_name=RUN_COMMAND_NAME,
        tool_input={
            'command': command_text,
            'cwd': cwd,
            'wait_seconds': wait_sec,
            'elevate': elevate,
        },
    )
    if pending:
        return pending

    # Re-check after HITL in case the approved payload was mutated somehow.
    denied_after = validate_run_command_text(command_text)
    if denied_after:
        return denied_after

    from valkade_backend.tools.workspace import get_active_workspace_root, normalize_relative_path

    try:
        workspace_root = get_active_workspace_root()
        cwd_path = normalize_relative_path(workspace_root, cwd or '.')
    except ValueError as exc:
        return f'Tool error: {exc}'
    if not cwd_path.is_dir():
        return f'Tool error: working directory `{cwd.strip() or "."}` does not exist in the workspace.'
    cwd_label = cwd.strip().replace('\\', '/') or '.'

    running = _running_session_jobs(sid)
    if len(running) >= _MAX_RUNNING_JOBS_PER_SESSION:
        listing = ', '.join(f'`{job.job_id}` ({_command_preview(job.command_text)})' for job in running)
        return (
            f'Tool error: {_MAX_RUNNING_JOBS_PER_SESSION} background commands are already running: {listing}. '
            f'Finish or stop one with `{BACKGROUND_COMMAND_NAME}` (action="kill") first.'
        )

    from valkade_backend.runtime.python_env import session_workspace_subprocess_env, with_subprocess_color_env

    env = session_workspace_subprocess_env(session) or with_subprocess_color_env()
    if elevate:
        job, start_err = await _start_elevated_job(
            sid,
            command=command_text,
            cwd_label=cwd_label,
            cwd=str(cwd_path),
            env=env,
            persist=bool(session.admin_elevation_granted),
        )
    else:
        job, start_err = await _start_job(
            sid,
            command=command_text,
            cwd_label=cwd_label,
            cwd=str(cwd_path),
            env=env,
        )
    if start_err:
        return start_err
    assert job is not None
    return await _wait_and_report(job, wait_sec)


async def _wait_for_command_impl(command_id: str, wait_seconds: float | None = None) -> str:
    sid = (current_session_id.get() or '').strip()
    if not sid:
        return 'Tool error: no active session.'
    wait_sec, wait_err = _normalize_wait_seconds(wait_seconds, default=CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC)
    if wait_err:
        return wait_err
    assert wait_sec is not None
    job, find_err = _find_session_job(sid, command_id)
    if find_err:
        return find_err
    assert job is not None
    return await _wait_and_report(job, wait_sec)


async def _kill_background_command_impl(command_id: str) -> str:
    sid = (current_session_id.get() or '').strip()
    if not sid:
        return 'Tool error: no active session.'
    job, find_err = _find_session_job(sid, command_id)
    if find_err:
        return find_err
    assert job is not None
    if job.status == STATUS_RUNNING:
        await _kill_job(job)
    return await _wait_and_report(job, _KILL_REPORT_TIMEOUT_SEC)


def _list_background_commands_impl() -> str:
    sid = (current_session_id.get() or '').strip()
    if not sid:
        return 'Tool error: no active session.'
    jobs = [job for job in _JOBS.values() if job.session_id == sid]
    if not jobs:
        return 'No background commands in this session.'
    lines = ['Background commands:']
    for index, job in enumerate(sorted(jobs, key=lambda j: j.started_at), start=1):
        if job.status == STATUS_RUNNING:
            status = f'running ({job.elapsed_sec()}s)'
        elif job.status == STATUS_KILLED:
            status = 'killed'
        else:
            status = f'exited (code {job.exit_code})'
        one_line = _command_preview(job.command_text)
        command_preview = one_line if len(one_line) <= 80 else one_line[:77] + '...'
        lines.append(f'{index}. `{job.job_id}` — {status} — `{command_preview}` (cwd `{job.cwd_label}`)')
    return '\n'.join(lines) + '\n'


@tool(
    BACKGROUND_COMMAND_NAME,
    description=describe(
        'Manage background commands started by `run_command`: wait for new output, kill a process tree, or list jobs',
        when='a `run_command` job is still running or you need to check/stop session jobs',
        shape=(
            '`action`: wait|kill|list; `command_id` required for wait/kill; '
            f'`wait_seconds` for wait (default {CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC}s, 0 = status check, max {CLARA_RUN_COMMAND_MAX_WAIT_SEC}s)'
        ),
    ),
)
async def background_command_tool(
    action: Annotated[Literal['wait', 'kill', 'list'], 'operation to perform'],
    command_id: Annotated[str, 'id from `run_command` (for wait/kill)'] = '',
    wait_seconds: Annotated[
        float,
        none_to_default(float(CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC)),
        'seconds to wait (for wait; 0 = status check)',
    ] = float(CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC),
) -> str:
    act = str(action or '').strip().lower()
    if act == 'list':
        return _list_background_commands_impl()
    if act == 'wait':
        return await _wait_for_command_impl(command_id, wait_seconds)
    if act == 'kill':
        return await _kill_background_command_impl(command_id)
    return 'Tool error: `action` must be wait, kill, or list.'


@tool(WAIT_FOR_COMMAND_NAME, description=describe(
    'Wait longer on a running background command and collect its new output.',
    when=f'`{RUN_COMMAND_NAME}` reported a command as still running and you need its result or logs.',
    shape=f'waits up to `wait_seconds` (default {CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC}s, 0 = status check).',))
async def wait_for_command_tool(
    command_id: Annotated[str, 'id returned by run_command'],
    wait_seconds: Annotated[
        float,
        none_to_default(float(CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC)),
        'extra seconds to wait; 0 = status check',
    ] = float(CLARA_RUN_COMMAND_DEFAULT_WAIT_SEC),
) -> str:
    return await _wait_for_command_impl(command_id, wait_seconds)


@tool(KILL_BACKGROUND_COMMAND_NAME, description=describe(
    'Stop a background command started by `run_command` (terminates the whole process tree).',
    when='a command hangs, loops, or a dev server is no longer needed.',))
async def kill_background_command_tool(
    command_id: Annotated[str, 'id returned by run_command'],
) -> str:
    return await _kill_background_command_impl(command_id)


@tool(LIST_BACKGROUND_COMMANDS_NAME, description=describe(
    'List background commands started by `run_command` in this session.',
    when='recovering a lost command id or checking what is still running.',))
async def list_background_commands_tool() -> str:
    return _list_background_commands_impl()


async def handle_background_command_terminal_closed(session_id: str, command_id: str) -> tuple[bool, str]:
    """Kill a background command when the user closes its terminal tab; queue an agent note."""
    from valkade_backend.session.user_events import queue_user_event_note

    sid = (session_id or '').strip()
    cleaned = (command_id or '').strip()
    if not sid:
        return False, 'Missing session_id.'
    if not cleaned:
        return False, 'Missing command_id.'

    session = get_session(sid)
    job, find_err = _find_session_job(sid, cleaned)
    if find_err:
        note = (
            f'User closed the terminal tab for background command `{cleaned or "(empty)"}`, '
            'but that command is no longer tracked in this session (it may have already exited).'
        )
        queue_user_event_note(session, note)
        return True, note

    assert job is not None
    was_running = job.status == STATUS_RUNNING
    if was_running:
        await _kill_job(job)
        try:
            await asyncio.wait_for(job.done.wait(), timeout=_KILL_REPORT_TIMEOUT_SEC)
        except asyncio.TimeoutError:
            pass
    if job.status == STATUS_KILLED:
        status = f'killed (exit code {job.exit_code})' if job.exit_code is not None else 'killed'
    elif job.status == STATUS_EXITED:
        status = f'exited with code {job.exit_code}'
    else:
        status = 'still running'
    note = (
        f'User closed the terminal tab for background command `{job.job_id}` (`{job.command_text}`). '
        f'The command was {"terminated" if was_running else "already finished"} ({status}).'
    )
    queue_user_event_note(session, note)
    if job.status != STATUS_RUNNING:
        _JOBS.pop(job.job_id, None)
    return True, note


async def stop_running_session_commands(session_id: str) -> list[str]:
    """Kill the session's still-running background commands; return a ``` `id` (`command`) ``` line each.

    A sub-agent's jobs stop when its task ends, and its report lists them.
    """
    stopped: list[str] = []
    for job in _running_session_jobs(session_id):
        await _kill_job(job)
        stopped.append(f'`{job.job_id}` (`{_run_command_tab_label(job.command_text)}`)')
    return stopped


async def kill_session_background_commands(session_id: str) -> None:
    """Terminate and drop every job for a session (used when the session is cleared)."""
    for job_id, job in list(_JOBS.items()):
        if job.session_id != session_id:
            continue
        if job.status == STATUS_RUNNING:
            await _kill_job(job)
        _JOBS.pop(job_id, None)
    await shutdown_session_broker(session_id)


def background_command_tools() -> list[object]:
    return [
        run_command_tool,
        background_command_tool,
    ]
