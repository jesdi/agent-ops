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
    doc = json.loads(path.read_text()) if path.exists() else {}
    if "since" not in doc:
        doc["since"] = _stamp(now - timedelta(hours=24))
        state.write_json_atomic(path, doc)   # before the first read
    if doc.get("day") == now.date().isoformat():
        return
    delivered = set(doc.get("delivered", []))
    seen, due = [], []
    for r in cfg.repositories:
        if github.auth.env(r.repo) is None:   # the App doesn't reach it: a failed read
            raise OSError(f"the GitHub App does not reach {r.repo}")
        for i in github.closed_issues(r.repo):
            if LABEL in i["labels"] and i["state_reason"] == "NOT_PLANNED" \
                    and i["closed_at"] >= doc["since"]:
                seen.append(i["closed_at"])
                if _key(r.repo, i) not in delivered:
                    due.append({"repo": r.repo, "number": i["number"], "title": i["title"],
                                "url": i["url"], "sentry": _permalink(i["body"]),
                                "closed_at": i["closed_at"], "key": _key(r.repo, i)})
    due.sort(key=lambda e: (e["closed_at"], e["repo"], e["number"]))
    parts = _messages(due) if due else []
    for n, part in enumerate(parts, 1):
        if not notifier.send("not_reproduced_digest", entries=part, part=n, parts=len(parts)):
            doc["delivered"] = sorted(delivered)
            state.write_json_atomic(path, doc)
            return
        delivered.update(e["key"] for e in part)
        doc["delivered"] = sorted(delivered)
        state.write_json_atomic(path, doc)   # acknowledged: survives an interruption
    if seen:
        doc["since"] = max(seen)
        delivered = {k for k in delivered if k.endswith("@" + doc["since"])}
        delivered |= {e["key"] for e in due if e["closed_at"] == doc["since"]}
    doc["delivered"] = sorted(delivered)
    doc["day"] = now.date().isoformat()
    state.write_json_atomic(path, doc)
