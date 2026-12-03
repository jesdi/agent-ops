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
from pathlib import Path

from dispatcher import sentry_text
from dispatcher.config import Repository
from dispatcher.sentry_client import find_event, find_issue, read_issue
from dispatcher.sentry_store import Pending, Record
from dispatcher.workspace import read_worktree_file

log = logging.getLogger(__name__)

LABELS = ("bug", "sentry-source")
MAX_VERDICTS = 20
MAX_BYTES = 64 * 1024
MAX_REASON = 200
# A record from before Sentry dropped its inbox may list a "review" step done.
STEPS = {"bug": ("file", "note"),
         "duplicate": ("comment", "note"),
         "ignore": ("note", "archive")}


class VerdictError(Exception):
    pass


class Unconfirmed(Exception):
    """A write reported success and a re-read doesn't show it."""


class Remapped(Exception):
    """The attempt's GitHub write belongs to a repository no longer mapped."""


class Waiting(Exception):
    """Its same-cause issue's GitHub issue is not filed yet."""


class Superseded(Exception):
    """The issue changed since its verdict, which no longer applies to it.
    Still unresolved and untracked, it is listed and judged again."""


@dataclass(frozen=True)
class Run:
    """The trusted context of one Sentry project."""
    org: str
    project: str
    repository: Repository
    ids: frozenset[str]   # the prefetched Sentry issue ids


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


TARGETS = {"duplicate_of": int, "same_as": str}


def _check_target(entry: dict) -> None:
    """A duplicate names one target: an issue number of the repository
    (`duplicate_of`) or another Sentry id of its file (`same_as`)."""
    named = [key for key in TARGETS if key in entry]
    wanted = int(entry["verdict"] == "duplicate")
    if len(named) != wanted or any(type(entry[k]) is not TARGETS[k] for k in named):
        raise VerdictError(f"{entry['id']}: a duplicate, and only a duplicate, names"
                           " one issue number or one id of a bug of this file")


def _check_same_cause(entries: list[dict]) -> None:
    """A `same_as` names a `bug` of the same file: so never itself, a chain or
    a cycle."""
    verdicts = {e["id"]: e["verdict"] for e in entries}
    for entry in entries:
        if "same_as" in entry and verdicts.get(entry["same_as"]) != "bug":
            raise VerdictError(f"{entry['id']}: same_as names no bug of this file")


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
    """The whole file or nothing: one bad entry or a missing id rejects it."""
    entries = _entries(Path(path))
    for entry in entries:
        _check(entry, ids)
    if len({e["id"] for e in entries}) != len(entries):
        raise VerdictError("an id is repeated")
    if len(entries) != len(ids):
        raise VerdictError(f"{len(ids) - len(entries)} issues have no verdict")
    _check_same_cause(entries)
    return entries


# -- one issue ----------------------------------------------------------------

def eligible(issue: dict, project: str, record: Record) -> bool:
    """In the project, unresolved, with no attempt pending (for any Sentry
    project: it is finished first, so a new verdict can't post twice), and not
    tracked on GitHub by a completed verdict. What ends an `ignore` is its
    archive: an archived issue is not unresolved until it escalates, and then
    it is judged again."""
    return (_in_project(issue, project) and issue.get("status") == "unresolved"
            and not record.pending and not record.tracked)


def _in_project(issue: dict, project: str) -> bool:
    return (issue.get("project") or {}).get("slug") == project


@dataclass
class _Job:
    run: Run
    issue_id: str
    sentry: object
    github: object
    store: object
    record: Record

    @property
    def pending(self) -> Pending:
        assert self.record.pending
        return self.record.pending

    @property
    def repo(self) -> str:
        """The repository mapped now."""
        return self.run.repository.repo

    def read(self) -> dict:
        """The issue, while it is still in the run's Sentry project: every
        Sentry write follows such a read."""
        issue = read_issue(self.sentry, self.run.org, self.issue_id)
        if not _in_project(issue, self.run.project):
            raise Superseded("moved to another Sentry project")
        return issue

    def save(self) -> None:
        self.store.save(self.run.org, self.issue_id, self.record)

    def close(self) -> None:
        """End the attempt, if there is one; `filed` and `duplicate` stay.
        A comment the attempt posted is recorded in the same save."""
        if self.record.pending:
            if self.pending.outcome == "duplicate":
                self.record.duplicate = self.link
            self.record.pending = None
            self.save()

    @property
    def link(self) -> str:
        """The GitHub issue a finished GitHub step filed, found or commented on."""
        if self.pending.verdict == "duplicate":
            return _url(self.pending.repo, self.pending.duplicate_of)
        return _url(self.record.filed_repo, self.record.filed)

    @property
    def tag(self) -> str:
        return f"agent-ops attempt {self.pending.attempt}"


def _url(repo: str, number: int | None) -> str:
    return f"https://github.com/{repo}/issues/{number}"


def _escalating(issue: dict) -> bool:
    return issue.get("substatus") == "escalating"


def _came_back(pending: Pending, issue: dict) -> bool:
    """It escalated since it was judged. Once an archive was sent, escalating
    means it came back, even if it already escalated when judged: nothing
    else tells a second escalation from the first."""
    return _escalating(issue) and (pending.archiving or not pending.escalating)


def _is_archived(issue: dict) -> bool:
    return (issue.get("status"), issue.get("substatus")) == (
        "ignored", "archived_until_escalating")


def _read_current(job: _Job) -> dict:
    """The issue, while the verdict still applies to it. Read before a write
    that would hide what Sentry or a person did since. An archive that landed
    and was undone looks like one that never landed, except for `_came_back`."""
    issue = job.read()
    if _came_back(job.pending, issue):
        raise Superseded("it escalated after its verdict")
    if (job.pending.verdict == "ignore" and issue.get("status") != "unresolved"
            and not _is_archived(issue)):
        raise Superseded("no longer unresolved")
    return issue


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


def _same_repo(job: _Job) -> None:
    if job.pending.repo != job.repo:
        raise Remapped(f"its GitHub write is for {job.pending.repo},"
                       f" and {job.run.project} now maps to {job.repo}")


def _by_number(job: _Job) -> dict[int, dict]:
    """The issues of the attempt's repository. Every GitHub write of an attempt
    comes after this, so none goes to a repository it was not judged for."""
    _same_repo(job)
    return {i["number"]: i for i in job.github.repo_issues(job.repo)}


def _unresolved(job: _Job) -> dict:
    """The issue, before a first GitHub write about it: every verdict is
    saved before the run's first write, and it may be resolved since."""
    issue = job.read()
    if issue.get("status") != "unresolved":
        raise Superseded("no longer unresolved")
    return issue


def _create(job: _Job) -> int:
    """File it while it is unresolved, with its same-cause issues still in
    the project."""
    issue = _unresolved(job)
    event = find_event(job.sentry, job.run.org, job.issue_id)
    group = [found for member in job.pending.group
             if _in_project(found := find_issue(job.sentry, job.run.org, member),
                            job.run.project)]
    body = sentry_text.issue_body(job.run.org, job.issue_id, issue, event,
                                  job.pending.reason, group)
    return job.github.create_issue(
        job.repo, sentry_text.title(issue, event, job.pending.short), body, labels=LABELS)


def _fetch(job: _Job, issues: dict[int, dict], number: int) -> dict | None:
    """The issue, from the listing or, as a listing can lag, by number."""
    return issues.get(number) or job.github.repo_issue(job.repo, number)


def _confirmed_create(job: _Job, issues: dict[int, dict]) -> int:
    """File the issue, or take up the one this attempt already created, and
    return its number once a re-read shows it with its labels and marker. The
    number is saved first, and created again only once GitHub says no such
    issue exists."""
    number = job.pending.created
    issue = None if number is None else _fetch(job, issues, number)
    if issue is None:
        number = job.pending.created = _create(job)
        job.save()
        issue = _fetch(job, _by_number(job), number)
    if issue is None:
        raise Unconfirmed(f"{_url(job.repo, number)} is not there")
    if not (_has_labels(issue, *LABELS) and _carries_marker(job, issue)):
        raise Unconfirmed(f"{_url(job.repo, number)} is there without its labels and marker")
    return number


def _earlier_filing(job: _Job, issues: dict[int, dict]) -> int | None:
    """The number an earlier attempt filed. An unconfirmed create of this one
    is not such proof."""
    if job.record.filed or job.pending.created in issues:
        return job.record.filed
    return _marked(job, list(issues.values()))


def _file(job: _Job) -> None:
    """Find or create the GitHub issue of this Sentry issue."""
    record, pending = job.record, job.pending
    if record.filed and record.filed_repo != job.repo:
        # Filed before the project was mapped elsewhere: linked, never filed
        # again. That repository may be out of reach, so its state isn't read.
        pending.outcome = "already filed"
        return
    issues = _by_number(job)   # a failure files nothing
    number = _earlier_filing(job, issues)
    if number:
        pending.outcome = "already filed"
        pending.closed = issues.get(number, {}).get("state") == "CLOSED"
    else:
        number = _confirmed_create(job, issues)
        pending.outcome = "filed"
    record.filed, record.filed_repo = number, job.repo


def _commented(job: _Job, number: int) -> bool:
    return any(job.tag in body for body in job.github.comments(job.repo, number))


def _post_comment(job: _Job, number: int) -> None:
    job.github.comment(job.run.repository, number,
                       f"Sentry reports this again.\n\n{sentry_text.facts(_unresolved(job))}"
                       f"\n\n<!-- {job.tag} -->")
    if not _commented(job, number):
        raise Unconfirmed(f"the comment on #{number} is not there")


def _commented_on_target(job: _Job, number: int) -> bool:
    """True once the comment is on issue `number`; False when that is not an
    open issue to comment on. A comment already there counts even if the
    issue closed since."""
    issue = _by_number(job).get(number)   # lists no PRs
    if issue is None:
        return False
    if _commented(job, number):
        return True
    if issue["state"] != "OPEN":
        return False
    _post_comment(job, number)
    return True


def _same_cause_issue(job: _Job) -> int:
    """The GitHub issue its same-cause issue's verdict filed."""
    other = job.store.record(job.run.org, job.pending.same_as)
    if other.filed and other.filed_repo == job.pending.repo:
        return other.filed
    if other.pending:
        raise Waiting(f"{other.pending.short} is not filed yet")
    raise Superseded("its same-cause issue was not filed")


def _listed(job: _Job, number: int) -> bool:
    """The group's issue lists it: the group filed it. One filed earlier,
    and found by its marker, may not. Quoted text can't start a line with
    `- `: its lines start with `| `."""
    _same_repo(job)
    issue = job.github.repo_issue(job.repo, number) or {}
    entry = f"- {job.pending.short}: "
    return any(line.startswith(entry) for line in (issue.get("body") or "").splitlines())


def _comment(job: _Job) -> None:
    """Comment on the duplicate target; without one the verdict becomes `bug`.
    A same-cause issue is linked to its group's issue even when that is
    closed, so the group never files more than one; one the issue does not
    list is commented on, when it is open."""
    pending = job.pending
    if pending.same_as:
        pending.duplicate_of = _same_cause_issue(job)
        if not _listed(job, pending.duplicate_of):
            _commented_on_target(job, pending.duplicate_of)
        pending.outcome = "duplicate"
        return
    assert pending.duplicate_of is not None   # _check_target
    if _commented_on_target(job, pending.duplicate_of):
        pending.outcome = "duplicate"
    else:
        pending.verdict, pending.downgraded = "bug", True


def _noted(job: _Job) -> bool:
    return any(job.tag in note["data"]["text"]
               for note in job.sentry.notes(job.run.org, job.issue_id))


def _note_text(job: _Job) -> str:
    if job.pending.verdict == "ignore":
        return f"Archived by agent-ops: {job.pending.reason}"
    return f"Tracked on GitHub: {job.link}"


def _note(job: _Job) -> None:
    if _noted(job):
        return
    if job.pending.verdict == "ignore":
        _read_current(job)   # no "Archived" note without its archive
    else:
        job.read()
    job.sentry.add_note(job.run.org, job.issue_id, f"{_note_text(job)}\n({job.tag})")
    if not _noted(job):
        raise Unconfirmed("the note is not there")


def _archive(job: _Job) -> None:
    if _is_archived(_read_current(job)):
        return
    job.pending.archiving = True
    job.save()
    job.sentry.archive(job.run.org, job.issue_id)
    if not _is_archived(job.read()):
        raise Unconfirmed("not archived until escalating")


_STEP = {"file": _file, "comment": _comment, "note": _note, "archive": _archive}


def _next_step(pending: Pending) -> str | None:
    return next((s for s in STEPS[pending.verdict] if s not in pending.done), None)


def _finish(job: _Job) -> None:
    while step := _next_step(job.pending):
        _STEP[step](job)
        job.pending.done.append(step)
        job.save()


def why(error: Exception) -> str:
    """A failure as the report may show it: a subprocess error prints its argv,
    which carries the whole issue body."""
    if isinstance(error, subprocess.SubprocessError):
        return f"gh failed ({type(error).__name__})"
    return str(error)[:MAX_REASON]


def _line(job: _Job) -> str:
    """The report line of the attempt's outcome."""
    pending = job.pending
    preposition = {"already filed": " as", "duplicate": " of"}.get(pending.outcome, "")
    line = f"{pending.short}: {pending.outcome}{preposition} {job.link}"
    if pending.closed:
        line += " (closed)"
    if pending.downgraded:
        line += (f" (downgrade: duplicate target #{pending.duplicate_of}"
                 f" is not an open issue)")
    return line


def _account(job: _Job, report: Report) -> None:
    report.counts[job.pending.verdict] += 1
    if job.pending.outcome:
        report.lines.append(_line(job))


def _complete(job: _Job, report: Report) -> None:
    """Run the pending record's missing steps and account for it."""
    short = job.pending.short
    try:
        _finish(job)
    except Superseded as e:
        if job.pending.outcome:   # its GitHub step still happened
            _account(job, report)
        _skip(job, f"{short}: {e}", report)
    except Exception as e:  # one issue never stops the others
        log.warning("sentry %s/%s left pending", job.run.org, job.issue_id, exc_info=True)
        report.pending.append(f"{short}: {why(e)}")
        _account(job, report)
    else:
        _account(job, report)
        job.close()


def _skip(job: _Job, line: str, report: Report) -> None:
    """End the attempt, if any. One still eligible is listed, and so judged,
    again."""
    job.close()
    report.skipped.append(line)


def _start(job: _Job, verdict: dict, group: list[str], report: Report) -> bool:
    """Re-read the issue and, when it is still eligible, save the new attempt."""
    run = job.run
    issue = find_issue(job.sentry, run.org, job.issue_id)
    short = sentry_text.short_name(issue, job.issue_id)
    if not eligible(issue, run.project, job.record):
        _skip(job, f"{short}: no longer eligible", report)
        return False
    job.record.pending = Pending(
        attempt=uuid.uuid4().hex[:12], project=run.project, repo=job.repo, short=short,
        verdict=verdict["verdict"], duplicate_of=verdict.get("duplicate_of"),
        same_as=verdict.get("same_as", ""), group=group,
        reason=" ".join(verdict["reason"].split())[:MAX_REASON],
        escalating=_escalating(issue))
    job.save()
    return True


def _resume_one(job: _Job, report: Report) -> None:
    """No eligibility rule: an archived issue is no longer unresolved while
    its note may still be missing. The project check still applies, and the
    steps check that the issue did not change since its verdict."""
    issue = find_issue(job.sentry, job.run.org, job.issue_id)
    if _in_project(issue, job.run.project):
        _complete(job, report)
    else:
        _skip(job, f"{job.pending.short}: no longer eligible", report)


def _first_filed(jobs: list) -> list:
    """Each same-cause issue after the bugs, whose GitHub issue it links."""
    return sorted(jobs, key=lambda job_and_step: bool(job_and_step[0].pending.same_as))


def _finish_all(jobs: list, report: Report) -> None:
    for job, step in _first_filed(jobs):
        short = job.pending.short   # a failed save after `close` leaves none
        try:
            step(job, report)
        except Exception as e:
            log.warning("sentry %s/%s left pending", job.run.org, job.issue_id,
                        exc_info=True)
            report.pending.append(f"{short}: {why(e)}")


def apply(run: Run, verdict_file: Path, sentry, github, store) -> Report:
    """Every verdict is saved as an attempt before the first write, so a run
    stopped after filing a group's issue resumes its same-cause issues too.
    Those are saved before their bug: a run stopped in between leaves them
    pending, so they are not judged again before the bug is, and resume
    drops them, as their bug was not filed."""
    report, jobs, staged = Report(), [], set()
    verdicts = sorted(read_verdicts(verdict_file, run.ids), key=lambda v: "same_as" not in v)
    for verdict in verdicts:
        issue_id = verdict["id"]
        job = _Job(run, issue_id, sentry, github, store, store.record(run.org, issue_id))
        try:
            step = _stage(job, verdict, _group(verdicts, issue_id, staged), report)
        except Exception as e:
            log.warning("sentry %s/%s not applied", run.org, issue_id, exc_info=True)
            report.pending.append(f"{issue_id}: {why(e)}")
            continue
        if step:
            jobs.append((job, step))
            staged.add(issue_id)
    _finish_all(jobs, report)
    return report


def _group(verdicts: list[dict], issue_id: str, staged: set[str]) -> list[str]:
    """The same-cause issues of a bug whose attempts are saved."""
    return [v["id"] for v in verdicts if v.get("same_as") == issue_id and v["id"] in staged]


def _stage(job: _Job, verdict: dict, group: list[str], report: Report):
    """The step that finishes the issue's attempt; None for no attempt."""
    # An unfinished attempt is finished first: a new one could post twice.
    if job.record.pending:
        return _resume_one
    return _complete if _start(job, verdict, group, report) else None


def resume(run: Run, sentry, github, store) -> Report:
    """Finish what earlier runs of this Sentry project left pending."""
    report = Report()
    _finish_all([(_Job(run, issue_id, sentry, github, store,
                       store.record(run.org, issue_id)), _resume_one)
                 for issue_id in store.pending(run.org, run.project)], report)
    return report
