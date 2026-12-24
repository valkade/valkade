"""Mem0 with everything that reaches the network, or the user's home folder, turned off.

Mem0 decides on telemetry and creates its data folder while it is imported, so this is the only module
that may import it. What is turned off:

- telemetry (PostHog) and the notices fetched from GitHub, both behind ``MEM0_TELEMETRY``;
- ``~/.mem0``, moved to our data folder with ``MEM0_DIR``;
- the spaCy model download (``spacy_models``), which starts by itself once spaCy is installed, as Kokoro does;
- the BM25 model download of its Qdrant store;
- its own model calls: we never use ``infer=True`` (it only adds, so an outdated fact would stay).

Its history database stays in memory: it keeps the text of every deleted memory.
"""

from __future__ import annotations

import logging
import os
import threading
from pathlib import Path
from typing import Any

from langchain_core.embeddings import Embeddings
from langchain_core.language_models.fake_chat_models import FakeListChatModel

_import_lock = threading.Lock()
_memory_class: Any = None


def _import_mem0(data_dir: Path) -> Any:
    """The ``mem0.Memory`` class, imported with telemetry off and its folder in ``data_dir``."""
    global _memory_class
    with _import_lock:
        if _memory_class is not None:
            return _memory_class
        wanted = {'MEM0_TELEMETRY': 'False', 'MEM0_DIR': str(data_dir)}
        before = {name: os.environ.get(name) for name in wanted}
        os.environ.update(wanted)
        try:
            from mem0 import Memory
            from mem0.memory import telemetry
            from mem0.utils import spacy_models
        finally:
            # Commands the agent runs inherit this process's environment, and a project may use Mem0 itself.
            for name, value in before.items():
                if value is None:
                    os.environ.pop(name, None)
                else:
                    os.environ[name] = value
        if telemetry.MEM0_TELEMETRY:
            raise RuntimeError('Mem0 was imported elsewhere first, with telemetry on.')
        for loader in ('get_nlp_full', 'get_nlp_lemma'):
            if not hasattr(spacy_models, loader):
                raise RuntimeError(f'Mem0 changed: spacy_models.{loader} is gone.')
            # None is what they return without spaCy; every caller handles it.
            setattr(spacy_models, loader, lambda: None)
        # It logs the text of memories it changes, and those lines would outlive a deleted memory.
        logging.getLogger('mem0').setLevel(logging.WARNING)
        _memory_class = Memory
        return Memory


def open_mem0(data_dir: Path, store_dir: Path, collection: str, dims: int, embeddings: Embeddings) -> Any:
    """A local ``mem0.Memory`` on the Qdrant files in ``store_dir``."""
    memory_class = _import_mem0(data_dir)
    memory = memory_class.from_config(
        {
            'vector_store': {
                'provider': 'qdrant',
                'config': {
                    'path': str(store_dir),
                    'collection_name': collection,
                    'embedding_model_dims': dims,
                    'on_disk': True,
                },
            },
            'embedder': {'provider': 'langchain', 'config': {'model': embeddings, 'embedding_dims': dims}},
            # Mem0 wants a model at construction; without ``infer=True`` it is never called.
            'llm': {'provider': 'langchain', 'config': {'model': FakeListChatModel(responses=['{}'])}},
            'history_db_path': ':memory:',
        }
    )
    if not hasattr(memory.vector_store, '_bm25_encoder'):
        raise RuntimeError('Mem0 changed: the Qdrant store has no _bm25_encoder.')
    # False is its own mark for "not available": search is then by meaning alone.
    memory.vector_store._bm25_encoder = False
    return memory
