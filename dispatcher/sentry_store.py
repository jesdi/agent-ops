"""The Sentry intake's records under <state_dir>/sentry/.

issues/<org>-<id>.json is a `Record`: what prevents a second filing, what
keeps an issue tracked on GitHub from being judged again, and what lets a
stopped run be finished. The intake's run lock keeps writers single.

A backlog.json and the `entered` of a pending verdict are left from Sentry's
For Review inbox, which Sentry removed: neither is read."""
from __future__ import annotations

import json
from dataclasses import asdict, dataclass, field, fields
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
    escalating: bool            # it was already escalating when judged
    duplicate_of: int | None = None
    # A duplicate of another issue of its run: the Sentry id whose `bug`
    # verdict files the GitHub issue, resolved into `duplicate_of` once filed.
    same_as: str = ""
    group: list[str] = field(default_factory=list)   # a `bug`'s same-cause issues
    downgraded: bool = False    # `duplicate_of` was no open issue
    created: int | None = None  # a create not confirmed yet
    # What the GitHub step did; "" until it is done, and always for `ignore`.
    outcome: Literal["", "filed", "already filed", "duplicate"] = ""
    closed: bool = False        # the issue already filed was closed
    archiving: bool = False     # an archive was sent
    done: list[str] = field(default_factory=list)


@dataclass
class Record:
    filed: int | None = None    # never cleared
    filed_repo: str = ""        # `owner/name` of `filed`, whatever is mapped now
    pending: Pending | None = None
    duplicate: str = ""         # the issue URL a duplicate verdict commented on; never cleared

    @property
    def tracked(self) -> bool:
        """A completed verdict tracks it on GitHub. Such an issue stays
        unresolved in Sentry, so only this keeps it from being judged again."""
        return bool(self.filed or self.duplicate)


def _known(cls, data: dict) -> dict:
    """`data` without the keys `cls` no longer has: an older version wrote it."""
    names = {f.name for f in fields(cls)}
    return {k: v for k, v in data.items() if k in names}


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
        record = Record(**_known(Record, _load(self._record_path(org, issue_id))))
        if record.pending:
            record.pending = Pending(**_known(Pending, record.pending))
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
