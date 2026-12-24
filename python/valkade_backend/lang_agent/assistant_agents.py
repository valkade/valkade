"""The durable assistant's agents: what its front agent starts, and what teams of them do together.

While front mode is on, the assistant itself only talks, looks things up and hands work out
(``SessionState.front_agent``). Each agent it starts is a sub-agent (:mod:`.subagents`: session, bus,
approval cards, stops) of the assistant's conversation, all on one level. Three things differ from an
ordinary sub-agent.

**Kinds.** A ``solo`` agent works alone. A ``lead`` plans and checks, and starts ``member`` agents of its
own that carry its id. A member reports to its lead (to the assistant once the lead has ended), the others
to the assistant.

**Mail.** Reports and messages wait in the receiver's ``subagent_pending_reports``: the assistant's, or an
agent's own. The assistant gets them the way an ordinary parent gets reports. An agent gets them before its
next model call (:class:`~valkade_backend.middleware.agent_mail_middleware.AgentMailMiddleware`), or as a
user message to its running Claude Code process. Mail a turn took but whose thread never got it goes back
(:func:`put_back_unsaved_mail`).

**Runs.** An agent that ended is kept, with its checkpoint thread or its Claude Code session, and runs again
when the assistant or its lead writes to it. Each run has its own outcome and edit journal and ends with one
``subagent_finished``. A lead's run is not over while members work or their mail waits: on ValkAde's engine
its turn waits, and on Claude Code, whose turn ends, the next one resumes it. A lead that waits hands its slot
back, or a cap of one would lock its team out.

Events besides the ordinary ones: ``subagent_started`` with ``agent_kind``, ``lead_id``, ``workspace_id``;
``subagent_continued {conversation_id}``; ``agent_message {parent_conversation_id, message_id, from, to, kind,
text}``, once, when something is sent; ``subagent_claude_cli_message {conversation_id, message_id, text}``.
"""

from __future__ import annotations

import asyncio
import contextvars
import dataclasses
import logging
import time
import uuid
from collections import OrderedDict
from collections.abc import AsyncIterator, Coroutine, Iterable
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from langchain_core.messages import HumanMessage

from valkade_backend.domain import (
    RuntimeConnection,
    RuntimeSubagentRole,
    SessionEditJournalState,
    SessionState,
)
from valkade_backend.lang_agent import subagents as sub
from valkade_backend.lang_agent.loop import AgentLoopOutcome, LangGraphWorkerOutcome
from valkade_backend.lang_agent.subagents import AGENT_MAIL_KEY, SubagentReport, SubagentRun
from valkade_backend.llm.agent_prompts import CLAUDE_TOOL_PREFIX, agent_block, front_agent_block, role_lines
from valkade_backend.session import state
from valkade_backend.session.user_events import drain_user_event_notes, queue_user_event_note

logger = logging.getLogger('valkade.agent.assistant_agents')

#: How the assistant is named in ``agent_message`` and by its agents.
ASSISTANT = 'assistant'
#: How a member names its lead.
LEAD = 'lead'

MAX_TEAM_MEMBERS = 8
MAX_LIVE_AGENTS = 16
#: Ended agents of a conversation that can still be continued; older ones are let go.
KEEP_ENDED = 24
#: Bridge calls must return well under Claude Code's MCP timeout.
_CLAUDE_WAIT_SEC = 40.0
#: Mail written to a Claude Code process that Electron could still hand back.
_SENT_KEPT = 64
_ABOUT_MAX_CHARS = 110

#: Closes mail that keeps an agent from ending: what it just wrote as its report went nowhere.
UNSENT_REPORT_TEXT = (
    'Go on. Your last message was not sent to anyone: when you are done, end with a full report that covers all of it.'
)


class _Slot:
    """An agent's place under its source's concurrency cap. A lead hands it back while it waits."""

    def __init__(self, semaphore: asyncio.Semaphore) -> None:
        self._semaphore = semaphore
        self._away = 0
        self.held = False

    async def take(self) -> None:
        while not self.held and not self._away:
            await self._semaphore.acquire()
            self.held = True
            if self._away:
                # A parallel call began to wait meanwhile.
                self.free()

    async def take_if_free(self) -> None:
        if not self.held and not self._semaphore.locked():
            await self.take()

    def free(self) -> None:
        if self.held:
            self.held = False
            self._semaphore.release()

    @asynccontextmanager
    async def handed_back(self, *, must_retake: bool = True) -> AsyncIterator[None]:
        self._away += 1
        self.free()
        try:
            yield
        finally:
            self._away -= 1
        # Not in the ``finally``: an agent that is being stopped needs no slot any more.
        await (self.take() if must_retake else self.take_if_free())


@dataclass(eq=False)
class Agent:
    """One agent of the assistant, across all its runs."""

    id: str
    name: str
    kind: str
    parent_session_id: str
    parent: SessionState
    child: SessionState
    #: Exactly what it was sent, the user's own words included.
    task: str
    #: One line for the others about what it does.
    about: str
    #: The source it runs on, as it was when it started: that engine has its context.
    connection: RuntimeConnection
    #: System prompt text. Fixed, so the prompt cache holds.
    prompt: str
    role: RuntimeSubagentRole | None = None
    apply_mode: bool = True
    lead: Agent | None = None
    project_name: str = ''
    #: The session that holds its project's language servers; empty without a project.
    workspace_host: str = ''
    run: SubagentRun | None = None
    slot: _Slot | None = None
    #: The model turn its run is in right now; None between turns.
    turn: asyncio.Future[None] | None = None
    #: That turn was cut short for a message; the run goes on with it.
    cut: bool = False
    #: How its last run ended (``completed`` | ``aborted`` | ``error``); empty before.
    outcome: str = ''
    ended_at: float = 0.0
    #: Its engine has something of it to go on from.
    has_context: bool = False
    #: Waits it is in right now (a lead).
    waiting: int = 0
    #: Something happened that a waiting lead wants to know.
    news: asyncio.Event = field(default_factory=asyncio.Event)
    #: Mail written to its Claude Code process, by id.
    sent: OrderedDict[str, SubagentReport] = field(default_factory=OrderedDict)

    @property
    def on_claude_code(self) -> bool:
        return self.connection.provider == 'claude-cli'

    @property
    def mail(self) -> dict[str, SubagentReport]:
        return self.child.subagent_pending_reports

    def started_fields(self) -> dict[str, Any]:
        """What ``subagent_started`` says about it besides the ordinary fields."""
        fields: dict[str, Any] = {'agent_kind': self.kind, 'workspace_id': (self.child.workspace_id or '').strip()}
        if self.lead is not None:
            fields['lead_id'] = self.lead.id
        return fields

    async def stopping(self, by: str) -> None:
        """A stop was asked for: what waits no longer wakes it, and a lead's team stops with it."""
        for box in (self.mail, self.sent):
            for key, mail in list(box.items()):
                box[key] = dataclasses.replace(mail, wake=False)
        self.news.set()
        for member in live_members(self):
            await sub.abort_subagent(member.id, by=by, discard_report=True)


# ---------------------------------------------------------------------------
# Front mode
# ---------------------------------------------------------------------------


def begin_front_turn(
    session: SessionState,
    *,
    project: dict[str, Any] | None,
    connection: RuntimeConnection | None,
    user_text: str | None,
) -> bool:
    """This turn of the assistant runs as the front agent; False when Settings have sub-agents off.

    ``connection`` is what its agents run on (None: the active source); ``user_text`` is what the user said,
    None or empty for a turn they did not start.
    """
    if session.subagent_parent_session_id or not sub.subagents_enabled():
        session.front_agent = False
        return False
    session.front_agent = True
    session.front_connection = connection
    session.front_project = project if project and str(project.get('id') or '').strip() else None
    said = (user_text or '').strip()
    session.front_user_turn = bool(said)
    if said:
        session.front_user_text = said
    for agent in session.assistant_agents.values():
        agent.child.auto_apply_mode = session.auto_apply_mode
    return True


def front_prompt(session: SessionState, *, claude_code: bool = False) -> str:
    return front_agent_block(
        _front_project_name(session),
        tool_prefix=CLAUDE_TOOL_PREFIX if claude_code else '',
    )


def _front_project_name(session: SessionState) -> str:
    row = session.front_project or {}
    return str(row.get('name') or row.get('id') or '').strip() or Path(session.workspace_path or '').name


def _in_another_project(agent: Agent) -> bool:
    """The user has moved the assistant to another project since the agent started."""

    def place(session: SessionState) -> str:
        return (session.workspace_id or session.workspace_path or '').strip()

    return bool(place(agent.child)) and place(agent.child) != place(agent.parent)


def front_agents_line(session: SessionState) -> str:
    """One compact per-turn line naming the assistant's agents ('' without any)."""
    agents = sorted(session.assistant_agents.values(), key=lambda a: (a.run is None, -a.ended_at))
    if not agents:
        return ''

    def words(agent: Agent) -> str:
        where = f', in project `{agent.project_name}`' if _in_another_project(agent) else ''
        return f'`{agent.name}` ({_state(agent)}{where})'

    shown = ', '.join(words(agent) for agent in agents[:12])
    more = f' and {len(agents) - 12} more' if len(agents) > 12 else ''
    return f'- Your agents: {shown}{more}.'


# ---------------------------------------------------------------------------
# Lookups
# ---------------------------------------------------------------------------


def live_agents(parent: SessionState) -> list[Agent]:
    return [agent for agent in parent.assistant_agents.values() if agent.run is not None]


def members(lead: Agent) -> list[Agent]:
    return [agent for agent in lead.parent.assistant_agents.values() if agent.lead is lead]


def live_members(lead: Agent) -> list[Agent]:
    return [agent for agent in members(lead) if agent.run is not None]


def _stopping(agent: Agent) -> bool:
    return agent.child.subagent_cancel_requested


def _state(agent: Agent) -> str:
    run = agent.run
    if run is not None:
        if not run.streaming:
            word = 'queued'
        elif agent.waiting:
            word = 'waiting for its team'
        else:
            word = 'working'
        return f'{word}, {sub._elapsed(time.monotonic() - run.started_at)}'
    return {'completed': 'done', 'aborted': 'stopped', 'error': 'failed'}.get(agent.outcome, 'ended')


@dataclass(frozen=True)
class _Caller:
    """Who called a tool: the assistant (``agent`` None) or one of its agents."""

    parent_session_id: str
    parent: SessionState
    agent: Agent | None

    def reachable(self) -> list[Agent]:
        """The agents it may name, itself left out."""
        agents = list(self.parent.assistant_agents.values())
        if self.agent is None:
            return agents
        lead = self.agent if self.agent.kind == 'lead' else self.agent.lead
        return [a for a in agents if lead is not None and a.lead is lead and a is not self.agent]


def _caller() -> _Caller | str:
    """The session a tool call runs in, or a tool error."""
    sid = (state.current_session_id.get() or '').strip()
    session = state.sessions.get(sid) if sid else None
    if session is None:
        return 'Tool error: no active session.'
    agent: Agent | None = session.assistant_agent
    if agent is not None:
        return _Caller(agent.parent_session_id, agent.parent, agent)
    if not session.front_agent:
        return 'Tool error: this conversation has no agents.'
    return _Caller(sid, session, None)


def _clean(name: str) -> str:
    return (name or '').strip().strip('`').strip()


def _find(agents: Iterable[Agent], name: str) -> Agent | None:
    wanted = _clean(name)
    agents = list(agents)
    exact = next((a for a in agents if wanted in (a.id, a.name)), None)
    return exact or next((a for a in agents if a.name.casefold() == wanted.casefold()), None)


def _known(agents: Iterable[Agent]) -> str:
    return ', '.join(f'`{agent.name}`' for agent in agents) or 'none'


# ---------------------------------------------------------------------------
# Mail
# ---------------------------------------------------------------------------


def _envelope(sender: Agent | None, to: Agent | None, text: str) -> str:
    """``text`` as the receiving model reads it (``agent_message`` has the words alone)."""
    if sender is None:
        who = 'the assistant'
    elif to is None:
        who = f'your agent `{sender.name}`'
    elif sender is to.lead:
        who = f'your lead, `{sender.name}`'
    elif sender.lead is to:
        who = f'`{sender.name}` of your team'
    else:
        who = f'your teammate `{sender.name}`'
    return f'Message from {who}:\n{text}'


def _post(
    parent_session_id: str,
    parent: SessionState,
    sender: Agent | None,
    to: Agent | None,
    text: str,
    *,
    kind: str = 'message',
    outcome: str = '',
    wake: bool = True,
    shown: str = '',
    interrupts: bool = False,
) -> None:
    """Send something, once: tell Electron, then hand it over (``to`` None: the assistant).

    ``shown``: what the user reads instead of ``text``, when that has notes for the receiving model in it.
    ``interrupts``: the receiver's turn is cut short for it (:func:`_cut_short`), so its next one takes it.
    """
    mail = SubagentReport(
        child_id=sender.id if sender is not None else ASSISTANT,
        name=sender.name if sender is not None else ASSISTANT,
        text=text if kind == 'report' else _envelope(sender, to, text),
        outcome=outcome,
        key=uuid.uuid4().hex,
        kind=kind,
        wake=wake,
    )
    sub._publish(
        {
            'type': 'agent_message',
            'parent_conversation_id': parent_session_id,
            'message_id': mail.key,
            'from': mail.child_id,
            'to': to.id if to is not None else ASSISTANT,
            'kind': kind,
            'text': shown or text,
            **({'interrupts': True} if interrupts else {}),
        }
    )
    if to is None:
        parent.subagent_pending_reports[mail.key] = mail
        sub.maybe_publish_results_ready(parent_session_id)
        return
    if not interrupts and sub.claude_cli_turn_open(to.id) and not to.waiting and not _stopping(to):
        to.sent[mail.key] = mail
        while len(to.sent) > _SENT_KEPT:
            to.sent.popitem(last=False)
        sub._publish(
            {
                'type': 'subagent_claude_cli_message',
                'conversation_id': to.id,
                'message_id': mail.key,
                'text': '\n\n'.join([*drain_user_event_notes(to.child), mail.text]),
            }
        )
        return
    # A waiting lead's call returns it; otherwise the next model call, turn or run takes it.
    to.mail[mail.key] = mail
    to.news.set()


def return_undelivered(child_id: str, message_id: str) -> bool:
    """Electron could not write a message to the Claude Code process: keep it for the next turn or run."""
    child = sub.subagent_session(child_id)
    agent: Agent | None = child.assistant_agent if child is not None else None
    mail = agent.sent.pop(message_id, None) if agent is not None else None
    if agent is None or mail is None:
        return False
    agent.mail[mail.key] = mail
    agent.news.set()
    if agent.run is None and mail.wake:
        _continue(agent)
    return True


def mail_message(session: SessionState, *, closing: str = '') -> HumanMessage | None:
    """What waits for an agent as one message for its running turn (it counts as delivered)."""
    reports = sub.drain_subagent_reports(session)
    if not reports:
        return None
    return HumanMessage(
        content=sub.format_subagent_reports(reports, closing=closing, header=''),
        additional_kwargs=sub.mail_tags(reports),
    )


async def put_back_unsaved_mail(session_id: str, session: SessionState, *, apply_mode: bool, wake: bool = True) -> None:
    """After a turn that did not complete: mail it took that its thread does not hold goes back in line."""
    taken = [report for report in session.subagent_turn_reports if report.key]
    if not taken:
        return
    saved: set[str] = set()
    for message in await _thread_messages(session_id, apply_mode=apply_mode):
        saved.update((getattr(message, 'additional_kwargs', None) or {}).get(AGENT_MAIL_KEY) or ())
    missing = [report for report in taken if report.key not in saved]
    session.subagent_turn_reports = [r for r in session.subagent_turn_reports if r not in missing]
    sub.requeue_subagent_reports(session, [r if wake else dataclasses.replace(r, wake=False) for r in missing])


async def _thread_messages(session_id: str, *, apply_mode: bool) -> list[Any]:
    from valkade_backend.session.checkpointing import get_graph_checkpointer, outer_agent_thread_id

    thread_id = outer_agent_thread_id(session_id, 'single', apply_mode=apply_mode)
    saved = await get_graph_checkpointer().aget_tuple({'configurable': {'thread_id': thread_id}})
    return ((saved.checkpoint.get('channel_values') or {}).get('messages') or []) if saved is not None else []


# ---------------------------------------------------------------------------
# Projects
# ---------------------------------------------------------------------------


async def _project_workspace(caller: _Caller) -> tuple[str, SessionState, str] | str:
    """``(host session id, its session, project name)`` for a new agent of the assistant, or a tool error.

    It is always the project the assistant is in: it knows nothing of the others. The host session holds one project's workspace and language servers for all agents in it. The assistant's
    own session cannot: the user moves it to another project while they work.
    """
    parent = caller.parent
    row = parent.front_project

    def host_id(key: str) -> str:
        return f'{caller.parent_session_id}-project-{uuid.uuid5(uuid.NAMESPACE_URL, key).hex}'

    if row is None:
        if not parent.workspace_path:
            return '', SessionState(), ''
        hid = host_id(parent.workspace_id or parent.workspace_path)
        host = state.sessions.get(hid)
        if host is None or host.workspace_path != parent.workspace_path:
            host = state.sessions[hid] = SessionState(
                workspace=dataclasses.replace(parent.workspace, semantic_index_pending=[])
            )
        host.agent_workspace_of = caller.parent_session_id
        return hid, host, Path(parent.workspace_path).name

    # Lazy: the route modules import this package.
    from valkade_backend.routes.session import set_workspace_context
    from valkade_backend.session.schemas import WorkspaceContextRequest

    name = str(row.get('name') or row['id'])
    hid = host_id(str(row['id']))
    context = {'workspace_id': str(row['id']), **(row.get('context') or {}), 'session_id': hid}
    context.pop('workspace_file_changes', None)
    if hid in state.sessions:
        # Its Python environment was set up when the first agent came.
        context.pop('bootstrap_python_env', None)
    try:
        request = WorkspaceContextRequest.model_validate(context)
        if not request.workspace_path.strip():
            raise ValueError('it has no folder')
        host = state.get_session(hid)
        host.agent_workspace_of = caller.parent_session_id
        await set_workspace_context(request)
    except Exception as exc:
        logger.warning('attaching project %s for an agent failed: %s', name, exc)
        if not any(agent.workspace_host == hid for agent in parent.assistant_agents.values()):
            state.sessions.pop(hid, None)
        return f'Tool error: project `{name}` cannot be opened ({type(exc).__name__}: {str(exc)[:200]}).'
    return hid, host, name


async def _release_workspace(parent: SessionState, hid: str) -> None:
    """Stop a project's language servers once no agent, working or kept, is in it any more."""

    def used() -> bool:
        return any(agent.workspace_host == hid for agent in parent.assistant_agents.values())

    if not hid or used() or hid not in state.sessions:
        return
    from valkade_backend.lsp.manager import shutdown_session_lsp

    try:
        await asyncio.to_thread(shutdown_session_lsp, hid)
    except Exception:
        logger.debug('stopping the language servers of an agent project failed', exc_info=True)
    if not used():
        state.sessions.pop(hid, None)


# ---------------------------------------------------------------------------
# Starting
# ---------------------------------------------------------------------------


def _bind(base: RuntimeConnection | None, role: RuntimeSubagentRole | None) -> sub.RoleBinding:
    """The role's source, with ``base`` as "the main agent's": never the front turn's lowest thinking."""
    token = state.current_connection_override.set(base)
    try:
        binding = sub.bind_subagent_role(role)
        if binding.error or binding.connection is not None:
            return binding
        active = sub._active_connection()
        if active is None:
            return sub.RoleBinding(error='Tool error: no model is set up in Settings.')
        return dataclasses.replace(binding, connection=active)
    finally:
        state.current_connection_override.reset(token)


def _as_in_settings(pinned: RuntimeConnection) -> RuntimeConnection:
    """``pinned`` with what may have changed about its source since (key, address), on its own model settings."""
    now = next((c for c in state.runtime_config.connections if c.id == pinned.id), None)
    if now is None or now.provider != pinned.provider:
        return pinned
    return dataclasses.replace(
        now,
        model=pinned.model,
        reasoning_effort=pinned.reasoning_effort,
        thinking_mode=pinned.thinking_mode,
        thinking_override=pinned.thinking_override,
    )


def _one_line(text: str) -> str:
    line = ' '.join(next((ln for ln in text.splitlines() if ln.strip()), '').split())
    return line if len(line) <= _ABOUT_MAX_CHARS else line[: _ABOUT_MAX_CHARS - 1].rstrip() + '…'


def _with_user_words(text: str, parent: SessionState) -> str:
    said = parent.front_user_text
    return f"{text}\n\nThe user's latest message, word for word:\n{said}" if said else text


async def start_agent(*, task: str, name: str, team: bool = False, role_name: str = '') -> str:
    """``start_agent`` for the calling agent: the assistant starts solo agents and leads, a lead its members."""
    from valkade_backend.tools.spawn_subagent import _clean_name

    caller = _caller()
    if isinstance(caller, str):
        return caller
    parent, lead = caller.parent, caller.agent
    if lead is not None and lead.kind != 'lead':
        return 'Tool error: only the assistant and leads start agents.'
    if not sub.subagents_enabled():
        return 'Tool error: agents are turned off in Settings.'
    own_words = (task or '').strip()
    if not own_words:
        return 'Tool error: `task` is empty; describe the whole job.'
    kind = 'member' if lead is not None else 'lead' if team else 'solo'
    role = None
    if (role_name or '').strip():
        if kind == 'lead':
            return 'Tool error: a lead takes no `role`; it picks roles for its members.'
        role = sub.find_subagent_role(role_name)
        if role is None:
            known = ', '.join(f'`{r.name.strip()}`' for r in sub.enabled_subagent_roles()) or 'none'
            return f'Tool error: no role named `{role_name.strip()}`. Roles: {known}. Leave `role` out for a general agent.'
    binding = _bind(lead.connection if lead is not None else parent.front_connection, role)
    if binding.error or binding.connection is None:
        return binding.error
    if lead is not None:
        workspace_host, source, project_name = lead.workspace_host, lead.child, lead.project_name
    else:
        found = await _project_workspace(caller)
        if isinstance(found, str):
            return found
        workspace_host, source, project_name = found

    # No awaits from here on: parallel calls must see each other's names and numbers.
    if lead is not None and (lead.run is None or _stopping(lead)):
        return 'Tool error: you are being stopped.'
    if lead is not None and len(members(lead)) >= MAX_TEAM_MEMBERS:
        return (
            f'Tool error: a team has at most {MAX_TEAM_MEMBERS} members. '
            'Continue one that has ended with `message_agent` instead.'
        )
    if len(live_agents(parent)) >= MAX_LIVE_AGENTS:
        return (
            f'Tool error: {MAX_LIVE_AGENTS} agents are working already, the most there can be. '
            'Wait for one to end, or stop one.'
        )

    label = _clean_name(name)
    if label.casefold() in (ASSISTANT, LEAD, 'user', 'sub-agent'):
        label = 'agent'
    label = sub.unique_subagent_name(parent, label)
    child_id = uuid.uuid4().hex
    child = sub.fork_subagent_session(caller.parent_session_id, parent, child_id, label, role, workspace_from=source)
    child.subagent_lsp_owner = workspace_host or child_id
    team_now = members(lead) if lead is not None else []
    on_claude_code = binding.connection.provider == 'claude-cli'
    prompt = agent_block(
        kind,
        label,
        lead=lead.name if lead is not None else '',
        team=[(mate.name, mate.about) for mate in team_now],
        max_members=MAX_TEAM_MEMBERS,
        tool_prefix=CLAUDE_TOOL_PREFIX if on_claude_code else '',
    )
    if role is not None and not on_claude_code:
        # Claude Code gets the role on its own (``role`` of the run event).
        prompt = '\n'.join([prompt, *role_lines(role)])
    agent = Agent(
        id=child_id,
        name=label,
        kind=kind,
        parent_session_id=caller.parent_session_id,
        parent=parent,
        child=child,
        task=own_words if lead is not None else _with_user_words(own_words, parent),
        about=_one_line(own_words),
        connection=binding.connection,
        prompt=prompt,
        role=role,
        # The assistant's own turn is read-only and so is a lead; the ones that do the work may edit.
        apply_mode=kind != 'lead' and not (role is not None and role.read_only),
        lead=lead,
        project_name=project_name,
        workspace_host=workspace_host,
    )
    child.assistant_agent = agent
    parent.assistant_agents[child_id] = agent
    for mate in team_now:
        queue_user_event_note(
            mate.child, f'New in your team: `{label}`: {agent.about} (`message_agent` reaches it by that name).'
        )
    run = _new_run(agent)
    sub._publish_started(run)
    _launch(agent, run)

    note = f'{binding.note}\n' if binding.note else ''
    what = {'lead': 'lead', 'member': 'member', 'solo': 'agent'}[kind]
    where = f' in project `{project_name}`' if project_name and lead is None else ''
    after = (
        'Its report and its messages reach you by themselves.'
        if lead is not None
        else 'Its report reaches you by itself. Tell the user what you started, in one short sentence.'
    )
    return f'{note}Started {what} `{label}`{where}. {after}'


# ---------------------------------------------------------------------------
# Running
# ---------------------------------------------------------------------------


def _new_run(agent: Agent) -> SubagentRun:
    return SubagentRun(
        parent_session_id=agent.parent_session_id,
        parent=agent.parent,
        child_id=agent.id,
        child=agent.child,
        name=agent.name,
        task_text=agent.task,
        background=True,
        parent_turn_id=agent.parent.current_user_message_id,
        apply_mode=agent.apply_mode,
        role=agent.role,
        connection=_as_in_settings(agent.connection),
        agent=agent,
    )


def _clear_abort(agent: Agent) -> None:
    child = agent.child
    agent.cut = False
    child.abort_event.clear()
    child.agent_pause_event = None
    child.pending_accept_command_request = None
    child.pending_delete_request = None


def _launch(agent: Agent, run: SubagentRun) -> None:
    """Start one run with nothing left over from the one before."""
    child = agent.child
    child.subagent_cancel_requested = False
    _clear_abort(agent)
    child.harness_final_text = ''
    child.subagent_touched_paths = set()
    child.auto_apply_mode = agent.parent.auto_apply_mode
    # Its own journal, new for each run: Electron files an agent's edits under the run that made them.
    child.edits = SessionEditJournalState()
    child.current_user_message_id = run.parent_turn_id or agent.id
    child.subagent_live_turns = 1
    child.subagent_turn_reports = []
    agent.run = run
    sub.register_subagent_run(run)
    task = contextvars.Context().run(asyncio.get_running_loop().create_task, _run_agent(agent, run))
    run.task = task
    agent.parent.subagent_children[agent.id] = task
    # A task cancelled before its first step never gets to its own ``finally``.
    task.add_done_callback(lambda _task: _settle(agent, run, 'aborted'))


def _continue(agent: Agent) -> None:
    """Run an agent that ended again, on the mail that waits for it."""
    sub._publish({'type': 'subagent_continued', 'conversation_id': agent.id})
    run = _new_run(agent)
    run.started_published = True
    _launch(agent, run)


async def _run_agent(agent: Agent, run: SubagentRun) -> None:
    """One run, as its own task in a blank context (see :mod:`.subagents`)."""
    finish = 'error'
    slot = agent.slot = _Slot(sub.parent_subagent_semaphore(agent.parent, run.connection))
    try:
        state.current_connection_override.set(run.connection)
        try:
            await _work(agent, run, slot)
        finally:
            slot.free()
        finish = sub._finish_label(run.outcome)
    except asyncio.CancelledError:
        finish = 'aborted'
        raise
    except Exception as exc:
        logger.exception('agent %s failed', agent.id)
        run.outcome.mark_failed_runtime(f'{type(exc).__name__}: {exc}')
    finally:
        try:
            from valkade_backend.tools.run_command import stop_running_session_commands

            run.stopped_commands = await stop_running_session_commands(agent.id)
        except (Exception, asyncio.CancelledError):
            logger.debug("stopping an agent's background commands failed", exc_info=True)
        _settle(agent, run, finish)


async def _work(agent: Agent, run: SubagentRun, slot: _Slot) -> None:
    """The turns of one run: usually one; more when mail came in as it ended, or for a lead whose team works."""
    closing = ''
    while True:
        await slot.take()
        if _stopping(agent):
            run.outcome.mark_aborted(partial_text=run.outcome.best_available_text())
            return
        text, fresh = await _next_input(agent, closing=closing)
        run.outcome = LangGraphWorkerOutcome()
        run.streaming = True
        try:
            if agent.on_claude_code:
                assert run.connection is not None
                turn = sub._run_claude_cli_subagent(
                    run,
                    run.connection,
                    task=text,
                    extra={'agent_kind': agent.kind, 'agent_prompt': agent.prompt, 'resume': not fresh},
                )
            else:
                turn = _stream_turn(agent, run, text)
            await _run_turn(agent, run, turn)
        finally:
            await _after_turn(agent, run)
        if agent.cut and not _stopping(agent):
            done = run.outcome.state == AgentLoopOutcome.COMPLETED
            await _after_cut(agent, run)
            if not done:
                closing = ''
                continue
        if run.outcome.state != AgentLoopOutcome.COMPLETED:
            return
        if agent.kind == 'lead':
            unfinished = bool(live_members(agent) or agent.mail)
            while live_members(agent) and not agent.mail and not _stopping(agent):
                slot.free()
                await wait_for_news(agent)
            if unfinished and _stopping(agent):
                continue
        if _stopping(agent) or not any(mail.wake for mail in agent.mail.values()):
            return
        closing = UNSENT_REPORT_TEXT


async def _next_input(agent: Agent, *, closing: str) -> tuple[str, bool]:
    """The next turn's text, and whether the engine starts from nothing (the text then has the whole task)."""
    child = agent.child
    if not agent.on_claude_code:
        agent.has_context = bool(await _thread_messages(agent.id, apply_mode=agent.apply_mode))
    fresh = not agent.has_context
    parts: list[str] = []
    if fresh:
        boss = f'your lead, `{agent.lead.name}`' if agent.lead is not None else 'the assistant'
        # Electron puts its own line above a Claude Code task.
        parts.append(agent.task if agent.on_claude_code else f'Task from {boss}:\n{agent.task}')
    if agent.on_claude_code:
        # On ValkAde's engine the turn takes these itself.
        parts += drain_user_event_notes(child)
    reports = sub.drain_subagent_reports(child)
    if reports:
        parts.append(sub.format_subagent_reports(reports, closing=closing, header=''))
    return '\n\n'.join(parts) or 'Go on.', fresh


async def _stream_turn(agent: Agent, run: SubagentRun, text: str) -> None:
    # Lazy: the composer imports the graph, which imports the tool registry that binds the agent tools.
    from valkade_backend.composer import stream_agent_reply

    async with aclosing(
        stream_agent_reply(
            agent.id,
            text,
            apply_mode=agent.apply_mode,
            auto_apply_mode=agent.parent.auto_apply_mode,
            user_message_id=agent.child.current_user_message_id,
            outcome_sink=run.outcome,
        )
    ) as lines:
        async for line in lines:
            sub._forward_child_line(run, line)


async def _run_turn(agent: Agent, run: SubagentRun, coro: Coroutine[Any, Any, None]) -> None:
    """One model turn as a task of its own: it can be cut short while the run goes on."""
    turn = agent.turn = asyncio.ensure_future(coro)
    try:
        await asyncio.wait({turn})
    finally:
        agent.turn = None
        if not turn.done():
            # The run itself was cancelled.
            turn.cancel()
            await asyncio.wait({turn})
    if turn.cancelled():
        run.outcome.mark_aborted(partial_text=run.outcome.best_available_text())
    else:
        turn.result()


async def _cut_short(agent: Agent) -> None:
    """Drop the step an agent is in. Its run goes on with what waits for it, and a lead's team works on."""
    from valkade_backend.llm.http_transport import abort_in_flight_llm_requests

    turn, child = agent.turn, agent.child
    if turn is None:
        return
    agent.cut = True
    child.abort_event.set()
    if child.agent_pause_event is not None:
        # It waits for the user's answer to a card, which goes with the step.
        child.agent_pause_event.set()
    if sub.claude_cli_turn_open(agent.id):
        sub._publish({'type': 'subagent_claude_cli_abort', 'conversation_id': agent.id})

    async def reap() -> None:
        _done, pending = await asyncio.wait({turn}, timeout=sub.SUBAGENT_STOP_GRACE_SEC)
        if pending:
            logger.warning('the step of agent %s did not end when interrupted; cancelling', agent.id)
            turn.cancel()

    sub._keep(asyncio.get_running_loop().create_task(reap()))
    try:
        await abort_in_flight_llm_requests(agent.id)
    except Exception:
        logger.debug("closing an interrupted agent's generation failed", exc_info=True)


async def _after_cut(agent: Agent, run: SubagentRun) -> None:
    """The dropped step has wound down: clear the way for the next turn and tell the agent."""
    from valkade_backend.tools.run_command import stop_running_session_commands

    stopped: list[str] = []
    if run.outcome.state != AgentLoopOutcome.COMPLETED:
        try:
            stopped = await stop_running_session_commands(agent.id)
        except Exception:
            logger.debug("stopping an interrupted agent's commands failed", exc_info=True)
        if _stopping(agent):
            return
        also = f' Commands that were still running were stopped: {", ".join(stopped)}.' if stopped else ''
        _note_what_remains(agent, run, 'You were interrupted in the middle of a step to read what came in.', also)
    _clear_abort(agent)
    sub._publish({'type': 'agent_interrupted', 'conversation_id': agent.id})


def _note_what_remains(agent: Agent, run: SubagentRun, why: str, also: str = '') -> None:
    unsaved = run.outcome.uncommitted_text.strip()[-1_500:]
    writing = f'\nYou were writing:\n"""\n{unsaved}\n"""' if unsaved else ''
    queue_user_event_note(
        agent.child, f'{why} Edits on disk and commands that ran remain; check the current state first.{also}{writing}'
    )


async def _after_turn(agent: Agent, run: SubagentRun) -> None:
    """Mail the turn took but its engine did not keep goes back in line."""
    child, outcome = agent.child, run.outcome
    try:
        if agent.on_claude_code:
            if (
                outcome.state == AgentLoopOutcome.COMPLETED
                or outcome.partial_text.strip()
                or outcome.final_text.strip()
                or child.subagent_touched_paths
            ):
                agent.has_context = True
            else:
                # It never answered, so it cannot have read them.
                taken = [dataclasses.replace(report, wake=False) for report in child.subagent_turn_reports]
                sub.requeue_subagent_reports(child, taken)
        elif outcome.state == AgentLoopOutcome.COMPLETED:
            from valkade_backend.session.checkpointing import prune_outer_thread

            await prune_outer_thread(agent.id, 'single', apply_mode=agent.apply_mode)
        else:
            await put_back_unsaved_mail(agent.id, child, apply_mode=agent.apply_mode, wake=False)
    except Exception:
        logger.warning('looking after an agent turn failed sid=%s', agent.id, exc_info=True)
    child.subagent_turn_reports = []


async def wait_for_news(agent: Agent, *, timeout: float | None = None) -> None:
    """Wait until mail comes in, a member ends, the agent is stopped, or ``timeout``.

    Check what you wait for before each call, with no await in between: news from before it is forgotten.
    """
    agent.news.clear()
    waits = [asyncio.ensure_future(agent.news.wait()), asyncio.ensure_future(agent.child.abort_event.wait())]
    agent.waiting += 1
    try:
        await asyncio.wait(waits, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
    finally:
        agent.waiting -= 1
        for wait in waits:
            wait.cancel()


# ---------------------------------------------------------------------------
# Ending
# ---------------------------------------------------------------------------


def _receiver(agent: Agent) -> Agent | None:
    """Who an agent reports to and asks: a lead that is still at work, else the assistant (None)."""
    lead = agent.lead
    return lead if lead is not None and lead.run is not None and not _stopping(lead) else None


def _settle(agent: Agent, run: SubagentRun, finish: str) -> None:
    """End one run, exactly once: the finish marker, its report, and the agent stays to be continued."""
    if run.finish:
        return
    if finish == 'aborted' and run.outcome.state != AgentLoopOutcome.ABORTED:
        run.outcome.mark_aborted(partial_text=run.outcome.best_available_text())
    parent, child = agent.parent, agent.child
    run.finish = agent.outcome = finish
    agent.run = None
    agent.ended_at = time.monotonic()
    child.subagent_live_turns = 0
    sub._publish({'type': 'subagent_finished', 'conversation_id': agent.id, 'outcome': finish})
    if parent.subagent_children.get(agent.id) is run.task:
        parent.subagent_children.pop(agent.id, None)
    if sub._runs.get(agent.id) is run:
        sub._runs.pop(agent.id, None)
    if agent.lead is not None:
        agent.lead.news.set()
    if state.sessions.get(agent.parent_session_id) is not parent or agent.id not in parent.assistant_agents:
        # The conversation was cleared or deleted, or this agent let go.
        return
    if not run.discard_report:
        report = sub.subagent_report(run)
        # Finished as it should: its own words are the report, and the window lists its files itself.
        own_words = run.outcome.final_text.strip() if finish == 'completed' and not child.harness_final_text else ''
        _post(
            agent.parent_session_id,
            parent,
            agent,
            _receiver(agent),
            report,
            kind='report',
            outcome=finish,
            shown=own_words,
        )
    if finish != 'completed':
        by = (run.stopped_by or 'the user').replace('its lead', 'your lead')
        why = (
            f'You were stopped by {by} before you finished.'
            if finish == 'aborted'
            else f'Your last run failed ({(run.outcome.error_detail or "unknown error").strip()[:200]}).'
        )
        _note_what_remains(agent, run, why)
    if finish == 'error' and agent.kind == 'lead':
        # Nobody is left to read what its team sent it.
        for key, mail in list(agent.mail.items()):
            if mail.child_id != ASSISTANT:
                parent.subagent_pending_reports[key] = agent.mail.pop(key)
        sub.maybe_publish_results_ready(agent.parent_session_id)
    if any(mail.wake for mail in agent.mail.values()):
        # It came in too late for this run.
        _continue(agent)
    else:
        _let_go_of_oldest(parent)


def _let_go_of_oldest(parent: SessionState) -> None:
    ended = [
        agent
        for agent in parent.assistant_agents.values()
        if agent.run is None and not live_members(agent) and _receiver(agent) is None
    ]
    ended.sort(key=lambda agent: agent.ended_at)
    for agent in ended[: max(0, len(ended) - KEEP_ENDED)]:
        sub._keep(asyncio.get_running_loop().create_task(dismiss_agent(agent)))


async def dismiss_agent(agent: Agent) -> None:
    """Let an ended agent go: its session, checkpoint thread and, with the last one there, its project."""
    parent = agent.parent
    if parent.assistant_agents.pop(agent.id, None) is None:
        return
    await sub.teardown_subagent(agent.id)
    await _release_workspace(parent, agent.workspace_host)


async def dismiss_agents(parent: SessionState) -> None:
    """The conversation goes away, or the app: let every agent go."""
    for agent in list(parent.assistant_agents.values()):
        await dismiss_agent(agent)


# ---------------------------------------------------------------------------
# The other tools
# ---------------------------------------------------------------------------


async def message_agent(*, name: str, message: str, interrupt: bool = False) -> str:
    """``message_agent`` for the calling agent. Goes in while the receiver works, or continues one that ended.

    ``interrupt`` (the assistant, and a lead to its members): drops the step the receiver is in.
    """
    caller = _caller()
    if isinstance(caller, str):
        return caller
    parent, sender = caller.parent, caller.agent
    text = (message or '').strip()
    if not text:
        return 'Tool error: `message` is empty.'
    wanted = _clean(name).casefold()

    def post(to: Agent | None, words: str, *, wake: bool = True, interrupts: bool = False) -> None:
        _post(caller.parent_session_id, parent, sender, to, words, wake=wake, interrupts=interrupts)

    answer_comes = 'The answer reaches you by itself; if you cannot go on without it, end your turn.'
    if sender is None:
        if wanted == ASSISTANT:
            return 'Tool error: that is you. To say something to the user, write it as your reply.'
    elif sender.lead is None:
        if wanted == ASSISTANT:
            post(None, text)
            return f'Sent to the assistant. {answer_comes}'
        if sender.kind == 'solo':
            return 'Tool error: you can write to `assistant` only.'
    else:
        if wanted == ASSISTANT:
            return 'Tool error: write to your `lead`; it asks the assistant when that is needed.'
        if wanted in (LEAD, sender.lead.id, sender.lead.name.casefold()):
            to_lead = _receiver(sender)
            post(to_lead, text)
            if to_lead is None:
                return f'Your lead has ended, so your message went to the assistant. {answer_comes}'
            return f'Sent to your lead. {answer_comes}'

    to = _find(caller.reachable(), name)
    if to is None:
        also = '' if sender is None else ', and `lead`' if sender.lead is not None else ', and `assistant`'
        return f'Tool error: no agent named `{_clean(name)}`. You can write to: {_known(caller.reachable())}{also}.'
    in_charge = sender is None or to.lead is sender
    if to.run is None and in_charge and len(live_agents(parent)) >= MAX_LIVE_AGENTS:
        return (
            f'Tool error: `{to.name}` has ended and cannot go on now: {MAX_LIVE_AGENTS} agents are working already. '
            'Wait for one to end, or stop one.'
        )
    if sender is None and to.run is None and _in_another_project(to):
        return (
            f'Tool error: `{to.name}` has ended and worked in project `{to.project_name}`, which you are not in now. '
            'The user has to switch back to it before that agent can go on.'
        )
    if sender is None and parent.front_user_turn:
        text = _with_user_words(text, parent)
    # A lead that waits for its team is in no step: a message ends the wait by itself.
    interrupts = interrupt and in_charge and to.turn is not None and not to.waiting and not _stopping(to)
    post(to, text, wake=in_charge, interrupts=interrupts)
    if interrupts:
        await _cut_short(to)
        team = ' Its team works on; it decides what changes for them.' if to.kind == 'lead' else ''
        return f'Sent. `{to.name}` drops the step it was in and goes on with your message.{team}'
    if to.run is not None:
        late = '' if in_charge else ' If it ends first, your message waits until it runs again.'
        return f'Sent. `{to.name}` reads it before its next step.{late}'
    if not in_charge:
        return (
            f'`{to.name}` has ended. Your message waits until it runs again, which only your lead or the assistant can '
            'make it do: do not wait for an answer, and write to `lead` if you need one.'
        )
    _continue(to)
    receiver = _receiver(to)
    reports_to = 'you' if receiver is sender else f'its lead, `{receiver.name}`,' if receiver is not None else 'the assistant'
    return f'`{to.name}` had ended and now goes on with your message. It reports to {reports_to} again when it is done.'


async def stop_agent(*, name: str) -> str:
    """``stop_agent`` for the assistant (any agent; a lead's team with it) or a lead (its members)."""
    caller = _caller()
    if isinstance(caller, str):
        return caller
    agent = _find(caller.reachable(), name)
    if agent is None:
        running = [a for a in caller.reachable() if a.run is not None]
        return f'Tool error: no agent named `{_clean(name)}`. Working now: {_known(running)}.'
    team = live_members(agent)
    if agent.run is None and not team:
        return f'`{agent.name}` had already ended ({_state(agent)}).'
    await sub.stop_subagent(agent.id, by='the assistant' if caller.agent is None else 'its lead')
    with_team = f'Its team stopped with it: {_known(team)}.' if team else ''
    if agent.run is not None:
        told = f'`{agent.name}` was told to stop; its report follows when it has ended.'
        return ' '.join(part for part in (told, with_team) if part)
    # Its partial report comes back right here instead of on its own.
    mailbox = caller.agent.child if caller.agent is not None else caller.parent
    waiting = mailbox.subagent_pending_reports
    reports = [mail for mail in waiting.values() if mail.child_id == agent.id and mail.kind == 'report']
    for report in reports:
        waiting.pop(report.queue_key, None)
    sub._taken_by_turn(mailbox, reports)
    texts = [report.text for report in reports] or [f'`{agent.name}` is stopped.']
    return '\n\n'.join(part for part in (*texts, with_team) if part)


async def list_agents() -> str:
    """``list_agents``: the assistant sees all of them, a team its own."""
    caller = _caller()
    if isinstance(caller, str):
        return caller
    agents = list(caller.parent.assistant_agents.values())
    me = caller.agent
    if me is not None:
        lead = me if me.kind == 'lead' else me.lead
        agents = [a for a in agents if a is me or (lead is not None and (a is lead or a.lead is lead))]
    if not agents:
        return 'There are no agents.'
    lines = []
    for agent in agents:
        kind = f'member of `{agent.lead.name}`' if me is None and agent.lead is not None else agent.kind
        details = [kind, _state(agent)]
        if me is None and agent.project_name:
            details.append(f'project `{agent.project_name}`')
        you = ' (you)' if agent is me else ''
        lines.append(f'- `{agent.name}`{you}: {"; ".join(details)}. {agent.about}')
    return '\n'.join(lines)


async def wait_for_agents(*, names: list[str] | None = None, timeout: float = 600) -> str:
    """``wait_for_agents`` for a lead: until something comes in, one of the named members ends, or time is up."""
    caller = _caller()
    if isinstance(caller, str):
        return caller
    lead = caller.agent
    if lead is None or lead.kind != 'lead' or lead.slot is None:
        return 'Tool error: only a lead waits for agents.'
    team = members(lead)
    targets: list[Agent] = []
    unknown: list[str] = []
    for name in names or []:
        found = _find(team, str(name))
        if found is None:
            unknown.append(f'`{_clean(str(name))}`')
        elif found not in targets:
            targets.append(found)
    if unknown and not targets:
        return f'Tool error: no member named {", ".join(unknown)}. Your team: {_known(team)}.'

    limit = max(1.0, min(float(timeout or 0), _CLAUDE_WAIT_SEC if lead.on_claude_code else 3_600.0))
    deadline = time.monotonic() + limit
    running = [agent for agent in targets or team if agent.run is not None]
    if running and not lead.mail:
        # A bridge call cannot wait for a slot as well: Claude Code would give up on it.
        async with lead.slot.handed_back(must_retake=not lead.on_claude_code):
            while not lead.mail and not _stopping(lead) and all(agent.run is not None for agent in running):
                left = deadline - time.monotonic()
                if left <= 0:
                    break
                await wait_for_news(lead, timeout=left)
    if _stopping(lead):
        return 'You are being stopped.'
    if lead.cut:
        # What came in is for the next turn: nobody reads this result.
        return 'You are being interrupted.'
    reports = sub.drain_subagent_reports(lead.child)
    if reports:
        lines = [sub.format_subagent_reports(reports, header='')]
    else:
        lines = ['Nothing new came in; what members sent before has reached you.']
    still = [agent for agent in team if agent.run is not None]
    if still:
        lines.append(
            f'Still working: {_known(still)}. With nothing else to do, end your turn: you go on when they send something.'
        )
    else:
        lines.append('No member is working.')
    if unknown:
        lines.append(f'No member named {", ".join(unknown)}.')
    return '\n\n'.join(lines)


__all__ = [
    'ASSISTANT',
    'Agent',
    'KEEP_ENDED',
    'LEAD',
    'MAX_LIVE_AGENTS',
    'MAX_TEAM_MEMBERS',
    'UNSENT_REPORT_TEXT',
    'begin_front_turn',
    'dismiss_agent',
    'dismiss_agents',
    'front_agents_line',
    'front_prompt',
    'list_agents',
    'live_agents',
    'live_members',
    'mail_message',
    'message_agent',
    'put_back_unsaved_mail',
    'return_undelivered',
    'start_agent',
    'stop_agent',
    'wait_for_agents',
    'wait_for_news',
]
