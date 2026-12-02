"""The Sentry intake's records under <state_dir>/sentry/.

issues/<org>-<id>.json is a `Record`: what prevents a second filing and what
lets a stopped run be finished. backlog.json holds the issues still waiting for
a completed verdict. The intake's run lock keeps writers single."""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Iterator, Literal

from dispatcher.state import write_json_atomic


@dataclass
class Pending:
    """One attempt at a verdict, saved before its first write."""
    attempt: str                # the id its GitHub comment and Sentry note carry
    project: str                # the Sentry project slug
    repo: str                   # `owner/name` of `created` and `duplicate_of`
    short: str
    verdict: str                # a key of sentry_apply.STEPS; a downgrade changes it
    reason: str
    entered: list               # the issue's review entry when judged
    escalating: bool            # it was already escalating then
    duplicate_of: int | None = None
    downgraded: bool = False    # `duplicate_of` was no open issue
    created: int | None = None  # a create not confirmed yet
    # What the GitHub step did; "" until it is done, and always for `ignore`.
    outcome: Literal["", "filed", "already filed", "duplicate"] = ""
    closed: bool = False        # the issue already filed was closed
    done: list[str] = field(default_factory=list)


@dataclass
class Record:
    filed: int | None = None    # never cleared
    filed_repo: str = ""        # `owner/name` of `filed`, whatever is mapped now
    pending: Pending | None = None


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

    def record(self, org: str, issue_id: str) -> Record:
        record = Record(**_load(self._record_path(org, issue_id)))
        if record.pending:
            record.pending = Pending(**record.pending)
        return record

    def save(self, org: str, issue_id: str, record: Record) -> None:
        write_json_atomic(self._record_path(org, issue_id), asdict(record))

    def pending(self, org: str, project: str) -> Iterator[str]:
        """The ids of `project`'s issues with an unfinished verdict."""
        for path in sorted((self._dir / "issues").glob("*.json")):
            owner, _, issue_id = path.stem.rpartition("-")
            if owner != org:
                continue
            pending = self.record(org, issue_id).pending
            if pending and pending.project == project:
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

    def drop_backlog(self, org: str, issue_id: str, project: str | None = None) -> None:
        """With `project`, only while the entry is that project's: the issue
        may have moved to another one, which saved it since."""
        backlog = self._backlog()
        entry = backlog.get(f"{org}/{issue_id}")
        if entry is not None and project in (None, entry["slug"]):
            del backlog[f"{org}/{issue_id}"]
            write_json_atomic(self._dir / "backlog.json", backlog)
