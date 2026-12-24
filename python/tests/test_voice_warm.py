"""Preloading the speech engines must stay a harmless head start."""

from __future__ import annotations

import threading

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from valkade_backend.routes import audio


@pytest.fixture
def client():
    app = FastAPI()
    app.include_router(audio.router)
    with TestClient(app) as test_client:
        yield test_client


def test_loads_both_engines_in_the_background(client, monkeypatch) -> None:
    loaded: list[str] = []
    done = threading.Event()
    monkeypatch.setattr(audio, 'preload_whisper', lambda: loaded.append('whisper'))
    monkeypatch.setattr(audio, 'preload_kokoro', lambda voice: (loaded.append(voice), done.set()))
    assert client.post('/voice/warm', json={'transcribe': True, 'voice': 'af_heart'}).json() == {'ok': True}
    assert done.wait(5)
    assert loaded == ['whisper', 'af_heart']


def test_a_missing_engine_does_not_stop_the_other(client, monkeypatch) -> None:
    done = threading.Event()

    def missing() -> None:
        raise RuntimeError('Whisper STT is not installed.')

    monkeypatch.setattr(audio, 'preload_whisper', missing)
    monkeypatch.setattr(audio, 'preload_kokoro', lambda _voice: done.set())
    assert client.post('/voice/warm', json={'transcribe': True, 'voice': 'af_heart'}).status_code == 200
    assert done.wait(5)


def test_does_not_load_twice_at_once(client, monkeypatch) -> None:
    started, release = threading.Event(), threading.Event()
    calls: list[int] = []

    def slow() -> None:
        calls.append(1)
        started.set()
        release.wait(5)

    monkeypatch.setattr(audio, 'preload_whisper', slow)
    client.post('/voice/warm', json={'transcribe': True})
    assert started.wait(5)
    client.post('/voice/warm', json={'transcribe': True})
    release.set()
    assert calls == [1]
