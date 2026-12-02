"""Ticket 07 acceptance (spec R14, R16): a `not-reproduced` outcome finishes the task
and closes the issue, and the operator can re-arm it.

Black-box through `main.run_pass` (the finish is driven by `.agent/stage.json`; the claim
round of the same pass is the re-arm), over real Git and the GitHub fake of
tests/reproduce_finish_box.py. A crash is a `BaseException` out of the pass after an
action; the next pass is the restarted dispatcher.

Interface defined here: see tests/reproduce_finish_box.py (`close_not_planned`).
"""
import json
import re
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from dispatcher import eventlog, intents, state, workspace
from dispatcher.state import NO_SLOT, Stage, save
from dispatcher.status import HumanReason, Kind, Status
from tests.dispatchfakes import record_session
from tests.reproduce_finish_box import ATTEMPTS, fbox
from tests.reproduce_outcome_box import ISSUE, STEPS, git
from tests.statuses import DONE
from web import read_model

ROOT = Path(__file__).resolve().parent.parent


def branches(b):
    return git(b.clone, "branch", "--list", f"agent/task-{ISSUE}")


# --- 1 -----------------------------------------------------------------------------------

def test_a_not_reproduced_report_comments_labels_closes_as_not_planned_and_ends_done(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.run()
    bodies = [t for i, t in b.gh.comments if i == ISSUE]       # no cancel comment, no other
    assert len(bodies) == 1, f"{len(bodies)} comments on the issue, expected the one outcome"
    [body] = bodies
    assert "ATTEMPT-ONE" in body and "ATTEMPT-TWO" in body
    assert "not-reproduced" in b.labels() and "reproduced" not in b.labels()
    assert b.gh.writes_of("close-np") == [("close-np", ISSUE)]
    assert b.gh.canceled == [] and b.gh.issue_states[("jesdi/portfolio_eval", ISSUE)] == "CLOSED"
    assert (ISSUE, "Wont do") in b.gh.statused
    task = b.task(ISSUE)
    assert task.status.kind is Kind.DONE
    b.run()
    assert len([1 for i, _ in b.gh.comments if i == ISSUE]) == 1
    assert b.sessions.stages() == ["reproduce"]


# --- 2 -----------------------------------------------------------------------------------

def test_an_old_reproduced_label_is_removed_before_not_reproduced_is_added(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.labels().add("reproduced")
    b.finish()
    assert "not-reproduced" in b.labels() and "reproduced" not in b.labels()
    kinds = [w[:1] + w[2:] for w in b.gh.writes if w[0].startswith("label")]
    assert kinds.index(("label-", "reproduced")) < kinds.index(("label+", "not-reproduced"))


# --- 3 -----------------------------------------------------------------------------------

def test_the_session_ends_and_artifacts_are_collected_before_the_checkout_goes(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.register_artifact()
    b.finish()
    assert b.gh.snapshots["comment"]["ended"]
    archived = state.archive_root(b.cfg.state_dir, "portfolio_eval", ISSUE) / "content" / "notes"
    assert archived.read_text() == "SESSION-NOTES"
    assert not b.wt.exists() and branches(b) == ""
    assert "task-%d" % ISSUE not in git(b.clone, "worktree", "list")
    assert b.gh.deleted_branches == []                  # no remote branch was ever pushed


def test_the_finished_task_has_terminal_at_no_done_at_and_an_ended_timeline(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.finish()
    task = b.task(ISSUE)
    assert task.terminal_at and task.done_at == ""
    events = eventlog.read_tail(b.cfg.state_dir)
    later = datetime.now(timezone.utc) + timedelta(hours=1)
    timeline = read_model.stage_timeline(events, "portfolio_eval", ISSUE, now=later)
    assert [e for e in timeline if e.ongoing] == []     # nothing is still running
    assert read_model.median_cycle_seconds(events) is None


# --- 4 -----------------------------------------------------------------------------------

@pytest.mark.parametrize("error", [False, True], ids=["process-dies", "action-fails"])
@pytest.mark.parametrize("point", ["end", "comment", "pre-unlabel", "unlabel", "pre-label", "label", "close", "status"])
def test_a_crash_after_any_step_does_only_the_missing_steps(tmp_path, monkeypatch, point, error):
    b = fbox(tmp_path, monkeypatch)
    b.register_artifact()
    b.labels().add("reproduced")
    # An In progress card is absent from ranking, but recovery can still read the
    # issue's current labels by number (GitHubClient.repo_issue's public contract).
    # Both pre-label and post-label crashes must recover with a single addition.
    repo = b.cfg.repositories[0].repo
    assert b.gh.candidates(b.cfg.repositories) == []
    assert b.gh.repo_issue(repo, ISSUE) == {
        "number": ISSUE, "state": "OPEN", "body": "",
        "labels": sorted(b.labels()),
    }
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.faults.point, b.faults.error = point, error
    b.passes()
    assert "reproduced" not in b.labels()
    assert len([1 for i, t in b.gh.comments if i == ISSUE and "ATTEMPT-ONE" in t]) == 1
    assert len(b.gh.writes_of("label+")) == 1 and "not-reproduced" in b.labels()
    assert len(b.gh.writes_of("close-np")) == 1
    assert b.gh.statused[-1] == (ISSUE, "Wont do")
    assert b.task(ISSUE).status.kind is Kind.DONE and not b.wt.exists() and branches(b) == ""
    assert b.sessions.stages() == ["reproduce"]
    assert [x for x in b.sessions.of(ISSUE) if x["kind"] == "resume"] == []
    assert b.gh.repo_issue(repo, ISSUE) == {
        "number": ISSUE, "state": "CLOSED", "body": "",
        "labels": sorted(b.labels()),
    }


def test_a_crash_after_the_teardown_still_ends_the_task_as_done(tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.faults.point, b.faults.then = "status", b.remove_checkout
    b.passes()
    assert b.task(ISSUE).status.kind is Kind.DONE
    assert len(b.gh.writes_of("close-np")) == 1
    assert len([1 for i, t in b.gh.comments if i == ISSUE and "ATTEMPT-ONE" in t]) == 1
    assert b.sessions.stages() == ["reproduce"]


def test_a_failed_task_ranked_again_finishes_the_saved_outcome_without_reproducing(
        tmp_path, monkeypatch):
    from dispatcher.status import FailReason
    b = fbox(tmp_path, monkeypatch)
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.faults.point = "label"                            # died before the issue was closed
    b.passes(1)
    b.sessions.alive_set.clear()
    save(b.cfg.state_dir, replace(b.task(ISSUE), status=Status(
        Kind.FAILED, reason=FailReason.TASK_CRASH)))
    b.passes(3)
    assert len([1 for i, t in b.gh.comments if i == ISSUE and "ATTEMPT-ONE" in t]) == 1
    assert b.task(ISSUE).status.kind is Kind.DONE and not b.gh.open
    assert b.sessions.stages() == ["reproduce"]
    assert [x for x in b.sessions.of(ISSUE) if x["kind"] == "resume"] == []


# --- 5 -----------------------------------------------------------------------------------

def test_a_task_parked_with_a_saved_not_reproduced_outcome_finishes_when_resumed(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.sessions.alive_set.clear()
    record_session(b.cfg, "reproduce", ISSUE)
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.record_path().parent.mkdir(parents=True, exist_ok=True)
    b.record_path().write_text(json.dumps({
        "attempt": b.task(ISSUE).attempt, "outcome": "not-reproduced",
        "comment": ATTEMPTS, "done": []}))
    save(b.cfg.state_dir, replace(b.task(ISSUE), status=Status(
        Kind.PARKED_HUMAN, reason=HumanReason.OPERATOR, note="finish by hand")))
    intents.write_intent(b.cfg.state_dir, "resume", "portfolio_eval", ISSUE, {}, "op", 1)
    b.run()
    assert b.task(ISSUE).status.kind is Kind.DONE and not b.gh.open
    assert len([1 for i, t in b.gh.comments if i == ISSUE and "ATTEMPT-ONE" in t]) == 1
    assert "not-reproduced" in b.labels()
    assert len(b.sessions.of(ISSUE)) == 1               # the claim's launch only: no new session


# --- 6 -----------------------------------------------------------------------------------

def test_the_operator_re_arms_a_finished_issue_and_the_next_claim_reproduces_again(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.finish()
    old = b.task(ISSUE).attempt
    assert b.record() is not None
    b.run()
    assert b.sessions.stages() == ["reproduce"]         # closed: nothing is claimed
    b.operator_rearms()
    b.run()
    task = b.task(ISSUE)
    assert task.stage.value == "reproduce" and task.status.kind is Kind.RUNNING
    assert task.attempt and task.attempt != old
    assert b.sessions.stages() == ["reproduce", "reproduce"]
    assert b.record() is None and b.wt.is_dir()         # clean: no record, a fresh checkout
    b.report(outcome="reproduced", comment=STEPS)
    b.run()
    assert len(b.gh.outcome_comments()) == 1            # the new outcome has its own comment
    assert len([1 for i, t in b.gh.comments if i == ISSUE and "ATTEMPT-ONE" in t]) == 1
    assert "reproduced" in b.labels() and b.task(ISSUE).stage.value == "spec"


def test_a_card_moved_to_ready_and_refused_before_the_label_is_removed_is_claimed_after(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.finish()
    b.operator_rearms(unlabel=False)                    # reopened, Ready, `auto`, label on
    b.run()
    b.run()
    assert b.sessions.stages() == ["reproduce"] and b.task(ISSUE).status.kind is Kind.DONE
    b.operator_rearms()                                 # now the label is removed
    b.run()
    assert b.sessions.stages() == ["reproduce", "reproduce"]
    assert b.task(ISSUE).status.kind is Kind.RUNNING


# --- 7 -----------------------------------------------------------------------------------

def _label_on(b):
    b.operator_rearms(unlabel=False)


def _no_sentry_source(b):
    b.operator_rearms()
    b.labels().discard("sentry-source")


def _not_closed(b):
    b.operator_rearms(reopen=False)


def _not_ready(b):
    b.operator_rearms(ready=False)


def _no_auto(b):
    b.operator_rearms(auto=False)
    b.labels().discard("auto")


def _another_stage(b):
    save(b.cfg.state_dir, replace(b.task(ISSUE), stage=Stage.PR_OPEN, status=DONE))
    b.operator_rearms()


def _fix(b):
    """Every condition of a re-arm at once, so each case proves it is the one that blocks."""
    save(b.cfg.state_dir, replace(b.task(ISSUE), stage=Stage.REPRODUCE))
    b.labels().add("sentry-source")
    b.operator_rearms()


@pytest.mark.parametrize("case", [_label_on, _no_sentry_source, _not_closed, _not_ready,
                                  _no_auto, _another_stage], ids=lambda f: f.__name__[1:])
def test_none_of_these_re_arm_a_done_task(tmp_path, monkeypatch, case):
    b = fbox(tmp_path, monkeypatch)
    b.finish()
    attempt = b.task(ISSUE).attempt
    case(b)
    b.run()
    b.run()
    assert b.sessions.stages() == ["reproduce"]
    assert b.task(ISSUE).attempt == attempt and b.task(ISSUE).status.kind is Kind.DONE
    _fix(b)
    b.run()                                              # the one condition fixed: re-armed
    assert b.sessions.stages() == ["reproduce", "reproduce"]
    assert b.task(ISSUE).attempt != attempt


def test_a_task_that_ended_in_this_pass_is_not_re_armed_by_a_ranking_read_before_it(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.gh.stale = {"bug", "sentry-source", "auto"}       # a ranking that predates the label
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.run()
    assert b.sessions.stages() == ["reproduce"]
    assert b.task(ISSUE).status.kind is Kind.DONE


def test_a_live_task_is_never_replaced(tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    attempt = b.task(ISSUE).attempt
    b.operator_rearms()
    b.run()
    b.run()
    assert b.task(ISSUE).attempt == attempt and b.task(ISSUE).status.kind is Kind.RUNNING
    assert b.sessions.stages() == ["reproduce"]
    b.report(outcome="not-reproduced", comment=ATTEMPTS)  # it ends; only then can it be re-armed
    b.run()
    assert b.task(ISSUE).status.kind is Kind.DONE
    b.operator_rearms()
    b.run()
    assert b.task(ISSUE).attempt != attempt and b.sessions.stages() == ["reproduce", "reproduce"]


# --- 8 -----------------------------------------------------------------------------------

@pytest.mark.parametrize("left", ["worktree-and-branch", "branch-only"])
def test_a_re_arm_with_the_old_checkout_still_there_is_refused_reported_and_not_quarantined(
        tmp_path, monkeypatch, left):
    b = fbox(tmp_path, monkeypatch)
    b.finish()
    if left == "worktree-and-branch":
        b.restore_checkout()
    else:
        git(b.clone, "branch", f"agent/task-{ISSUE}", "main")
    old = b.task(ISSUE)
    b.notifier.sent.clear()
    b.operator_rearms()
    b.run()
    assert b.sessions.stages() == ["reproduce"]
    assert b.task(ISSUE) == old                          # nothing of the old task was touched
    assert b.notifier_sent()                             # reported
    assert b.gh.blocked_by == []
    assert not list((Path(b.cfg.state_dir) / "quarantine").glob("*"))
    if left == "worktree-and-branch":
        git(b.clone, "worktree", "remove", "--force", str(b.wt))
    git(b.clone, "branch", "-D", f"agent/task-{ISSUE}")
    b.run()                                              # both are gone: the claim goes ahead
    assert b.sessions.stages() == ["reproduce", "reproduce"]
    assert b.task(ISSUE).attempt != old.attempt and b.task(ISSUE).status.kind is Kind.RUNNING
    assert b.record() is None


def test_the_old_record_and_rejection_marker_are_gone_once_the_claim_goes_ahead(
        tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    b.finish()
    b.operator_rearms(unlabel=False)
    b.run()                                              # refused: the rejection is remembered
    b.operator_rearms()
    b.run()
    b.report(outcome="not-reproduced", comment="SECOND-RUN-ATTEMPT\n")
    b.run()
    assert [t for i, t in b.gh.comments if "SECOND-RUN-ATTEMPT" in t] != []
    assert b.task(ISSUE).status.kind is Kind.DONE
    assert b.record()["comment"] == "SECOND-RUN-ATTEMPT\n"


# --- 9 -----------------------------------------------------------------------------------

@pytest.mark.parametrize("name", ["README.md", "CONTEXT.md"])
def test_the_docs_explain_how_to_re_arm(tmp_path, name):
    text = (ROOT / name).read_text()
    paragraphs = [p for p in re.split(r"\n\s*\n", text)
                  if re.search(r"re-?arm", p, re.I) and "not-reproduced" in p]
    assert paragraphs, f"{name} has no paragraph on re-arming a not-reproduced issue"
    p = paragraphs[0]
    assert re.search(r"reopen", p, re.I) and re.search(r"remov\w+ the", p, re.I)
    assert "Ready" in p and "`auto`" in p
