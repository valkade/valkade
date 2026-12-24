"""The durable assistant's memory: short facts it keeps between conversations, stored on this machine.

- :mod:`.mem0_local`: the only place that imports Mem0, set up so nothing leaves the machine.
- :mod:`.store`: the memories on disk (add, replace, delete, search).
- :mod:`.extraction`: what a model is asked after a conversation, and what of its answer is accepted.
- :mod:`.service`: the async side used by the routes and the tools; one thread does all the work.
"""

#: The one conversation with a memory (``ASSISTANT_CONVERSATION_ID`` in ``src/shared/types/assistant.ts``).
ASSISTANT_SESSION_ID = 'valkade-assistant'
