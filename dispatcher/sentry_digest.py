"""The daily digest of issues closed as `not-reproduced`, run by `--sentry`.

`<state_dir>/sentry/digest.json` holds `since` (what the next read covers, from this
second on), `delivered` (the `repo#number@closed_at` keys at that second, so an issue
that closes in the same second after a read is still listed) and `day` (the UTC day
of the last complete digest). A message's entries are marked delivered only once
`send` returns an id; `since` moves only once everything due was delivered."""
from __future__ import annotations

import json
import re
from datetime import datetime, timedelta
from pathlib import Path

from dispatcher import state
from telegram.templates import digest_entry

STATE = "sentry/digest.json"
LOCK = "sentry/digest.lock"
LABEL = "not-reproduced"
LIMIT = 4000        # per message, under Telegram's 4096, room for the heading
_MARKER = re.compile(r"sentry-issue: ([A-Za-z0-9_-]+)/(\d+)")


def _stamp(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def _permalink(body: str) -> str:
    """From the checked marker on the last line, never from the error text."""
    m = _MARKER.fullmatch((body.splitlines() or [""])[-1])
    return f"https://{m[1]}.sentry.io/issues/{m[2]}/" if m else "no Sentry link"


def _key(repo: str, issue: dict) -> str:
    return f"{repo}#{issue['number']}@{issue['closed_at']}"


def _messages(entries: list[dict]) -> list[list[dict]]:
    """Entries packed in order, none split, each message within LIMIT."""
    out: list[list[dict]] = [[]]
    used = 0
    for e in entries:
        size = len(digest_entry(e)) + 2
        if out[-1] and used + size > LIMIT:
            out.append([])
            used = 0
        out[-1].append(e)
        used += size
    return out


def send(cfg, github, notifier, state_dir, now: datetime) -> None:
    """Raises when a read fails; nothing is then sent or marked."""
    try:
        with state.state_lock(state_dir, LOCK, timeout=0):
            _send(cfg, github, notifier, Path(state_dir) / STATE, now)
    except TimeoutError:
        return   # another run is sending


def _send(cfg, github, notifier, path: Path, now: datetime) -> None:
    doc = _open(path, now)
    if doc.get("day") == now.date().isoformat():
        return
    delivered = set(doc.get("delivered", []))
    found = _closed(cfg, github, doc["since"])
    if not _deliver(notifier, _due(found, delivered), doc, delivered, path):
        return
    if found:
        doc["since"] = max(i["closed_at"] for _, i in found)
        delivered = _at_second(delivered, found, doc["since"])
    doc["day"] = now.date().isoformat()
    _mark(doc, delivered, path)


def _open(path: Path, now: datetime) -> dict:
    """The saved state; a first run covers the last 24 hours, saved before the first read."""
    doc = json.loads(path.read_text()) if path.exists() else {}
    if "since" not in doc:
        doc["since"] = _stamp(now - timedelta(hours=24))
        state.write_json_atomic(path, doc)
    return doc


def _closed(cfg, github, since: str) -> list[tuple[str, dict]]:
    """(repo, issue) of every issue closed as `not-reproduced` from `since` on."""
    found = []
    for r in cfg.repositories:
        if github.auth.env(r.repo) is None:   # the App doesn't reach it: a failed read
            raise OSError(f"the GitHub App does not reach {r.repo}")
        found += [(r.repo, i) for i in github.closed_issues(r.repo) if _listed(i, since)]
    return found


def _listed(issue: dict, since: str) -> bool:
    return (LABEL in issue["labels"] and issue["state_reason"] == "NOT_PLANNED"
            and issue["closed_at"] >= since)


def _due(found: list[tuple[str, dict]], delivered: set[str]) -> list[dict]:
    """The entries not delivered yet, oldest first."""
    due = [_entry(repo, i) for repo, i in found if _key(repo, i) not in delivered]
    return sorted(due, key=lambda e: (e["closed_at"], e["repo"], e["number"]))


def _entry(repo: str, issue: dict) -> dict:
    return {"repo": repo, "number": issue["number"], "title": issue["title"],
            "url": issue["url"], "sentry": _permalink(issue["body"]),
            "closed_at": issue["closed_at"], "key": _key(repo, issue)}


def _deliver(notifier, due: list[dict], doc: dict, delivered: set[str], path: Path) -> bool:
    """Each message sent in order, its entries marked delivered once acknowledged
    (that survives an interruption); False when one is not sent."""
    parts = _messages(due) if due else []
    for n, part in enumerate(parts, 1):
        if not notifier.send("not_reproduced_digest", entries=part, part=n, parts=len(parts)):
            _mark(doc, delivered, path)
            return False
        delivered.update(e["key"] for e in part)
        _mark(doc, delivered, path)
    return True


def _at_second(delivered: set[str], found: list[tuple[str, dict]], since: str) -> set[str]:
    """The keys delivered at the second `since` now names: an issue that closes in
    that second after the read is still listed next time."""
    return {k for k in delivered if k.endswith("@" + since)} | {
        _key(repo, i) for repo, i in found if i["closed_at"] == since}


def _mark(doc: dict, delivered: set[str], path: Path) -> None:
    doc["delivered"] = sorted(delivered)
    state.write_json_atomic(path, doc)
