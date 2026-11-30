"""What the headless runners (triage sweep, Sentry intake, exams) share: the
request that queues a run, the herdr tab it runs in, and the time limit on its
containers. What each forwards, consumes or drops on a failure is its own."""
from __future__ import annotations

import json
import logging
import os
import shlex
import subprocess
import sys
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterable

from dispatcher import herdr
from dispatcher.state import write_json_atomic

log = logging.getLogger(__name__)

REQUEST_LIFETIME = timedelta(hours=2)
SESSION_TIMEOUT_SECONDS = 20 * 60


@dataclass(frozen=True)
class Request:
    """A queued run: `<state_dir>/<file>`, pending while the file exists. One
    that can't be read is pending and expired, so a tick clears and reports it
    instead of raising out of every pass."""
    file: str

    def _path(self, state_dir: str | Path) -> Path:
        return Path(state_dir) / self.file

    def pending(self, state_dir: str | Path) -> bool:
        return os.path.exists(self._path(state_dir))

    def requested_at(self, state_dir: str | Path) -> datetime | None:
        """None when there is no request, or none with a usable time."""
        try:
            doc = json.loads(self._path(state_dir).read_text())
            at = datetime.fromisoformat(doc["requested_at"])
        except (OSError, ValueError, KeyError, TypeError):
            return None
        return at if at.tzinfo else None   # a naive time can't be compared

    def expired(self, state_dir: str | Path) -> bool:
        at = self.requested_at(state_dir)
        return at is None or datetime.now(timezone.utc) - at > REQUEST_LIFETIME

    def write(self, state_dir: str | Path) -> None:
        write_json_atomic(self._path(state_dir), {
            "requested_at": datetime.now(timezone.utc).isoformat()}, indent=2)

    def clear(self, state_dir: str | Path) -> None:
        self._path(state_dir).unlink(missing_ok=True)


def repo_dir() -> str:
    """The checkout a runner imports from: its tab's cwd."""
    return str(Path(__file__).resolve().parents[1])


def forwarded(names: Iterable[str]) -> dict[str, str]:
    """The named variables that are set, for a tab's env. herdr takes it as
    argv, which every process on the box can read."""
    return {name: os.environ[name] for name in names if os.environ.get(name)}


def busy(label: str) -> bool:
    """The tab `label` exists and its shell is busy. Busy, not merely present:
    a herdr restart restores every tab as a fresh shell wearing its old label.
    Unknown busyness reads busy; a failed lookup reads as no tab."""
    tab = herdr.Tab.find(label)
    return tab is not None and tab.alive


def launch(label: str, flag: str, config_path: str, env: dict[str, str]) -> str:
    """Start `dispatcher.main <flag>` in the system tab `label`. Why it failed,
    or "" when it started."""
    tab = herdr.Tab.ensure(herdr.SYSTEM_WORKSPACE, label, repo_dir(), env=env)
    if tab is None:
        return "herdr tab could not be created"
    # `; exit`: the shell ends with the runner, so the tab never reads as busy after it.
    started = tab.run(f"{shlex.quote(sys.executable)} -m dispatcher.main "
                      f"--config {shlex.quote(config_path)} {flag}; exit")
    return "" if started else "herdr pane run failed"


def run_container(run, name: str, cmd: list[str], *,
                  timeout: int = SESSION_TIMEOUT_SECONDS,
                  **kw) -> subprocess.CompletedProcess:
    """Run the container `name` through `run`, like subprocess.run. Past the
    time limit it is killed and TimeoutExpired raised."""
    try:
        return run(cmd, capture_output=True, text=True, timeout=timeout, **kw)
    except subprocess.TimeoutExpired:
        try:
            run(["podman", "kill", name], capture_output=True, text=True, timeout=60)
        except Exception:  # noqa: BLE001 — the timeout is what gets reported
            log.warning("could not kill %s", name, exc_info=True)
        raise
