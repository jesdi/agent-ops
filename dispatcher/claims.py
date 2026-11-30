"""Which project the next free capacity unit goes to. Shared by the
dispatcher's claim round and the console's next-claim forecast, so the two
can never disagree about the order."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Mapping

from dispatcher.eventlog import EVENTS_FILE
from dispatcher.state import TaskState
from dispatcher.status import ended, occupies


def box_free(capacity: int, tasks: list[TaskState], triage_running: int) -> int:
    """Free capacity across the whole box. `tasks` must be every task, not
    one repository's: capacity is one number shared by all repositories.
    `triage_running` counts the units `sweeps_held` reports, which occupies()
    cannot see."""
    return capacity - sum(occupies(t.status) for t in tasks) - int(triage_running)


# triage and sentry_intake are imported inside: both are above this module.

def sweeps_held(state_dir: str | Path, triage_running: bool,
                intake_tab: bool | None = None) -> int:
    """Units held by the triage sweep and the Sentry intake: herdr tabs, not
    tasks. `intake_tab` is what a tab snapshot already says; None asks herdr."""
    from dispatcher import sentry_intake
    intake = (sentry_intake.running(state_dir) if intake_tab is None
              else intake_tab or sentry_intake.locked(state_dir))
    return int(triage_running) + int(intake)


def requests_pending(state_dir: str | Path) -> bool:
    """A triage or Sentry request waits: no new claim until it is served."""
    from dispatcher import sentry_intake, triage
    return triage.load_request(state_dir) is not None or sentry_intake.pending(state_dir)


def open_tasks(tasks: list[TaskState]) -> list[TaskState]:
    """Every task not yet finished: running, parked, awaiting review or CI,
    pr-open. Each one keeps a worktree on disk."""
    return [t for t in tasks if not ended(t.status)]


def claim_room(capacity: int, max_open: int, tasks: list[TaskState],
               triage_running: int) -> int:
    """How many NEW issues this pass may claim: free capacity, further
    capped so the box never holds more than `max_open` unfinished tasks.
    Woken work and PR feedback are not claims and ignore `max_open`; only
    the claim round and the console's forecast go through here."""
    return min(box_free(capacity, tasks, triage_running),
               max_open - len(open_tasks(tasks)))


def pick_project(names: list[str], active_counts: Mapping[str, int],
                 last_claimed: Mapping[str, str],
                 max_active: Mapping[str, int | None]) -> str | None:
    """Fewest active among projects under their `max_active`, ties to the
    least recent claim ("" = never claimed = oldest), then list order (min is
    stable). None when every project is capped."""
    open_ = [n for n in names
             if max_active.get(n) is None or active_counts[n] < max_active[n]]
    return min(open_, key=lambda n: (active_counts[n], last_claimed.get(n, "")),
               default=None)


def project_counts(names: list[str], tasks: list[TaskState],
                   project_of: Mapping[str, str]) -> dict[str, int]:
    """Each of `names`' active tasks over all its repositories, seeded at 0.
    `project_of` maps repository -> project; a task of an unmapped repository
    (one removed from targets.yaml) counts for none."""
    counts = dict.fromkeys(names, 0)
    for t in (t for t in tasks if occupies(t.status)):
        project = project_of.get(t.repository)
        if project in counts:
            counts[project] += 1
    return counts


def project_last_claims(last: Mapping[str, str],
                        project_of: Mapping[str, str]) -> dict[str, str]:
    """Each project's latest claim: the latest of its repositories' (`last`
    as last_claims gives it)."""
    out: dict[str, str] = {}
    for repository, ts in last.items():
        if repository in project_of:
            project = project_of[repository]
            out[project] = max(out.get(project, ""), ts)
    return out


def last_claims(state_dir: str | Path) -> dict[str, str]:
    """Each repository's latest `claimed` ts in events.jsonl. Rotation drops old
    history; a repository that then looks never-claimed only loses a tie."""
    p = Path(state_dir) / EVENTS_FILE
    if not p.exists():
        return {}
    last: dict[str, str] = {}
    for raw in p.read_text().splitlines():
        if '"claimed"' not in raw:
            continue
        try:
            e = json.loads(raw)
        except json.JSONDecodeError:
            continue
        if isinstance(e, dict) and e.get("event") == "claimed":
            repository = e.get("repository", e.get("target", ""))
            ts = e.get("ts", "")
            if isinstance(repository, str) and isinstance(ts, str):
                last[repository] = max(last.get(repository, ""), ts)
    return last
