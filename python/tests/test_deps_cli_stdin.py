"""The deps CLI reads ``cancel`` from stdin while its installs start other programs."""

from __future__ import annotations

import subprocess
import sys
from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parents[1]

_SCRIPT = """
import subprocess, sys, time
from valkade_backend.runtime.deps import cancel
from valkade_backend.runtime.deps.__main__ import _listen_for_cancel

got = []
cancel.request_cancel = got.append
_listen_for_cancel('whisper')
time.sleep(0.3)
subprocess.run([sys.executable, '-c', 'import sys; assert sys.stdin.read() == ""'], check=True, timeout=20)
print('child ran', flush=True)
for _ in range(100):
    if got:
        break
    time.sleep(0.05)
print('cancelled', got, flush=True)
"""


def test_children_run_while_the_cli_listens_and_cancel_still_arrives() -> None:
    proc = subprocess.Popen(
        [sys.executable, '-c', _SCRIPT],
        cwd=PACKAGE_ROOT,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdin and proc.stdout
    try:
        # On Windows a child that inherits the pipe being read hangs in its own startup.
        assert proc.stdout.readline().strip() == 'child ran', proc.stderr and proc.stderr.read()
        proc.stdin.write('cancel\n')
        proc.stdin.flush()
        assert proc.stdout.readline().strip() == "cancelled ['whisper']"
    finally:
        proc.kill()
        proc.communicate()
