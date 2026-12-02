"""Harness of the ticket 07 acceptance tests: ticket 06's box (a claimed `#655` in stage
`reproduce` over real Git), with a GitHub fake that also models the issue's board state.

Interface defined here (GitHub client methods ticket 07 adds):

* `close_not_planned(repository, issue)`: closes the issue as not planned and posts no
  comment. It sets `issue_states[(repo, issue)]` to "CLOSED".
* the card moves to Wont do with the existing `set_status(repository, issue, "Wont do")`.
* a refused re-arm is reported to the operator through the notifier.
"""
from dataclasses import replace as dc_replace

from dispatcher.github import Candidate
from dispatcher.state import save
from dispatcher.status import Status
from tests import reproduce_outcome_box as base
from tests.reproduce_outcome_box import ISSUE, RBox, git

ATTEMPTS = ("ATTEMPT-ONE tried Safari 15: no crash\n"
            "ATTEMPT-TWO tried a holding without a quote: no crash\n")


class FGH(base.RGH):
    """RGH, a board the operator can change, and the two new write steps."""

    def __init__(self, box, cands):
        super().__init__(box, cands)
        self.open, self.board_status, self.stale = True, "Ready", None

    def candidates(self, repositories):
        """What the board ranks: open, Ready cards only. `stale` is a ranking read before
        the pass finished the task: the labels it showed then."""
        found = super().candidates(repositories)
        if self.stale is not None:     # read before the pass closed the card: still ranked
            return [dc_replace(c, labels=tuple(sorted(self.stale))) for c in found]
        if not self.open or self.board_status != "Ready":
            return []
        return found

    def repo_issue(self, repo, number):
        """GitHubClient.repo_issue: the issue read by number, whatever its board status."""
        if number not in self.labels:
            return None
        return {"number": number, "state": "OPEN" if self.open else "CLOSED", "body": "",
                "labels": sorted(self.labels[number])}

    def add_label(self, repository, issue, label):
        self.box.faults.hit("pre-label")       # the addition never happened
        super().add_label(repository, issue, label)

    def remove_label(self, repository, issue, label):
        self.box.faults.hit("pre-unlabel")     # the write never happened
        super().remove_label(repository, issue, label)
        self.box.faults.hit("unlabel")         # the opposite label is gone, the new one is not on

    def claim(self, repository, cand):
        self.board_status = "In progress"
        super().claim(repository, cand)

    def close_not_planned(self, repository, issue):
        self._write("close-np", issue)
        self.open = False
        self.issue_states[(repository.repo, issue)] = "CLOSED"
        self.box.faults.hit("close")

    def set_status(self, repository, issue, status):
        self._write("status", issue, status)
        self.board_status = status
        super().set_status(repository, issue, status)
        self.box.faults.hit("status")

    def writes_of(self, kind, issue=ISSUE):
        return [w for w in self.writes if w[0] == kind and w[1] == issue]


class FBox(RBox):
    def __init__(self, tmp_path, monkeypatch, **kw):
        monkeypatch.setattr(base, "RGH", FGH)
        super().__init__(tmp_path, monkeypatch, **kw)

    def register_artifact(self):
        (self.wt / "notes.txt").write_text("SESSION-NOTES")
        (self.wt / ".agent" / "artifacts.json").write_text(
            '[{"id": "notes", "name": "Notes", "path": "notes.txt"}]')

    def finish(self):
        """The session reports `not-reproduced` and the dispatcher finishes the task."""
        self.report(outcome="not-reproduced", comment=ATTEMPTS)
        self.run()
        kind = self.task(ISSUE).status.kind.value
        assert kind == "done", f"the finished task is {kind}, not done"

    def remove_checkout(self):
        """What a finished task's teardown does; used to build crash points."""
        git(self.clone, "worktree", "remove", "--force", str(self.wt))
        git(self.clone, "branch", "-D", f"agent/task-{ISSUE}")

    def restore_checkout(self):
        """A teardown that failed: the worktree and its branch are still there."""
        git(self.clone, "worktree", "add", "-b", f"agent/task-{ISSUE}", str(self.wt), "main")

    def operator_rearms(self, *, reopen=True, unlabel=True, ready=True, auto=True):
        if reopen:
            self.gh.open = True
        if unlabel:
            self.labels().discard("not-reproduced")
        if ready:
            self.gh.board_status = "Ready"
        if auto:
            self.labels().add("auto")


def fbox(tmp_path, monkeypatch, **kw):
    return FBox(tmp_path, monkeypatch, **kw)
