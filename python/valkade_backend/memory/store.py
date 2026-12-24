"""The assistant's memories on disk, kept with a local Mem0 (Qdrant files, embeddings on this CPU).

Not safe to call from several threads: :mod:`.service` runs every call on one.
"""

from __future__ import annotations

import gc
import logging
import re
import shutil
import sqlite3
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from langchain_core.embeddings import Embeddings

from valkade_backend.config import CLARA_EMBEDDINGS_CPU_ENABLED
from valkade_backend.memory.mem0_local import open_mem0

logger = logging.getLogger('valkade.memory')

#: Longest text of one memory.
MEMORY_MAX_CHARS = 600
#: Short ids shown to the model are this long.
SHORT_ID_CHARS = 8

#: Mem0 files every memory under someone; there is one user.
_USER = 'user'
_ALL = 100_000
LOCK_WAIT_SEC = 5.0
_COLLECTION_PREFIX = 'memories_'


class EmbeddingsUnavailable(RuntimeError):
    """No embedding model: nothing can be saved or searched, though what is stored can be read and deleted."""


class UnknownMemory(LookupError):
    """There is no memory with that id."""


@dataclass(frozen=True)
class Memory:
    id: str
    text: str
    #: Workspace id; empty for a memory about the user in general.
    project_id: str
    project_name: str
    #: Timeline turn it came from.
    turn_id: str
    #: ISO times.
    created_at: str
    updated_at: str

    @property
    def short_id(self) -> str:
        return self.id[:SHORT_ID_CHARS]

    def visible_in(self, project_id: str) -> bool:
        return not self.project_id or self.project_id == project_id


class LocalEmbeddings(Embeddings):
    """The workspace index's own FastEmbed model, from the same cache."""

    #: A failed load may have waited on the network, so it is not tried again on every call.
    RETRY_SEC = 60.0

    def __init__(self) -> None:
        self._failed: tuple[float, str] | None = None

    def embed_query(self, text: str) -> list[float]:
        from valkade_backend.workspace_index.fastembed_backend import build_fastembed_embedding

        if not CLARA_EMBEDDINGS_CPU_ENABLED:
            raise EmbeddingsUnavailable('CPU embeddings are turned off.')
        if self._failed is not None and time.monotonic() - self._failed[0] < self.RETRY_SEC:
            raise EmbeddingsUnavailable(self._failed[1])
        model, error = build_fastembed_embedding()
        if model is None:
            self._failed = (time.monotonic(), error)
            raise EmbeddingsUnavailable(error)
        self._failed = None
        return model.get_query_embedding(text)

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [self.embed_query(text) for text in texts]


def _local_model_id() -> str:
    from valkade_backend.workspace_index.fastembed_backend import fastembed_model_id

    return fastembed_model_id()


def one_line(text: str) -> str:
    return ' '.join((text or '').split())


class MemoryStore:
    def __init__(
        self,
        root: Path,
        embeddings: Embeddings | None = None,
        model_id: Callable[[], str] = _local_model_id,
    ) -> None:
        self._root = root
        self._files = root / 'qdrant'
        self._embeddings = embeddings or LocalEmbeddings()
        self._model_id = model_id
        self._mem0: Any = None
        self._model = ''

    # --- Opening ---

    def _collection_for(self, model_id: str) -> str:
        return _COLLECTION_PREFIX + re.sub(r'[^A-Za-z0-9]+', '-', model_id).strip('-').lower()

    def _stored_collections(self) -> list[str]:
        if not self._files.exists():
            return []
        client = self._wait_for_files()
        try:
            names = [c.name for c in client.get_collections().collections]
        finally:
            client.close()
        # On Windows a deleted collection leaves its file behind, and one of the same name would read it again.
        for folder in (self._files / 'collection').glob('*'):
            if folder.name not in names:
                shutil.rmtree(folder, ignore_errors=True)
        return [name for name in names if name.startswith(_COLLECTION_PREFIX)]

    def _wait_for_files(self) -> Any:
        """Qdrant lets one process at a time in. After a restart the old backend may take a moment to end;
        its lock goes with it, also when it was killed."""
        from qdrant_client import QdrantClient

        deadline = time.monotonic() + LOCK_WAIT_SEC
        while True:
            try:
                return QdrantClient(path=str(self._files))
            except RuntimeError:
                if time.monotonic() >= deadline:
                    raise
                time.sleep(0.2)

    def _open(self) -> Any:
        """The Mem0 of the embedding model in use; memories of an earlier model are embedded again first."""
        model = self._model_id()
        if self._mem0 is not None and self._model == model:
            return self._mem0
        self.close()
        name = self._collection_for(model)
        stored = self._stored_collections()
        self._root.mkdir(parents=True, exist_ok=True)
        dims = 0
        if stored != [name]:
            try:
                dims = len(self._embeddings.embed_query('size'))
            except EmbeddingsUnavailable:
                if not stored:
                    raise
                # Still there to read and delete. Not marked as open for this model, so the next call tries again.
                self._mem0 = open_mem0(self._root, self._files, stored[0], 0, self._embeddings)
                return self._mem0
        # A collection that exists has its vector size already.
        mem0 = open_mem0(self._root, self._files, name, dims, self._embeddings)
        outdated = [old for old in stored if old != name]
        if outdated:
            for old in outdated:
                self._move(mem0, old)
            mem0.vector_store.client.close()
            gc.collect()
            self._stored_collections()
            mem0 = open_mem0(self._root, self._files, name, dims, self._embeddings)
        self._mem0 = mem0
        self._model = model
        return mem0

    def _move(self, mem0: Any, old: str) -> None:
        """Ids stay the same, so a move that was cut short simply runs again."""
        client = mem0.vector_store.client
        points, _ = client.scroll(old, limit=_ALL, with_payload=True)
        for point in points:
            payload = dict(point.payload or {})
            vector = self._embeddings.embed_query(str(payload.get('data') or ''))
            mem0.vector_store.insert(vectors=[vector], payloads=[payload], ids=[point.id])
        client.delete_collection(old)
        logger.info('Embedded %s memories again for a new embedding model', len(points))

    def close(self) -> None:
        mem0, self._mem0 = self._mem0, None
        self._model = ''
        if mem0 is not None:
            mem0.vector_store.client.close()
            mem0.close()

    # --- Reading ---

    def all(self) -> list[Memory]:
        """Every memory, oldest first."""
        try:
            mem0 = self._open()
        except EmbeddingsUnavailable:
            return []
        rows = mem0.get_all(filters={'user_id': _USER}, top_k=_ALL)['results']
        return sorted((self._memory(r['id'], r['memory'], r, r.get('metadata') or {}) for r in rows), key=_age)

    @staticmethod
    def _memory(memory_id: str, text: str, times: dict[str, Any], meta: dict[str, Any]) -> Memory:
        created = str(times.get('created_at') or '')
        return Memory(
            id=str(memory_id),
            text=text,
            project_id=str(meta.get('project_id') or ''),
            project_name=str(meta.get('project_name') or ''),
            turn_id=str(meta.get('turn_id') or ''),
            created_at=created,
            updated_at=str(times.get('updated_at') or created),
        )

    def visible(self, project_id: str) -> list[Memory]:
        """The general ones and ``project_id``'s, oldest first."""
        return [m for m in self.all() if m.visible_in(project_id)]

    def search(self, query: str, project_id: str, limit: int) -> list[Memory]:
        """Best matches first, among the general ones and ``project_id``'s."""
        query = one_line(query)
        if not query:
            return []
        rows = self._open().search(
            query,
            filters={'user_id': _USER, 'project_id': {'in': ['', project_id]}},
            top_k=limit,
        )['results']
        return [self._memory(r['id'], r['memory'], r, r.get('metadata') or {}) for r in rows]

    def get(self, memory_id: str) -> Memory:
        """By its id, or by the short one the model is shown."""
        wanted = (memory_id or '').strip().strip('[]')
        found = [m for m in self.all() if m.id.startswith(wanted)] if len(wanted) >= SHORT_ID_CHARS else []
        if len(found) != 1:
            raise UnknownMemory(f'No memory with id "{wanted}".')
        return found[0]

    # --- Writing ---

    def add(self, text: str, *, project_id: str = '', project_name: str = '', turn_id: str = '') -> tuple[Memory, bool]:
        """The memory, and whether it is new: the same words are never kept twice."""
        text = one_line(text)
        for m in self.all():
            if m.project_id == project_id and m.text.casefold() == text.casefold():
                return m, False
        result = self._open().add(
            text,
            user_id=_USER,
            infer=False,
            metadata={
                'project_id': project_id,
                'project_name': project_name if project_id else '',
                'turn_id': turn_id,
            },
        )['results']
        return self.get(result[0]['id']), True

    def replace(self, memory_id: str, text: str, *, turn_id: str = '') -> Memory:
        """New words for a memory. The old ones are gone from the disk afterwards."""
        memory = self.get(memory_id)
        self._open().update(memory.id, text=one_line(text), metadata={'turn_id': turn_id or memory.turn_id})
        self._scrub()
        return self.get(memory.id)

    def delete(self, memory_id: str) -> Memory:
        memory = self.get(memory_id)
        self._open().delete(memory.id)
        self._scrub()
        return memory

    def _scrub(self) -> None:
        """SQLite leaves deleted rows readable in the file until it is rewritten."""
        for file in self._files.rglob('*.sqlite'):
            db = sqlite3.connect(file)
            try:
                db.execute('VACUUM')
            finally:
                db.close()


def _age(memory: Memory) -> tuple[str, str]:
    return memory.created_at, memory.id
