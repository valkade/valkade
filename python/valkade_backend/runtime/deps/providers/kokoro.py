"""Install CPU PyTorch + Kokoro TTS into the app runtime venv."""

from __future__ import annotations

import logging
import subprocess
from pathlib import Path

from valkade_backend.runtime.deps.download import marker_with_legacy_fallback, run_streaming
from valkade_backend.runtime.deps.paths import (
    get_runtime_python_dir,
    requirements_kokoro_pypi,
    venv_python,
)
from valkade_backend.runtime.deps.progress import PROGRESS
from valkade_backend.runtime.deps.providers import python_runtime as python_runtime_provider

logger = logging.getLogger('valkade.runtime.deps.kokoro')

DEP_ID = 'kokoro'
SIZE_HINT = '~1–2 GB (CPU PyTorch + Kokoro)'
MARKER_NAME = '.valkade-kokoro-ready'
#: Pre-rename marker; read when the venv has no :data:`MARKER_NAME` yet.
LEGACY_MARKER_NAME = '.clara-kokoro-ready'

# No tags are published: pinned to the commits scripts/setup-python.mjs uses. Keep both in step.
MISAKI_GIT = 'git+https://github.com/hexgrad/misaki.git@fba1236595f2d2bf21d414ba6e57d25256afada3'
KOKORO_GIT = 'git+https://github.com/hexgrad/kokoro.git@dfb907a02bba8152ca444717ca5d78747ccb4bec'


def _marker_path() -> Path:
    """The marker to read: the current name, or the pre-rename one when only that exists."""

    return marker_with_legacy_fallback(get_runtime_python_dir(), MARKER_NAME, LEGACY_MARKER_NAME)


def components() -> list[str]:
    return ['torch (CPU)', 'kokoro', 'misaki', 'spacy']


def status() -> dict:
    py = venv_python()
    marker = _marker_path()
    version = marker.read_text(encoding='utf-8').strip() if marker.is_file() else None
    if py and version:
        try:
            subprocess.run(
                [str(py), '-c', 'import kokoro, torch'],
                check=True,
                capture_output=True,
                timeout=60,
            )
            return {
                'id': DEP_ID,
                'label': 'Kokoro TTS',
                'description': 'Local neural TTS (CPU PyTorch + kokoro).',
                'version': version,
                'state': 'installed',
                'path': str(py),
                'sizeHint': SIZE_HINT,
                'canDelete': True,
                'error': None,
            }
        except (subprocess.CalledProcessError, OSError, subprocess.TimeoutExpired) as exc:
            return {
                'id': DEP_ID,
                'label': 'Kokoro TTS',
                'description': 'Local neural TTS (CPU PyTorch + kokoro).',
                'version': version,
                'state': 'error',
                'path': str(py),
                'sizeHint': SIZE_HINT,
                'canDelete': True,
                'error': f'Kokoro marker present but import failed: {exc}',
            }
    return {
        'id': DEP_ID,
        'label': 'Kokoro TTS',
        'description': 'Local neural TTS (CPU PyTorch + kokoro).',
        'version': None,
        'state': 'missing',
        'path': None,
        'sizeHint': SIZE_HINT,
        'canDelete': True,
        'error': None,
    }


def _pip(py: Path, *args: str) -> None:
    run_streaming([str(py), '-m', 'pip', 'install', *args], dep_id=DEP_ID, label='pip install')


def _python_version(py: Path) -> tuple[int, int]:
    out = subprocess.run(
        [str(py), '-c', 'import sys; print(*sys.version_info[:2])'],
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    ).stdout.split()
    return int(out[0]), int(out[1])


def _install_from_git(py: Path) -> None:
    """Same steps and pins as ``scripts/setup-python.mjs``.

    Kokoro goes in without its dependencies: the ones it declares pull a spaCy with no wheel here.
    """
    _pip(py, 'spacy>=3.8.14')
    _pip(py, MISAKI_GIT)
    _pip(py, 'num2words', 'phonemizer-fork', 'espeakng-loader', 'attrs')
    _pip(py, '--no-deps', KOKORO_GIT)
    _pip(py, 'huggingface-hub', 'loguru', 'numpy', 'transformers')


def install(*, force: bool = False) -> dict:
    logger.info('install kokoro force=%s', force)
    # Ensure runtime venv exists first.
    rt = python_runtime_provider.status()
    if rt['state'] != 'installed':
        PROGRESS.emit(DEP_ID, 'installing', message='Preparing Python runtime…')
        python_runtime_provider.install(dep_id=DEP_ID)

    py = venv_python()
    if not py:
        raise RuntimeError('Python runtime venv is missing after setup.')

    if not force and _marker_path().is_file():
        st = status()
        if st['state'] == 'installed':
            logger.info('kokoro already installed path=%s version=%s', st.get('path'), st.get('version'))
            PROGRESS.emit(DEP_ID, 'done', message='Already installed')
            return st

    PROGRESS.emit(DEP_ID, 'installing', message='Installing CPU PyTorch…')
    _pip(py, 'torch', '--index-url', 'https://download.pytorch.org/whl/cpu')

    PROGRESS.emit(DEP_ID, 'installing', message='Installing Kokoro…')
    if _python_version(py) >= (3, 13):
        # Kokoro on PyPI declares Requires-Python <3.13.
        _install_from_git(py)
    else:
        req = requirements_kokoro_pypi()
        _pip(py, *(['-r', str(req)] if req.is_file() else ['kokoro>=0.7.11,<0.10']))

    _marker_path().with_name(MARKER_NAME).write_text('kokoro\n', encoding='utf-8')
    logger.info('kokoro ready path=%s', py)
    PROGRESS.emit(DEP_ID, 'done', message='Kokoro TTS ready')
    return status()


def delete() -> dict:
    py = venv_python()
    logger.info('delete kokoro path=%s', py)
    if py and py.is_file():
        PROGRESS.emit(DEP_ID, 'installing', message='Uninstalling Kokoro packages…')
        subprocess.run(
            [str(py), '-m', 'pip', 'uninstall', '-y', 'kokoro', 'misaki'],
            capture_output=True,
            text=True,
        )
        # Leave torch installed — shared; user can reinstall kokoro later.
    marker = _marker_path()
    marker.with_name(MARKER_NAME).unlink(missing_ok=True)
    marker.with_name(LEGACY_MARKER_NAME).unlink(missing_ok=True)
    PROGRESS.emit(DEP_ID, 'done', message='Kokoro removed')
    return status()
