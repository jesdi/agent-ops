"""The outcome of a `reproduce` session: checked, saved, then published.

`<state_dir>/reproductions/<task_key>.json` is `{attempt, outcome, comment, done}`,
written before the first GitHub write. A crash, or a failed step, finishes the saved
outcome and never runs `reproduce` again: `done` names the steps already taken, and the
comment carries a marker of its attempt, so a crash between the post and the record
cannot post it twice. A record of another attempt is never read."""
from __future__ import annotations

import json
from dataclasses import dataclass, replace
from pathlib import Path

from dispatcher.state import StageSignal, TaskState, task_key, write_json_atomic
from dispatcher.workspace import read_worktree_file

REPRODUCED, NOT_REPRODUCED = "reproduced", "not-reproduced"
OUTCOMES = (REPRODUCED, NOT_REPRODUCED)
COMMENT_FILE = "reproduction.md"
MAX_COMMENT_BYTES = 60_000   # under GitHub's comment limit


@dataclass(frozen=True)
class Reproduction:
    """A reproduce report as the dispatcher reads it: `reason` says what is wrong
    with one that is not `ok`; otherwise the outcome and the checked comment."""
    ok: bool
    reason: str = ""
    outcome: str = ""
    comment: str = ""


def _bad(reason: str) -> Reproduction:
    return Reproduction(False, reason)


def _path(state_dir: str | Path, task: TaskState) -> Path:
    return Path(state_dir) / "reproductions" / f"{task_key(task.repository, task.issue)}.json"


def load(state_dir: str | Path, task: TaskState) -> dict | None:
    """The saved outcome of this attempt; None for none, an unreadable file or
    another attempt's."""
    try:
        record = json.loads(_path(state_dir, task).read_text())
    except (OSError, ValueError):
        return None
    ok = (isinstance(record, dict) and task.attempt and record.get("attempt") == task.attempt
          and record.get("outcome") in OUTCOMES and isinstance(record.get("comment"), str)
          and isinstance(record.get("done"), list))
    return record if ok else None


def discard(state_dir: str | Path, task: TaskState) -> None:
    """Delete the task's saved outcome, whatever attempt it names."""
    _path(state_dir, task).unlink(missing_ok=True)


def _save(state_dir: str | Path, task: TaskState, record: dict) -> None:
    path = _path(state_dir, task)
    path.parent.mkdir(parents=True, exist_ok=True)
    write_json_atomic(path, record)


def read(state_dir: str | Path, task: TaskState,
         signal: StageSignal | None) -> Reproduction | None:
    """What the task's reproduce stage reported: the saved outcome when there is
    one (the bytes checked then are the ones published), else the `done` report in
    the worktree, checked. None: nothing reported."""
    record = load(state_dir, task)
    if record is not None:
        return Reproduction(True, outcome=record["outcome"], comment=record["comment"])
    if signal is None or signal.status != "done":
        return None
    return check(task, signal)


def check(task: TaskState, signal: StageSignal) -> Reproduction:
    """A `done` report of the reproduce stage: its stage and outcome, and the one
    comment file `.agent/reproduction.md` (never the signal's `artifact`), a
    regular file under real directories, not blank, not oversized."""
    if signal.stage != "reproduce":
        return _bad(f'stage.json names stage {signal.stage!r}; it must be "reproduce"')
    if signal.outcome not in OUTCOMES:
        return _bad(f'stage.json "outcome" is {signal.outcome!r}; '
                    f'it must be "reproduced" or "not-reproduced"')
    raw = read_worktree_file(task.worktree, ".agent", COMMENT_FILE, MAX_COMMENT_BYTES)
    try:
        comment = raw.decode() if raw is not None else ""
    except UnicodeDecodeError:
        comment = ""
    if not comment.strip():
        return _bad(f".agent/{COMMENT_FILE} must be a regular, non-empty UTF-8 file of at "
                    f"most {MAX_COMMENT_BYTES} bytes; it is missing, empty, too large or "
                    f"not a regular file")
    return Reproduction(True, outcome=signal.outcome, comment=comment)


def save_outcome(state_dir: str | Path, task: TaskState, found: Reproduction) -> None:
    """Save the checked outcome before anything is published; a saved one of this
    attempt stays as it is."""
    if load(state_dir, task) is None:
        _save(state_dir, task, {"attempt": task.attempt, "outcome": found.outcome,
                                "comment": found.comment, "done": []})


def marker(task: TaskState) -> str:
    return f"<!-- agent-ops:reproduce:{task.attempt} -->"


def publish(github, state_dir: str | Path, repository, task: TaskState) -> TaskState:
    """The saved outcome's comment and label on the issue, each step once; the
    task with its labels as published. The opposite label goes first, so the
    two are never both on the issue."""
    record = load(state_dir, task)
    outcome = record["outcome"]

    def finish(step: str) -> None:
        record["done"].append(step)
        _save(state_dir, task, record)

    if "comment" not in record["done"]:
        if github.find_comment(repository, task.issue, marker(task)) is None:
            github.comment(repository, task.issue, f"{record['comment'].rstrip()}\n\n{marker(task)}")
        finish("comment")
    others = [o for o in OUTCOMES if o != outcome]
    if "label" not in record["done"]:
        # Both writes repeat until the step is recorded, so a failure or death before,
        # between or after them is redone; the issue's current labels say whether the
        # add already happened, so it is never made twice.
        for other in others:
            github.remove_label(repository, task.issue, other)
        issue = github.repo_issue(repository.repo, task.issue)
        if issue is None or outcome not in issue["labels"]:
            github.add_label(repository, task.issue, outcome)
        finish("label")
    labels = tuple(x for x in task.labels if x not in others and x != outcome)
    return replace(task, labels=(*labels, outcome))
