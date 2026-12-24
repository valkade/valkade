"""The assistant's memory stays on this machine: Mem0 in a process of its own, with the network watched.

The last test runs the whole backend with the real embedding model and restarts it. It downloads that model
on first use, so it only runs with ``VALKADE_TEST_EMBEDDINGS_CACHE`` set to a folder (a short path: the
download breaks on long ones on Windows).
"""

from __future__ import annotations

import json
import os
import re
import socket
import subprocess
import sys
import threading
import time
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import httpx
import pytest

PYTHON_ROOT = Path(__file__).resolve().parents[1]

#: Uses a memory for everything, then says what it saw. spaCy is "installed" without its model, as after Kokoro.
_WATCHED = r'''
import json, os, socket, sys, types
from pathlib import Path

seen = {'connections': [], 'posthog': 0, 'spacy_downloads': 0, 'bm25': 0}

def refuse(self, address, *rest):
    seen['connections'].append(str(address))
    raise OSError('no network in this test')

socket.socket.connect = refuse
socket.socket.connect_ex = refuse
socket.getaddrinfo = lambda *a, **k: refuse(None, a[:2])

import posthog
real_init = posthog.Posthog.__init__
def counted(self, *args, **kwargs):
    seen['posthog'] += 1
    real_init(self, *args, **kwargs)
posthog.Posthog.__init__ = counted

spacy = types.ModuleType('spacy')
spacy.util = types.SimpleNamespace(is_package=lambda name: False)
spacy.load = lambda *a, **k: (_ for _ in ()).throw(OSError('no model'))
cli = types.ModuleType('spacy.cli')
def download(name):
    seen['spacy_downloads'] += 1
cli.download = download
spacy.cli = cli
sys.modules['spacy'], sys.modules['spacy.cli'] = spacy, cli

import fastembed
def no_bm25(self, *args, **kwargs):
    seen['bm25'] += 1
    raise RuntimeError('no download')
fastembed.SparseTextEmbedding.__init__ = no_bm25

sys.path.insert(0, sys.argv[2])
from memory_fakes import WordEmbeddings
from valkade_backend.memory.store import MemoryStore

store = MemoryStore(Path(sys.argv[1]), WordEmbeddings(), lambda: 'fake/one')
first, _ = store.add('Prefers weekday names over dates', turn_id='t1')
second, _ = store.add('Yesterday the user chose SQLite on 2026-12-01', project_id='a', project_name='A')
store.search('what did the user choose last week', 'a', 5)
store.replace(first.id, 'Prefers dates')
for _ in range(6):
    store.delete(store.add('Something to forget')[0].id)
store.close()
seen['env'] = [name for name in os.environ if name.startswith('MEM0')]
seen['history'] = [str(p) for p in Path(sys.argv[1]).rglob('history*')]
print(json.dumps(seen))
'''


def _env(home: Path, **extra: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if not k.startswith(('MEM0', 'VALKADE_', 'CLARA_', 'NEMO_'))}
    return {**env, 'HOME': str(home), 'USERPROFILE': str(home), 'PYTHONPATH': str(PYTHON_ROOT), **extra}


def test_nothing_leaves_the_machine_or_lands_in_the_home_folder(tmp_path: Path) -> None:
    home = tmp_path / 'home'
    home.mkdir()
    # Even for someone who turned Mem0's telemetry on for their own programs.
    run = subprocess.run(
        [sys.executable, '-c', _WATCHED, str(tmp_path / 'm'), str(Path(__file__).parent)],
        capture_output=True,
        text=True,
        timeout=120,
        env=_env(home, MEM0_TELEMETRY='True'),
    )
    assert run.returncode == 0, run.stderr
    seen = json.loads(run.stdout.strip().splitlines()[-1])
    assert seen == {
        'connections': [],
        'posthog': 0,
        'spacy_downloads': 0,
        'bm25': 0,
        # Set only while Mem0 is imported: what the user had is back, and nothing of ours stays.
        'env': ['MEM0_TELEMETRY'],
        'history': [],
    }
    assert list(home.rglob('*')) == []


# --- The whole backend, with real embeddings and a stand-in model ---

EMBEDDINGS_CACHE = os.environ.get('VALKADE_TEST_EMBEDDINGS_CACHE', '')


class _FakeModel(ThreadingHTTPServer):
    """An OpenAI-compatible server that answers the memory question by rule."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(('127.0.0.1', 0), _FakeModelHandler)
        self.prompts: list[str] = []
        self.hold = threading.Event()
        self.hold.set()
        threading.Thread(target=self.serve_forever, daemon=True).start()


class _FakeModelHandler(BaseHTTPRequestHandler):
    server: _FakeModel

    def log_message(self, *args: Any) -> None:
        pass

    def do_GET(self) -> None:
        self._send(b'{"data": []}', 'application/json')

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        prompt = str(body['messages'][-1]['content'])
        self.server.prompts.append(prompt)
        self.server.hold.wait(30)
        answer = json.dumps({'changes': _changes_for(prompt)})
        chunk = {'id': 'x', 'object': 'chat.completion.chunk', 'created': 0, 'model': 'fake'}
        lines = [
            {**chunk, 'choices': [{'index': 0, 'delta': {'role': 'assistant', 'content': answer}}]},
            {**chunk, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': 'stop'}]},
        ]
        if body.get('stream'):
            text = ''.join(f'data: {json.dumps(line)}\n\n' for line in lines) + 'data: [DONE]\n\n'
            self._send(text.encode(), 'text/event-stream')
            return
        choice = {'index': 0, 'message': {'role': 'assistant', 'content': answer}, 'finish_reason': 'stop'}
        self._send(json.dumps({**chunk, 'object': 'chat.completion', 'choices': [choice]}).encode(), 'application/json')

    def _send(self, data: bytes, kind: str) -> None:
        try:
            self.send_response(200)
            self.send_header('Content-Type', kind)
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except OSError:
            pass


def _changes_for(prompt: str) -> list[dict[str, Any]]:
    """What a sensible model does with "I prefer X": replace the preference it has, or add one."""
    said = re.search(r'User: (I prefer (.+?)\.)', prompt)
    if not said:
        return []
    known = re.search(r'^(m\d+) \[user\] Prefers', prompt, re.MULTILINE)
    change = {'exchange': 1, 'user_words': said[1], 'text': f'Prefers {said[2]}.'}
    if known:
        return [{'action': 'replace', 'id': known[1], **change}]
    return [{'action': 'add', 'about': 'user', **change}]


class _Backend:
    def __init__(self, folder: Path, home: Path) -> None:
        with socket.socket() as probe:
            probe.bind(('127.0.0.1', 0))
            port = probe.getsockname()[1]
        self.process = subprocess.Popen(
            [sys.executable, '-m', 'uvicorn', 'valkade_backend.main:app', '--port', str(port), '--log-level', 'warning'],
            cwd=PYTHON_ROOT,
            env=_env(
                home,
                VALKADE_SIDECAR_AUTH_OPTIONAL='1',
                VALKADE_MEMORY_DIR=str(folder / 'memory'),
                VALKADE_CHECKPOINT_DB=str(folder / 'checkpoints.sqlite'),
                VALKADE_LOG_DIR=str(folder / 'logs'),
                VALKADE_FASTEMBED_CACHE_DIR=EMBEDDINGS_CACHE,
            ),
        )
        self.http = httpx.Client(base_url=f'http://127.0.0.1:{port}', timeout=120)
        for _ in range(240):
            try:
                self.http.get('/health')
                break
            except httpx.TransportError:
                time.sleep(0.25)

    def use_model(self, port: int) -> None:
        connection = {
            'id': 'fake',
            'name': 'Fake',
            'provider': 'openai-compatible',
            'baseUrl': f'http://127.0.0.1:{port}/v1',
            'model': 'fake',
            'apiKey': 'x',
        }
        audio = {'provider': 'whisper', 'model': 'base'}
        settings = {'activeConnectionId': 'fake', 'connections': [connection], 'audio': audio}
        res = self.http.post('/runtime-config', json=settings)
        assert res.status_code == 200, res.text

    def post(self, path: str, body: dict[str, Any], **kwargs: Any) -> dict[str, Any]:
        res = self.http.post(path, json=body, **kwargs)
        assert res.status_code == 200, res.text
        return res.json()

    def turn(self, turn_id: str, text: str, known: dict[str, str] | None = None) -> dict[str, Any]:
        project = {'id': 'w', 'name': 'weather'}
        return self.post('/memory/turn', {'turn_id': turn_id, 'text': text, 'project': project, 'known': known or {}})

    def texts(self) -> list[str]:
        return [m['text'] for m in self.http.get('/memory').json()['memories']]

    def kill(self) -> None:
        self.http.close()
        self.process.kill()


@pytest.fixture
def model() -> Iterator[_FakeModel]:
    server = _FakeModel()
    yield server
    server.hold.set()
    server.shutdown()


@pytest.mark.skipif(not EMBEDDINGS_CACHE, reason='set VALKADE_TEST_EMBEDDINGS_CACHE to run it')
def test_end_to_end_with_real_embeddings_and_a_restart(tmp_path: Path, model: _FakeModel) -> None:
    home = tmp_path / 'home'
    home.mkdir()
    port = model.server_address[1]
    backend = _Backend(tmp_path, home)
    try:
        backend.use_model(port)
        backend.post('/memory/warm', {})
        said = {'turn_id': 't1', 'user': 'I prefer weekday names over dates.', 'assistant': 'All right.'}
        assert backend.post('/memory/process', {'exchanges': [said]}) == {'status': 'done'}
        assert backend.texts() == ['Prefers weekday names over dates.']

        # Killed, not closed, and started again at once.
        backend.kill()
        backend = _Backend(tmp_path, home)
        backend.use_model(port)
        assert 'Prefers weekday names over dates.' in backend.turn('t2', 'When is the release?')['note']
        assert backend.post('/memory/process', {'exchanges': [said]}) == {'status': 'done'}
        assert len(model.prompts) == 1

        # A turn starts while the model is busy with a pass: the pass lets go, and runs again later.
        model.hold.clear()
        change = {'turn_id': 't3', 'user': 'I prefer plain dates.', 'assistant': 'Noted.'}
        with pytest.raises(httpx.ReadTimeout):
            backend.post('/memory/process', {'exchanges': [change]}, timeout=1.5)
        time.sleep(1)
        model.hold.set()
        time.sleep(1)
        assert backend.texts() == ['Prefers weekday names over dates.']
        assert backend.post('/memory/process', {'exchanges': [change]}) == {'status': 'done'}
        assert backend.texts() == ['Prefers plain dates.']
        assert [e['kind'] for e in backend.post('/memory/events/drain', {})['events']] == ['replaced']

        [memory] = backend.http.get('/memory').json()['memories']
        assert backend.http.delete(f'/memory/{memory["id"]}').status_code == 200
        assert backend.texts() == []
    finally:
        backend.kill()
    backend.process.wait(10)
    for file in (tmp_path / 'memory').rglob('*'):
        if file.is_file():
            assert b'weekday' not in file.read_bytes() and b'plain dates' not in file.read_bytes(), file
    assert not (home / '.mem0').exists()
