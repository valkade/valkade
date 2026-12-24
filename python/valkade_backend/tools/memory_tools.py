"""``search_memory``, ``save_memory`` and ``forget_memory``: the durable assistant's hold on its memory.

Bound in that one conversation only (:meth:`MemoryService.available_in`). They need no approval card: every
save shows in the assistant's timeline, and the user can edit or delete it there.
"""

from __future__ import annotations

import logging
from typing import Annotated, Literal

from langchain_core.tools import tool

from valkade_backend.memory.service import Refused, memory_service
from valkade_backend.memory.store import Memory, UnknownMemory
from valkade_backend.tools.tool_conventions import describe

logger = logging.getLogger('valkade.tools.memory')

SEARCH_MEMORY_NAME = 'search_memory'
SAVE_MEMORY_NAME = 'save_memory'
FORGET_MEMORY_NAME = 'forget_memory'

_UNAVAILABLE = 'Tool error: memory is not available right now. Go on without it.'


def _line(memory: Memory) -> str:
    about = f'project {memory.project_name}' if memory.project_id else 'the user'
    return f'- [{memory.short_id}] {memory.text} (about {about}, {memory.updated_at[:10]})'


@tool(
    SEARCH_MEMORY_NAME,
    description=describe(
        'Search what you remember about the user and this project from earlier conversations',
        when='an earlier preference, decision or unfinished piece of work may matter and is not in this conversation',
    ),
)
async def search_memory_tool(query: Annotated[str, 'what to look for, in plain words']) -> str:
    if not memory_service.enabled:
        return 'Memory is turned off.'
    try:
        found = await memory_service.search(query)
    except Exception as exc:
        logger.warning('search_memory failed: %s', exc)
        return _UNAVAILABLE
    return '\n'.join(_line(m) for m in found) or 'Nothing about that in memory.'


@tool(
    SAVE_MEMORY_NAME,
    description=describe(
        'Remember one thing for later conversations',
        when=(
            'the user states a lasting preference, makes a decision (keep the reason), leaves work unfinished, or '
            'asks you to remember something'
        ),
        not_=(
            'it can be looked up (code, files, test results, project state), is small talk, or is a password, key '
            'or token'
        ),
        shape=(
            '`text`: one short sentence that makes sense on its own; `user_words`: the part of the user\'s message '
            'it comes from, copied exactly; `about`: user | project; `replaces`: id of a memory it makes outdated'
        ),
    ),
)
async def save_memory_tool(
    text: Annotated[str, 'the memory, one short sentence'],
    user_words: Annotated[str, "the user's own words it comes from, copied exactly"],
    about: Annotated[Literal['user', 'project'], 'the user in general, or only the current project'] = 'user',
    replaces: Annotated[str, 'id of the memory this one takes the place of; empty for a new one'] = '',
) -> str:
    if not memory_service.enabled:
        return 'Memory is turned off.'
    try:
        memory, changed, near = await memory_service.save(
            text, user_words, about_project=about == 'project', replaces=replaces
        )
    except (Refused, UnknownMemory) as exc:
        return f'Tool error: {exc}'
    except Exception as exc:
        logger.warning('save_memory failed: %s', exc)
        return _UNAVAILABLE
    if not changed:
        return f'Already remembered as [{memory.short_id}].'
    out = f'Remembered as [{memory.short_id}].'
    if near:
        out += ' Closest others; forget any that this makes wrong:\n' + '\n'.join(_line(m) for m in near)
    return out


@tool(
    FORGET_MEMORY_NAME,
    description=describe(
        'Delete one thing you remember',
        when='the user asks you to forget it, or says it is no longer true and nothing replaces it',
        shape='`memory_id`: the id in brackets; `user_words`: what the user said, copied exactly',
    ),
)
async def forget_memory_tool(
    memory_id: Annotated[str, 'id of the memory'],
    user_words: Annotated[str, "the user's own words that ask for it, copied exactly"],
) -> str:
    if not memory_service.enabled:
        return 'Memory is turned off.'
    try:
        await memory_service.forget(memory_id, user_words)
    except (Refused, UnknownMemory) as exc:
        return f'Tool error: {exc}'
    except Exception as exc:
        logger.warning('forget_memory failed: %s', exc)
        return _UNAVAILABLE
    return 'Forgotten.'


MEMORY_TOOLS = [search_memory_tool, save_memory_tool, forget_memory_tool]
