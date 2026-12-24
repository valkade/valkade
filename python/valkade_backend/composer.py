"""SSE streaming agent entry point (LangGraph).

This module is the thin orchestrator above the graph runners:

1. ``POST /chat/stream`` (``routes.chat``) calls :func:`stream_agent_reply`.
2. This function resets session turn state, validates LLM config, then dispatches:
   - ``composer_mode == 'plan'`` → :func:`stream_plan_execute_langgraph`
   - otherwise → :func:`stream_single_agent_langgraph` (``lang_agent.graph``)
3. It relays SSE lines to the Electron renderer, then handles post-stream chores
   (checkpoint cleanup, in-memory history commit, checkpoint sync record for ``/load``,
   ``final_text``, ``[DONE]``).

HITL pauses (diff / copy / delete / accept-command review) happen *inside* the graph
runners via middleware. While paused, this generator simply does not yield until the
graph unblocks after ``POST /chat/agent-continue``. Abort is cooperative: the UI sets
``session.abort_event`` and this loop breaks on the next yielded line.

A stopped agent-mode turn keeps its checkpoint and is committed to history with an
``[Interrupted by the user]`` marker; the next turn gets a note with what was cut off.
Sub-agents (:mod:`~valkade_backend.lang_agent.subagents`) call this directly for their
one-shot turn and skip that bookkeeping.

A main session's turn counts as live for its sub-agents' reports while it runs; when it ends with
reports still waiting (and no other turn queued), ``subagent_results_ready`` goes out so Electron can
continue with them (``continue_with_subagent_results``).
"""

from __future__ import annotations

import dataclasses
import logging
from collections.abc import AsyncIterator
from contextlib import aclosing
from typing import Any

from fastapi import HTTPException

from valkade_backend.lang_agent.graph import stream_single_agent_langgraph
from valkade_backend.plan.plan_execute import stream_plan_execute_langgraph, PLAN_EXECUTE_APPLY_MODE
from valkade_backend.lang_agent.loop import AgentLoopOutcome, DEFAULT_AGENT_LOOP_POLICY, LangGraphWorkerOutcome
from valkade_backend.session.checkpointing import (
    SUBAGENT_RESULTS_KEY,
    delete_outer_thread,
    delete_outer_threads_for_session,
    forget_outer_thread_sync,
    settle_outer_thread,
)
from valkade_backend.lang_agent.streaming import model_chunk_sse_line, sse_line, status_event
from valkade_backend.config import MAX_TOOL_STATUS_LINE
from valkade_backend.domain import RuntimeConnection, SessionState
from valkade_backend.llm.factory import build_llm
from valkade_backend.logging.llm_interaction_logging import log_llm_user_request
from valkade_backend.llm.messages import stringify_content
from valkade_backend.llm.model_tuning import lowest_thinking
from valkade_backend.session import state as session_state
from valkade_backend.session.state import (
    current_connection_override,
    current_session_id,
    get_main_connection,
    get_session,
    touch_session,
)
from valkade_backend.session.user_events import INTERRUPTED_TURN_MARKER, queue_interrupted_turn_note
from valkade_backend.lang_agent.assistant_agents import begin_front_turn, put_back_unsaved_mail
from valkade_backend.lang_agent.subagents import (
    CONTINUE_WITH_REPORTS_TEXT,
    NO_NEW_REPORTS_TEXT,
    SubagentReport,
    drain_subagent_reports,
    format_subagent_reports,
    maybe_publish_results_ready,
    requeue_subagent_reports,
)
from valkade_backend.tools.workspace import truncate_text

logger = logging.getLogger('valkade.agent')

_THINKING_MODES = frozenset({'default', 'on', 'off'})


def conversation_connection(
    thinking_mode: str | None,
    reasoning_effort: str | None,
    connection_id: str | None = None,
    model: str | None = None,
) -> RuntimeConnection | None:
    """The connection a conversation's turn runs on, or ``None`` when it is the active one unchanged.

    ``connection_id`` is the model the conversation is on (a source deleted since falls back to the
    active one), and ``model`` the model name on it (the Claude source keeps one id for every Claude
    model). The thinking settings apply as if saved on that source in Settings, for this turn only.
    """
    try:
        main = get_main_connection()
    except HTTPException:
        # No source configured: the turn reports that itself.
        return None
    wanted = (connection_id or '').strip()
    connection = main
    if wanted and wanted != main.id:
        connection = next((c for c in session_state.runtime_config.connections if c.id == wanted), main)
    changes: dict[str, str] = {}
    name = (model or '').strip()
    if name and connection.id == wanted:
        changes['model'] = name
    mode = (thinking_mode or '').strip().lower()
    if mode in _THINKING_MODES:
        changes['thinking_mode'] = mode
    if reasoning_effort is not None:
        changes['reasoning_effort'] = reasoning_effort.strip().lower()
    changes = {field: value for field, value in changes.items() if getattr(connection, field) != value}
    if connection is main and not changes:
        return None
    return dataclasses.replace(connection, **changes) if changes else connection


def _front_connection(pinned: RuntimeConnection | None) -> RuntimeConnection | None:
    """The front agent's connection: the conversation's own on its lowest thinking (None: no source is set up)."""
    try:
        return lowest_thinking(pinned if pinned is not None else get_main_connection())
    except HTTPException:
        return None


async def stream_agent_reply(
    session_id: str,
    user_message: str | list[dict[str, Any]],
    apply_mode: bool = True,
    auto_apply_mode: bool = False,
    resume_checkpoint_id: str | None = None,
    composer_mode: str = 'agent',
    speech_enabled: bool = False,
    tts_provider: str = 'kokoro',
    user_message_id: str = '',
    admin_elevation_granted: bool = False,
    workspace_notes: list[str] | None = None,
    outcome_sink: LangGraphWorkerOutcome | None = None,
    continue_with_subagent_results: bool = False,
    thinking_mode: str | None = None,
    reasoning_effort: str | None = None,
    connection_id: str | None = None,
    model: str | None = None,
    front_agent: bool = False,
    projects: list[dict[str, Any]] | None = None,
) -> AsyncIterator[str]:
    """Run one user turn and yield SSE lines until ``data: [DONE]``.

    Parameters
    ----------
    session_id:
        In-memory session key (Electron conversation id).
    user_message:
        Plain text, or structured multimodal content blocks from the chat composer.
    apply_mode:
        Editor tools (write-through edits, commands) enabled when true (read-only tools when false).
    auto_apply_mode:
        Auto Run: when true, command / web / MCP tools skip their approval card. Edits never pause.
    admin_elevation_granted:
        Re-applies the conversation Admin chip so ``/load`` or a new session
        object cannot silently drop the agent’s elevated-command grant.
    resume_checkpoint_id:
        Optional LangGraph checkpoint to resume (single-agent mode only).
    composer_mode:
        ``'agent'`` (default ReAct) or ``'plan'`` (plan-and-execute pipeline).
    speech_enabled:
        Stored on the session for TTS-aware UI; does not change graph topology here.
    tts_provider:
        TTS backend for this turn (``kokoro`` or ``openai-compatible``); mood-tag prompt is OpenAI-only.
    workspace_notes:
        Facts from the UI since the last turn (e.g. files the user reset); injected before the first model call.
    outcome_sink:
        Filled with the turn's outcome on every exit path (a sub-agent's caller reads its report from it).
    continue_with_subagent_results:
        Ignore ``user_message``: this turn's input is the sub-agent reports waiting on the session (or a
        short "nothing new" line), and history records that text as the user message.
    thinking_mode, reasoning_effort, connection_id, model:
        The conversation's own model and thinking (``None``: the active model, and the source's
        thinking from Settings). They apply to this turn only, through
        :data:`current_connection_override`, so a turn running at the same time in another
        conversation keeps its own. Ignored for sub-agents, which follow their role.
    front_agent, projects:
        The durable assistant's turn as its front agent: read-only, on the lowest thinking its model has,
        with the tools to start agents in ``projects``
        (:mod:`~valkade_backend.lang_agent.assistant_agents`). An ordinary turn when Settings have
        sub-agents off.
    """
    session = get_session(session_id)
    touch_session(session)

    # --- Turn bootstrap: clear leftover HITL / plan state from a prior stream ---
    session.agent_pause_event = None
    session.agent_pause_note = None
    session.agent_pause_run_ms = None
    session.pending_plan_confirm_request = None
    session.plan_execute_aborted = False
    session.auto_apply_mode = auto_apply_mode
    is_subagent = bool(session.subagent_parent_session_id)
    thinking_pin = (
        None if is_subagent else conversation_connection(thinking_mode, reasoning_effort, connection_id, model)
    )
    front = False
    if not is_subagent:
        front = (
            front_agent
            and (composer_mode or 'agent').strip().lower() == 'agent'
            and begin_front_turn(
                session,
                projects=projects,
                connection=thinking_pin,
                user_text=None if continue_with_subagent_results else stringify_content(user_message),
            )
        )
        session.front_agent = front
    if front:
        apply_mode = False
        thinking_pin = _front_connection(thinking_pin)
    if session.admin_elevation_granted and not admin_elevation_granted:
        # The UI says Admin is off: do not leave a live elevated helper behind.
        from valkade_backend.runtime.admin_exec import shutdown_session_broker

        await shutdown_session_broker(session_id)
    session.admin_elevation_granted = bool(admin_elevation_granted)
    # Remember stream flags for tools/UI that read them after this generator returns.
    session.last_stream_apply_mode = apply_mode
    session.last_stream_auto_apply_mode = auto_apply_mode
    session.last_stream_speech_enabled = bool(speech_enabled)
    session.last_stream_tts_provider = (
        'openai-compatible' if tts_provider == 'openai-compatible' else 'kokoro'
    )
    session.current_user_message_id = (user_message_id or '').strip()
    session.pending_user_event_notes.extend(n.strip() for n in workspace_notes or [] if n and n.strip())
    # Reports this turn took as its input (the turn also tracks the ones it takes later).
    continue_reports: list[SubagentReport] = []
    if continue_with_subagent_results and not is_subagent:
        continue_reports = drain_subagent_reports(session)
        user_message = (
            format_subagent_reports(continue_reports, closing=CONTINUE_WITH_REPORTS_TEXT)
            if continue_reports
            else NO_NEW_REPORTS_TEXT
        )

    user_row: dict[str, Any] = {'role': 'user', 'content': user_message}
    if continue_with_subagent_results and not is_subagent:
        user_row[SUBAGENT_RESULTS_KEY] = True

    # ContextVar so tools/middleware can resolve the active session without threading ids.
    token = current_session_id.set(session_id)
    thinking_token = current_connection_override.set(thinking_pin) if thinking_pin is not None else None

    _preview = stringify_content(user_message).strip()
    _structured = not isinstance(user_message, str)
    log_llm_user_request(
        _preview or ('(multimodal turn)' if _structured else ''),
        session_id=session_id,
        apply_mode=apply_mode,
        auto_apply_mode=auto_apply_mode,
        structured=_structured,
    )

    session.abort_event.clear()
    # Shared outcome bag: graph runners mutate this; we use it after the stream ends.
    graph_outcome = outcome_sink if outcome_sink is not None else LangGraphWorkerOutcome()
    if not is_subagent:
        # Sub-agent reports queued from now on go to this turn instead of ``subagent_results_ready``.
        session.subagent_live_turns += 1
        # Every report this turn takes; put back if its thread is dropped, so none is lost.
        session.subagent_turn_reports = list(continue_reports)

    try:
        # Fail fast with a user-visible SSE error if no LLM connection is configured.
        try:
            build_llm()
        except HTTPException as exc:
            graph_outcome.mark_failed_configuration(str(exc.detail), final_text=str(exc.detail))
            yield sse_line(
                status_event(
                    'bootstrap',
                    'Configuration issue',
                    detail=truncate_text(str(exc.detail).replace('\n', ' '), MAX_TOOL_STATUS_LINE),
                    state='error',
                )
            )
            yield model_chunk_sse_line(exc.detail, 'agent')
            yield 'data: [DONE]\n\n'
            return

        mode = (composer_mode or 'agent').strip().lower()
        if not is_subagent:
            try:
                # Until this turn settles, ``/load`` must not keep a thread on its old sync row.
                await forget_outer_thread_sync(session_id)
            except Exception:
                logger.warning('clearing the outer checkpoint sync failed session=%s', session_id, exc_info=True)
        stream_fn =stream_plan_execute_langgraph if mode == 'plan' else stream_single_agent_langgraph
        stream_kwargs: dict[str, Any] = {
            'session': session,
            'user_message': user_message,
            'apply_mode': apply_mode,
            'session_id': session_id,
            'outcome': graph_outcome,
        }
        # Checkpoint resume is a single-agent feature (plan mode uses its own threads).
        if mode != 'plan':
            stream_kwargs['resume_checkpoint_id'] = resume_checkpoint_id

        # --- Relay graph SSE; honor abort between lines ---
        # ``aclosing`` runs the runner's cleanup (pump stop, stream counters) before the post-stream
        # chores below, not later from the event loop's async-generator hooks.
        async with aclosing(stream_fn(**stream_kwargs)) as graph_lines:
            async for line in graph_lines:
                # Once the runner has seen the abort itself it is winding down in order (e.g. settling
                # its sub-agent waiting pill); only a still-running stream is cut here.
                if session.abort_event.is_set() and graph_outcome.state == AgentLoopOutcome.RUNNING:
                    graph_outcome.mark_aborted(partial_text=graph_outcome.partial_text)
                    logger.info('Stream aborted for session %s', session_id)
                    break
                yield line

        # --- Post-stream: drop checkpoints based on outcome ---
        # A stopped agent turn keeps its thread: the next turn repairs its open tool calls instead.
        # An agent of the assistant keeps its thread however its run ended: it can be continued.
        kept_interrupted = graph_outcome.state == AgentLoopOutcome.ABORTED and mode != 'plan'
        if kept_interrupted and front:
            # The user talks over a front turn all the time: news it had not saved yet must come again.
            await put_back_unsaved_mail(session_id, session, apply_mode=apply_mode)
            if continue_reports and continue_reports[0] not in session.subagent_turn_reports:
                # This turn's whole input: a history rebuild must not bring it a second time.
                user_row['content'] = NO_NEW_REPORTS_TEXT
        if (
            graph_outcome.state != AgentLoopOutcome.COMPLETED
            and not kept_interrupted
            and session.assistant_agent is None
        ):
            # Failed turns (and stopped plan turns) leave a partial thread; delete so the next turn starts clean.
            thread_kind = 'plan' if mode == 'plan' else 'single'
            ck_apply = PLAN_EXECUTE_APPLY_MODE if mode == 'plan' else apply_mode
            await delete_outer_thread(session_id, thread_kind, apply_mode=ck_apply)
            # No thread left to repair: results stashed for its open spawn calls must not linger.
            session.subagent_interrupted_reports.clear()

        # Persist this turn in the in-memory session history (Electron may also mirror to SQLite).
        # Sub-agents are one-shot: their report goes back to the parent, not into a history.
        if is_subagent:
            pass
        elif kept_interrupted:
            _commit_interrupted_turn(session, user_row, graph_outcome)
        elif DEFAULT_AGENT_LOOP_POLICY.should_commit_history(graph_outcome):
            session.history.append(user_row)
            session.history.append({'role': 'assistant', 'content': graph_outcome.best_available_text()})

        if not is_subagent and session.active_langgraph_agent_streams == 0:
            try:
                if mode == 'plan':
                    # Plan turns run on their own threads: the agent's threads no longer cover history.
                    await delete_outer_threads_for_session(session_id, 'single')
                elif graph_outcome.state == AgentLoopOutcome.COMPLETED or kept_interrupted:
                    # The thread now covers this turn: record that for ``/load``, prune it.
                    await settle_outer_thread(session_id, apply_mode=apply_mode, history=session.history)
                else:
                    # This thread is gone; the other Editor mode's one does not have this turn either.
                    await delete_outer_thread(session_id, 'single', apply_mode=not apply_mode)
            except Exception:
                logger.warning('settling the outer checkpoint failed session=%s', session_id, exc_info=True)

        # Clean final assistant text for the UI (distinct from streamed token chunks).
        final_text = graph_outcome.final_text.strip()
        if final_text:
            yield sse_line({'type': 'final_text', 'text': final_text})

        yield 'data: [DONE]\n\n'
    except Exception as exc:
        # Unexpected failure: drop the checkpoint thread and surface a fatal SSE status.
        graph_outcome.mark_failed_runtime(
            f'{type(exc).__name__}: {exc}',
            final_text='Error: the LangChain backend failed while generating a response.',
            partial_text=graph_outcome.partial_text,
        )
        try:
            thread_kind = 'plan' if (composer_mode or 'agent').strip().lower() == 'plan' else 'single'
            ck_apply = PLAN_EXECUTE_APPLY_MODE if thread_kind == 'plan' else apply_mode
            if session.assistant_agent is None:
                await delete_outer_thread(session_id, thread_kind, apply_mode=ck_apply)
            if thread_kind == 'single' and not is_subagent:
                await delete_outer_thread(session_id, 'single', apply_mode=not apply_mode)
        except Exception:
            logger.debug('checkpoint cleanup after agent error failed', exc_info=True)
        yield sse_line(
            status_event(
                'fatal',
                'LangChain request failed',
                detail=f'{type(exc).__name__}: {exc}',
                state='error',
            )
        )
        yield model_chunk_sse_line('Error: the LangChain backend failed while generating a response.', 'agent')
        yield 'data: [DONE]\n\n'
    finally:
        if graph_outcome.state == AgentLoopOutcome.RUNNING:
            # Closed or cancelled before the runner settled (e.g. a sub-agent hard-stopped).
            graph_outcome.mark_aborted(partial_text=graph_outcome.partial_text)
        current_session_id.reset(token)
        if thinking_token is not None:
            try:
                current_connection_override.reset(thinking_token)
            except ValueError:
                # Closed from another context (e.g. collected): that context never saw the pin.
                pass
        if not is_subagent:
            plan_mode = (composer_mode or 'agent').strip().lower() == 'plan'
            _end_parent_turn(session_id, session, graph_outcome, plan_mode=plan_mode)


def _end_parent_turn(
    session_id: str,
    session: SessionState,
    outcome: LangGraphWorkerOutcome,
    *,
    plan_mode: bool,
) -> None:
    """A main session's turn ended: reports still waiting go out as ``subagent_results_ready``.

    A turn whose thread was dropped (it failed, or a plan turn stopped) puts back the reports it took:
    neither its checkpoint nor history keeps them. A failed turn does not notify (the next turn gets
    them; a fresh notification would only start another turn that fails the same way).
    """
    session.subagent_live_turns = max(0, session.subagent_live_turns - 1)
    taken, session.subagent_turn_reports = session.subagent_turn_reports, []
    failed = outcome.state in (AgentLoopOutcome.FAILED_CONFIGURATION, AgentLoopOutcome.FAILED_RUNTIME)
    dropped = failed or (outcome.state == AgentLoopOutcome.ABORTED and plan_mode)
    if taken and dropped:
        requeue_subagent_reports(session, taken)
        if failed:
            return
    try:
        maybe_publish_results_ready(session_id, ending_turn=True)
    except Exception:
        logger.warning('sub-agent results notification failed session=%s', session_id, exc_info=True)


def _commit_interrupted_turn(
    session: SessionState,
    user_row: dict[str, Any],
    outcome: LangGraphWorkerOutcome,
) -> None:
    """Keep a stopped agent turn: history gets the partial reply with a marker, the next turn a note.

    The checkpoint stays too, so the model sees its finished steps; the note carries what no
    checkpoint holds (the text of a step cut off mid-stream). A card still waiting when the turn
    stopped can no longer be answered, so its slot is cleared.
    """
    partial = outcome.partial_text.strip()
    session.history.append(user_row)
    session.history.append(
        {'role': 'assistant', 'content': f'{partial}\n\n{INTERRUPTED_TURN_MARKER}' if partial else INTERRUPTED_TURN_MARKER}
    )
    # News from its agents that the assistant was passing on is no request of the user's.
    request = '' if session.front_agent and user_row.get(SUBAGENT_RESULTS_KEY) else user_row['content']
    queue_interrupted_turn_note(session, request, outcome.uncommitted_text)
    session.pending_accept_command_request = None
    session.pending_delete_request = None


__all__ = ['stream_agent_reply']
