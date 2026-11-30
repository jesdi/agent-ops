"""The Sentry intake's records under <state_dir>/sentry/.

issues/<org>-<id>.json is {filed, pending}: what prevents a second filing and
what lets a stopped run be finished. `filed` is never cleared. backlog.json
holds the issues still waiting for a completed verdict. The intake's run lock
keeps writers single."""
from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Iterator

from dispatcher.state import write_json_atomic


def _load(path: Path) -> dict:
    """{} when there is no file. A damaged one raises: reading it as empty
    could file an issue twice."""
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return {}


class Store:
    def __init__(self, state_dir: str):
        self._dir = Path(state_dir) / "sentry"

    def _record_path(self, org: str, issue_id: str) -> Path:
        return self._dir / "issues" / f"{org}-{issue_id}.json"

    def record(self, org: str, issue_id: str) -> dict:
        return {"filed": None, "pending": None, **_load(self._record_path(org, issue_id))}

    def save(self, org: str, issue_id: str, record: dict) -> None:
        write_json_atomic(self._record_path(org, issue_id), record)

    def pending(self, org: str, project: str) -> Iterator[str]:
        """The ids of `project`'s issues with an unfinished verdict."""
        for path in sorted((self._dir / "issues").glob("*.json")):
            owner, _, issue_id = path.stem.rpartition("-")
            if owner == org and (_load(path).get("pending") or {}).get("project") == project:
                yield issue_id

    def _backlog(self) -> dict:
        return _load(self._dir / "backlog.json")

    def add_backlog(self, org: str, project: str, issue_id: str, added: datetime) -> None:
        entry = {"slug": project, "inbox_added": added.isoformat()}
        write_json_atomic(self._dir / "backlog.json",
                          {**self._backlog(), f"{org}/{issue_id}": entry})

    def backlog_added(self, org: str, issue_id: str) -> datetime | None:
        """When the issue entered Sentry's inbox; None when not in the backlog."""
        entry = self._backlog().get(f"{org}/{issue_id}")
        return datetime.fromisoformat(entry["inbox_added"]) if entry else None

    def backlog(self, org: str, project: str) -> dict[str, datetime]:
        """`project`'s waiting issues: id -> when it entered Sentry's inbox."""
        return {key.partition("/")[2]: datetime.fromisoformat(entry["inbox_added"])
                for key, entry in self._backlog().items()
                if key.startswith(f"{org}/") and entry["slug"] == project}

    def drop_backlog(self, org: str, issue_id: str) -> None:
        backlog = self._backlog()
        if backlog.pop(f"{org}/{issue_id}", None) is not None:
            write_json_atomic(self._dir / "backlog.json", backlog)
