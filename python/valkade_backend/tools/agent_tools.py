"""``start_agent``, ``message_agent``, ``stop_agent``, ``list_agents``, ``wait_for_agents``.

The durable assistant and its agents use these on each other. Who gets which is :func:`agent_tools`, for the
native tool registry and the Claude Code bridge alike; what they do is in
:mod:`valkade_backend.lang_agent.assistant_agents`, which tells the caller by its session.
"""

from __future__ import annotations

from typing import Annotated, Any

from langchain_core.tools import tool
from pydantic import Field

from valkade_backend.domain import SessionState
from valkade_backend.lang_agent import assistant_agents
from valkade_backend.lang_agent.subagents import enabled_subagent_roles, subagent_roles_description, subagents_enabled
from valkade_backend.tools.tool_conventions import describe, none_to_default

START_AGENT_NAME = 'start_agent'
MESSAGE_AGENT_NAME = 'message_agent'
STOP_AGENT_NAME = 'stop_agent'
LIST_AGENTS_NAME = 'list_agents'
WAIT_FOR_AGENTS_NAME = 'wait_for_agents'

_TASK_HELP = 'the whole job, standing alone: goal, paths, facts, limits, what to report'
_NAME_HELP = 'short unique label, e.g. "login-fix"'
_ROLE_HELP = 'a role from this description; empty for a general agent'

_START_DESCRIPTION = describe(
    'Hand a job to an agent that works on its own while you go on talking to the user',
    when='files change, commands run, a job takes several steps, or you are unsure',
    not_='follow-up work for an agent you already have (`message_agent`)',
    shape='returns at once; the report reaches you by itself',
)
_START_MEMBER_DESCRIPTION = describe(
    'Start a member of your team on its part of the work',
    not_='more work for a member you already have (`message_agent`)',
    shape='it sees only `task`; give members separate files. Returns at once; the report reaches you by itself',
)


@tool(START_AGENT_NAME, description=_START_DESCRIPTION)
async def start_agent_tool(
    task: Annotated[str, _TASK_HELP],
    name: Annotated[str, _NAME_HELP],
    team: Annotated[bool, 'it leads a team; only when the work splits into parts that touch different files'] = False,
    role: Annotated[str, f'{_ROLE_HELP}. Not with `team`'] = '',
) -> str:
    return await assistant_agents.start_agent(task=task, name=name, team=team, role_name=role)


@tool(START_AGENT_NAME, description=_START_MEMBER_DESCRIPTION)
async def start_member_tool(
    task: Annotated[str, _TASK_HELP],
    name: Annotated[str, _NAME_HELP],
    role: Annotated[str, _ROLE_HELP] = '',
) -> str:
    return await assistant_agents.start_agent(task=task, name=name, role_name=role)


#: Who each kind can write to (part of its ``message_agent`` description).
_MESSAGE_SHAPE = {
    'front': '`name`: any of your agents. One that has ended goes on with your message, with all it knows',
    'lead': '`name`: a member, or `assistant`. A member that has ended goes on with your message, with all it knows',
    'member': '`name`: a teammate, or `lead`',
    'solo': '`name`: `assistant`',
}


@tool(MESSAGE_AGENT_NAME)
async def message_agent_tool(
    name: Annotated[str, 'who it is for'],
    message: Annotated[str, 'what to say; it stands alone'],
) -> str:
    """Send a message; it is read before the receiver's next step."""
    return await assistant_agents.message_agent(name=name, message=message)


@tool(MESSAGE_AGENT_NAME, description=message_agent_tool.description)
async def message_or_interrupt_agent_tool(
    name: Annotated[str, 'who it is for'],
    message: Annotated[str, 'what to say; it stands alone'],
    interrupt: Annotated[
        bool,
        'drop the step the agent is in and read this now; for a change of course or something it must not go on '
        'with, not for additions',
    ] = False,
) -> str:
    return await assistant_agents.message_agent(name=name, message=message, interrupt=interrupt)


@tool(
    STOP_AGENT_NAME,
    description=describe('Stop an agent and get what it has so far', shape='a lead stops with its whole team'),
)
async def stop_agent_tool(name: Annotated[str, 'agent name']) -> str:
    return await assistant_agents.stop_agent(name=name)


@tool(LIST_AGENTS_NAME, description='List the agents: who does what, and who still works.')
async def list_agents_tool() -> str:
    return await assistant_agents.list_agents()


@tool(
    WAIT_FOR_AGENTS_NAME,
    description=describe(
        'Wait until a member of your team ends or writes to you, and get what came in',
        not_='polling: ending your turn waits just as well',
    ),
)
async def wait_for_agents_tool(
    names: Annotated[
        list[str],
        none_to_default(list),
        'members to wait for; empty = any',
    ] = Field(default_factory=list),
    timeout: Annotated[int, 'max seconds to wait'] = 600,
) -> str:
    return await assistant_agents.wait_for_agents(names=names, timeout=timeout)


def agent_kind_of(session: SessionState | None) -> str:
    """``front`` for the assistant in front mode, an agent's own kind, else ''."""
    agent = getattr(session, 'assistant_agent', None)
    if agent is not None:
        return agent.kind
    return 'front' if getattr(session, 'front_agent', False) and subagents_enabled() else ''


def agent_tools(kind: str) -> list[Any]:
    """The tools the assistant (``front``) or one of its agents has for the others."""
    if kind not in _MESSAGE_SHAPE:
        return []
    # Only who is in charge of an agent may interrupt it.
    message = message_or_interrupt_agent_tool if kind in ('front', 'lead') else message_agent_tool
    message = message.model_copy(update={'description': describe(message.description, shape=_MESSAGE_SHAPE[kind])})
    if kind == 'solo':
        return [message]
    if kind == 'member':
        return [message, list_agents_tool]
    start = start_agent_tool if kind == 'front' else start_member_tool
    roles = enabled_subagent_roles()
    listed = f'Roles:\n{subagent_roles_description(roles)}' if roles else 'Roles: none are set up.'
    start = start.model_copy(update={'description': f'{start.description}\n{listed}'})
    tools = [start, message, stop_agent_tool, list_agents_tool]
    return [*tools, wait_for_agents_tool] if kind == 'lead' else tools


__all__ = [
    'LIST_AGENTS_NAME',
    'MESSAGE_AGENT_NAME',
    'START_AGENT_NAME',
    'STOP_AGENT_NAME',
    'WAIT_FOR_AGENTS_NAME',
    'agent_kind_of',
    'agent_tools',
]
