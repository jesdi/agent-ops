"""What the queued jobs (triage sweep, Sentry intake) mean for the rest of the
box: the capacity units they hold and the claims they pause. The dispatcher,
the chat, the console and `agent-ops status` all ask here."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Callable

from dispatcher import sentry_intake, triage


@dataclass(frozen=True)
class Held:
    """The jobs that run now. Each holds one unit that occupies() can't see:
    its work is a herdr tab, not a task."""
    triage: bool
    intake: bool

    @property
    def units(self) -> int:
        return int(self.triage) + int(self.intake)


def held(state_dir: str | Path, triage_running: bool,
         intake_tab: Callable[[], bool] = sentry_intake.tab_busy) -> Held:
    """`intake_tab` says whether the intake's tab is busy; herdr by default."""
    return Held(triage_running, sentry_intake.running(state_dir, intake_tab))


@dataclass(frozen=True)
class Pause:
    """One job that new claims wait for."""
    job: str
    title: str
    request: str                    # its pending request's file; "" when it only runs
    requested_at: datetime | None   # None too when the request can't be read


def pauses(state_dir: str | Path, triage_running: bool) -> list[Pause]:
    """Why new claims are paused: a request waits, or the triage sweep runs.
    Empty when nothing pauses them."""
    found = []
    for job, title, request, running in (
            ("triage", "triage sweep", triage.REQUEST, triage_running),
            ("sentry", "Sentry intake", sentry_intake.REQUEST, False)):
        waiting = request.pending(state_dir)
        if waiting or running:
            found.append(Pause(job, title, request.file if waiting else "",
                               request.requested_at(state_dir)))
    return found
