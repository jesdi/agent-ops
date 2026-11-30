"""Apply the intake's verdicts: the only Sentry and GitHub write path of the
intake. A verdict becomes a pending record before its first write, each step is
done only once a re-read shows it, and every step first looks for what an
earlier, stopped attempt already did, so `resume` can finish it."""
from __future__ import annotations

import json
import logging
import subprocess
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from pathlib import Path

from dispatcher import sentry_text
from dispatcher.config import Repository
from dispatcher.workspace import read_worktree_file

log = logging.getLogger(__name__)

LABELS = ("bug", "sentry-source")
MAX_VERDICTS = 20
MAX_BYTES = 64 * 1024
MAX_REASON = 200
AGED_OUT = timedelta(days=7)   # Sentry's own for-review window
STEPS = {"bug": ("file", "note", "review"),
         "duplicate": ("comment", "note", "review"),
         "ignore": ("note", "archive")}


class VerdictError(Exception):
    pass


class Unconfirmed(Exception):
    """A write reported success and a re-read doesn't show it."""


@dataclass(frozen=True)
class Run:
    """The trusted context of one Sentry project."""
    org: str
    project: str
    repository: Repository
    ids: frozenset[str]   # the prefetched Sentry issue ids
    now: datetime


@dataclass
class Report:
    counts: dict[str, int] = field(default_factory=lambda: dict.fromkeys(STEPS, 0))
    lines: list[str] = field(default_factory=list)
    skipped: list[str] = field(default_factory=list)
    pending: list[str] = field(default_factory=list)


# -- the verdict file ---------------------------------------------------------

def _entries(path: Path) -> list:
    raw = read_worktree_file(path.parent, ".", path.name, MAX_BYTES)
    if raw is None:
        raise VerdictError("the verdict file is missing, not a plain file, or too large")
    try:
        entries = json.loads(raw)["verdicts"]
    except (ValueError, KeyError, TypeError, RecursionError) as e:
        raise VerdictError(f"the verdict file is not {{'verdicts': [...]}}: {e!r}") from None
    if not isinstance(entries, list) or len(entries) > MAX_VERDICTS:
        raise VerdictError(f"expected a list of at most {MAX_VERDICTS} verdicts")
    return entries


def _check_target(entry: dict) -> None:
    target = entry.get("duplicate_of")
    if entry["verdict"] != "duplicate":
        if "duplicate_of" in entry:
            raise VerdictError(f"{entry['id']}: only a duplicate names duplicate_of")
    elif type(target) is not int:
        raise VerdictError(f"{entry['id']}: a duplicate needs an issue number")


def _check(entry: object, ids: frozenset[str]) -> None:
    if not isinstance(entry, dict):
        raise VerdictError("a verdict is not an object")
    if not isinstance(entry.get("id"), str) or entry["id"] not in ids:
        raise VerdictError(f"{entry.get('id')!r} was not prefetched")
    if entry.get("verdict") not in tuple(STEPS):
        raise VerdictError(f"{entry['id']}: unknown verdict {entry.get('verdict')!r}")
    if not isinstance(entry.get("reason"), str):
        raise VerdictError(f"{entry['id']}: no reason")
    _check_target(entry)


def read_verdicts(path: Path, ids: frozenset[str]) -> list[dict]:
    """The whole file or nothing: one bad entry rejects it."""
    entries = _entries(Path(path))
    for entry in entries:
        _check(entry, ids)
    if len({e["id"] for e in entries}) != len(entries):
        raise VerdictError("an id is repeated")
    return entries


# -- one issue ----------------------------------------------------------------

def eligible(issue: dict, project: str, added: datetime | None, now: datetime) -> bool:
    """In the project, unresolved, and still for review: in the inbox, or in
    the backlog since long enough that Sentry aged it out."""
    aged_out = added is not None and now - added > AGED_OUT
    return (_in_project(issue, project) and issue.get("status") == "unresolved"
            and bool(issue.get("inbox") or aged_out))


def _in_project(issue: dict, project: str) -> bool:
    return (issue.get("project") or {}).get("slug") == project


@dataclass
class _Job:
    run: Run
    issue_id: str
    sentry: object
    github: object
    store: object
    record: dict

    @property
    def pending(self) -> dict:
        return self.record["pending"]

    def read(self) -> dict:
        return self.sentry.issue(self.run.org, self.issue_id)

    def save(self) -> None:
        self.store.save(self.run.org, self.issue_id, self.record)

    def url(self, number: int) -> str:
        return f"https://github.com/{self.run.repository.repo}/issues/{number}"

    @property
    def tag(self) -> str:
        return f"agent-ops attempt {self.pending['attempt']}"


def _has_labels(issue: dict, *names: str) -> bool:
    """GitHub label names are case-insensitive; `names` are lowercase."""
    return set(names) <= {label.lower() for label in issue["labels"]}


def _carries_marker(job: _Job, issue: dict) -> bool:
    """Only the last line of a `sentry-source` issue counts: anyone can paste
    a marker into an issue."""
    body = (issue.get("body") or "").rstrip()
    marker = sentry_text.marker(job.run.org, job.issue_id)
    return _has_labels(issue, "sentry-source") and body.splitlines()[-1:] == [marker]


def _marked(job: _Job, issues: list[dict]) -> int | None:
    """The issue already filed for this Sentry id."""
    return next((i["number"] for i in issues if _carries_marker(job, i)), None)


def _by_number(job: _Job) -> dict[int, dict]:
    return {i["number"]: i for i in job.github.repo_issues(job.run.repository.repo)}


def _create(job: _Job) -> int:
    issue = job.read()
    body = sentry_text.issue_body(job.run.org, job.issue_id, issue,
                                  job.sentry.latest_event(job.run.org, job.issue_id))
    return job.github.create_issue(
        job.run.repository.repo, f"Sentry error {job.pending['short']}", body, labels=LABELS)


def _confirmed_create(job: _Job, issues: dict[int, dict]) -> int:
    """File the issue, or take up the one this attempt already created, and
    return its number once a re-read shows it with its labels and marker. The
    number is saved first, so a listed one is never created again."""
    number = job.pending.get("created")
    if number not in issues:
        number = job.pending["created"] = _create(job)
        job.save()
        issues = _by_number(job)
    issue = issues.get(number)
    if not (issue and _has_labels(issue, *LABELS) and _carries_marker(job, issue)):
        raise Unconfirmed(f"{job.url(number)} is not there with its labels and marker")
    return number


def _earlier_filing(job: _Job, issues: dict[int, dict]) -> int | None:
    """The number an earlier attempt filed. An unconfirmed create of this one
    is not such proof."""
    if job.record["filed"] or job.pending.get("created") in issues:
        return job.record["filed"]
    return _marked(job, list(issues.values()))


def _find_or_create(job: _Job) -> tuple[int, str]:
    """The GitHub issue of this Sentry issue and what the report says of it."""
    issues = _by_number(job)   # a failure files nothing
    number = _earlier_filing(job, issues)
    if not number:
        number = _confirmed_create(job, issues)
        return number, f"filed {job.url(number)}"
    closed = issues.get(number, {}).get("state") == "CLOSED"
    return number, f"already filed as {job.url(number)}" + (" (closed)" if closed else "")


def _file(job: _Job) -> None:
    number, line = _find_or_create(job)
    job.record["filed"] = job.pending["number"] = number
    if job.pending.get("downgraded"):
        line += (f" (downgrade: duplicate target #{job.pending['duplicate_of']}"
                 f" is not an open issue)")
    job.pending["line"] = line


def _commented(job: _Job, number: int) -> bool:
    return any(job.tag in body
               for body in job.github.comments(job.run.repository.repo, number))


def _post_comment(job: _Job, number: int) -> None:
    job.github.comment(job.run.repository, number,
                       f"Sentry reports this again.\n\n{sentry_text.facts(job.read())}"
                       f"\n\n<!-- {job.tag} -->")
    if not _commented(job, number):
        raise Unconfirmed(f"the comment on #{number} is not there")


def _commented_on_target(job: _Job, number: int) -> bool:
    """True once the comment is on issue `number`; False when that is not an
    open issue to comment on. A comment already there counts even if the
    issue closed since."""
    issues = job.github.repo_issues(job.run.repository.repo)   # lists no PRs
    state = {i["number"]: i["state"] for i in issues}.get(number)
    if state is None:
        return False
    if _commented(job, number):
        return True
    if state != "OPEN":
        return False
    _post_comment(job, number)
    return True


def _comment(job: _Job) -> None:
    """Comment on the duplicate target; without one the verdict becomes `bug`."""
    number = job.pending["duplicate_of"]
    if _commented_on_target(job, number):
        job.pending.update(number=number, line=f"duplicate of {job.url(number)}")
    else:
        job.pending.update(verdict="bug", downgraded=True)


def _noted(job: _Job) -> bool:
    return any(job.tag in note["data"]["text"]
               for note in job.sentry.notes(job.run.org, job.issue_id))


def _note_text(job: _Job) -> str:
    if job.pending["verdict"] == "ignore":
        return f"Archived by agent-ops: {job.pending['reason']}"
    return f"Tracked on GitHub: {job.url(job.pending['number'])}"


def _note(job: _Job) -> None:
    if _noted(job):
        return
    job.sentry.add_note(job.run.org, job.issue_id, f"{_note_text(job)}\n({job.tag})")
    if not _noted(job):
        raise Unconfirmed("the note is not there")


def _review(job: _Job) -> None:
    if not job.read().get("inbox"):
        return
    job.sentry.mark_reviewed(job.run.org, job.issue_id)
    if job.read().get("inbox"):
        raise Unconfirmed("still for review")


def _archived(job: _Job) -> bool:
    issue = job.read()
    return (issue.get("status"), issue.get("substatus")) == (
        "ignored", "archived_until_escalating")


def _archive(job: _Job) -> None:
    if _archived(job):
        return
    job.sentry.archive(job.run.org, job.issue_id)
    if not _archived(job):
        raise Unconfirmed("not archived until escalating")


_STEP = {"file": _file, "comment": _comment, "note": _note,
         "review": _review, "archive": _archive}


def _next_step(pending: dict) -> str | None:
    return next((s for s in STEPS[pending["verdict"]] if s not in pending["done"]), None)


def _finish(job: _Job) -> None:
    while step := _next_step(job.pending):
        _STEP[step](job)
        job.pending["done"].append(step)
        job.save()


def _why(error: Exception) -> str:
    """A failure as the report may show it: a subprocess error prints its argv,
    which carries the whole issue body."""
    if isinstance(error, subprocess.SubprocessError):
        return f"gh failed ({type(error).__name__})"
    return str(error)[:MAX_REASON]


def _complete(job: _Job, report: Report) -> None:
    """Run the pending record's missing steps and account for it."""
    pending = job.pending
    try:
        _finish(job)
    except Exception as e:  # one issue never stops the others
        log.warning("sentry %s/%s left pending", job.run.org, job.issue_id, exc_info=True)
        report.pending.append(f"{pending['short']}: {_why(e)}")
    else:
        job.record["pending"] = None
        job.save()
        job.store.drop_backlog(job.run.org, job.issue_id)
    report.counts[pending["verdict"]] += 1
    if "line" in pending:
        report.lines.append(f"{pending['short']}: {pending['line']}")


def _skip(job: _Job, short: str, report: Report) -> None:
    job.store.drop_backlog(job.run.org, job.issue_id)
    report.skipped.append(f"{short}: no longer eligible")


def _start(job: _Job, verdict: dict, report: Report) -> None:
    """Re-read the issue and, when it is still eligible, save the new attempt."""
    run, issue = job.run, job.read()
    short = sentry_text.short_name(issue, job.issue_id)
    added = job.store.backlog_added(run.org, job.issue_id)
    if not eligible(issue, run.project, added, run.now):
        _skip(job, short, report)
        return
    job.record["pending"] = {
        "attempt": uuid.uuid4().hex[:12], "project": run.project, "short": short,
        "verdict": verdict["verdict"], "duplicate_of": verdict.get("duplicate_of"),
        "reason": " ".join(verdict["reason"].split())[:MAX_REASON], "done": []}
    job.save()
    _complete(job, report)


def _resume_one(job: _Job, report: Report) -> None:
    """No eligibility rule: an archived issue is no longer unresolved while
    its note may still be missing. The project check still applies."""
    if _in_project(job.read(), job.run.project):
        _complete(job, report)
        return
    short = job.pending["short"]
    job.record["pending"] = None
    job.save()
    _skip(job, short, report)


def apply(run: Run, verdict_file: Path, sentry, github, store) -> Report:
    report = Report()
    for verdict in read_verdicts(verdict_file, run.ids):
        issue_id = verdict["id"]
        job = _Job(run, issue_id, sentry, github, store, store.record(run.org, issue_id))
        try:
            # An unfinished attempt is finished first: a new one could post twice.
            if job.pending:
                _resume_one(job, report)
            else:
                _start(job, verdict, report)
        except Exception as e:
            log.warning("sentry %s/%s not applied", run.org, issue_id, exc_info=True)
            report.pending.append(f"{issue_id}: {_why(e)}")
    return report


def resume(run: Run, sentry, github, store) -> Report:
    """Finish what earlier runs of this Sentry project left pending."""
    report = Report()
    for issue_id in store.pending(run.org, run.project):
        job = _Job(run, issue_id, sentry, github, store, store.record(run.org, issue_id))
        try:
            _resume_one(job, report)
        except Exception as e:
            log.warning("sentry %s/%s not resumed", run.org, issue_id, exc_info=True)
            report.pending.append(f"{job.pending['short']}: {_why(e)}")
    return report
