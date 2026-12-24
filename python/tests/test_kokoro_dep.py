"""Kokoro's install steps for each Python."""

from __future__ import annotations

from pathlib import Path

import pytest

from valkade_backend.runtime.deps.providers import kokoro


@pytest.mark.parametrize(('version', 'from_git'), [((3, 12), False), ((3, 13), True)])
def test_install_uses_pypi_only_where_kokoro_supports_it(monkeypatch, tmp_path: Path, version, from_git) -> None:
    calls: list[tuple[str, ...]] = []
    monkeypatch.setattr(kokoro.python_runtime_provider, 'status', lambda: {'state': 'installed'})
    monkeypatch.setattr(kokoro, 'venv_python', lambda: tmp_path / 'python')
    monkeypatch.setattr(kokoro, 'get_runtime_python_dir', lambda: tmp_path)
    monkeypatch.setattr(kokoro, '_python_version', lambda _py: version)
    monkeypatch.setattr(kokoro, '_pip', lambda _py, *args: calls.append(args))
    monkeypatch.setattr(kokoro, 'status', lambda: {'state': 'installed'})

    kokoro.install()

    assert calls[0][0] == 'torch'
    assert (('--no-deps', kokoro.KOKORO_GIT) in calls) is from_git
    assert (tmp_path / kokoro.MARKER_NAME).is_file()


def test_pins_match_the_dev_setup_script() -> None:
    script = (Path(__file__).resolve().parents[2] / 'scripts' / 'setup-python.mjs').read_text(encoding='utf-8')
    assert kokoro.MISAKI_GIT in script
    assert kokoro.KOKORO_GIT in script
