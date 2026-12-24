"""Fakes and fixtures shared by the assistant memory tests."""

from __future__ import annotations

import hashlib
from collections.abc import AsyncIterator
from pathlib import Path

import pytest
import pytest_asyncio
from langchain_core.embeddings import Embeddings

from valkade_backend.memory.service import MemoryService
from valkade_backend.memory.store import EmbeddingsUnavailable, MemoryStore


class WordEmbeddings(Embeddings):
    """Texts are as close as the words they share."""

    def __init__(self, size: int = 64) -> None:
        self.size = size
        self.broken = False
        self.calls = 0

    def embed_query(self, text: str) -> list[float]:
        self.calls += 1
        if self.broken:
            raise EmbeddingsUnavailable('no model')
        vector = [0.001] * self.size
        for word in text.lower().split():
            vector[int(hashlib.md5(word.encode()).hexdigest(), 16) % self.size] += 1
        return vector

    def embed_documents(self, texts: list[str]) -> list[list[float]]:
        return [self.embed_query(t) for t in texts]


def files_with(folder: Path, text: str) -> list[str]:
    # The lock file cannot be read while the store is open; it only says "tmp lock file".
    files = [p for p in folder.rglob('*') if p.is_file() and p.name != '.lock']
    return [p.name for p in files if text.encode() in p.read_bytes()]


@pytest.fixture
def word_embeddings() -> WordEmbeddings:
    return WordEmbeddings()


@pytest_asyncio.fixture
async def memory_service(
    tmp_path: Path, word_embeddings: WordEmbeddings, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[MemoryService]:
    """A service of its own in place of the app's, everywhere it is used."""
    import valkade_backend.routes.claude_bridge
    import valkade_backend.routes.memory
    import valkade_backend.tools.memory_tools  # noqa: F401

    folder = tmp_path / 'm'
    service = MemoryService(lambda: folder, lambda root: MemoryStore(root, word_embeddings, lambda: 'fake/one'))
    for module in ('memory.service', 'tools.memory_tools', 'routes.claude_bridge', 'routes.memory'):
        monkeypatch.setattr(f'valkade_backend.{module}.memory_service', service)
    yield service
    await service.close()
