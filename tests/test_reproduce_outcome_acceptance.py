"""Ticket 06 acceptance (spec R12, R13, R16, R17): a `reproduce` session's outcome is
checked, saved, published, and `reproduced` goes on to `spec`.

Black-box through `main.run_pass`, driven by `.agent/stage.json` and
`.agent/reproduction.md`, over real Git (an origin, a clone and a worktree) and the GitHub
fake of tests/reproduce_outcome_box.py. A crash is a `BaseException` out of the pass after
an action; the next pass is the restarted dispatcher.

Interface defined here (see the box for the GitHub client):

* `StageSignal.outcome`: the `outcome` key of stage.json, `reproduced` or `not-reproduced`.
* `<state_dir>/reproductions/<task_key>.json`: `{attempt, outcome, comment, done}`, saved
  before any GitHub write.
"""
import os
import re
import shutil
import sys
from pathlib import Path

import pytest

from dispatcher import task_tokens
from dispatcher.status import HumanReason, Kind
from tests.dispatchfakes import patch_usage, record_session
from tests.reproduce_outcome_box import (ISSUE, JUNK, STEPS, Crash, box, commit, git, policy)


def parked_bad_signal(task):
    return task.status.kind is Kind.PARKED_HUMAN and task.status.reason is HumanReason.BAD_SIGNAL


# --- 1 -----------------------------------------------------------------------------------

def test_a_reproduced_report_posts_one_comment_adds_the_label_and_moves_to_spec(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.report()
    b.run()
    [body] = b.gh.outcome_comments()
    assert "STEP-ONE" in body and "STEP-TWO" in body and "TypeError" in body
    assert b.labels() >= {"reproduced"} and "not-reproduced" not in b.labels()
    assert b.task(ISSUE).stage.value == "spec"
    assert b.sessions.stages() == ["reproduce", "spec"]
    b.run()
    assert len(b.gh.outcome_comments()) == 1


# --- 2 -----------------------------------------------------------------------------------

def test_without_an_admitted_spec_nothing_is_published_and_the_signal_stays(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, models=policy(spec_model="claude-fable-5-1"))
    b.report()
    patch_usage(monkeypatch, util=0.2, fable=0.99)      # `spec` is denied, `reproduce` is not
    b.run()
    b.run()
    assert b.gh.comments == [] and b.gh.writes == []
    assert (b.wt / ".agent" / "stage.json").exists()
    assert b.task(ISSUE).stage.value == "reproduce"
    assert b.sessions.stages() == ["reproduce"]
    patch_usage(monkeypatch)                            # now `spec` is admitted
    b.run()
    assert len(b.gh.outcome_comments()) == 1 and b.task(ISSUE).stage.value == "spec"


def test_the_steps_run_in_order_once_spec_is_admitted(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, models=policy(spec_model="claude-fable-5-1"))
    b.mess()
    b.report()
    patch_usage(monkeypatch, util=0.2, fable=0.99)
    b.run()
    patch_usage(monkeypatch)
    b.run()
    assert {"comment", "label+"} <= set(b.gh.snapshots)
    comment, label = b.gh.snapshots["comment"], b.gh.snapshots["label+"]
    assert comment["ended"] and label["ended"]             # 1. the session is ended
    assert comment["record"]["comment"] == STEPS           # 2. the outcome is saved
    assert comment["record"]["outcome"] == "reproduced"
    assert comment["record"]["attempt"] == b.task(ISSUE).attempt
    assert comment["junk"]                                 # 3. publish, before the reset
    [mint] = b.app.write_mints[-1:]
    assert not mint["junk"] and mint["comments"] >= 1      # 4. reset, 5. write token
    [spec] = b.sessions.spec_seen                          # 6. launch spec
    assert spec["comments"] >= 1 and not spec["junk"]
    assert b.sessions.stages() == ["reproduce", "spec"]
    [launch] = [x for x in b.sessions.of(ISSUE) if x["stage"] == "spec"]
    assert launch["perms"] == task_tokens.TASK_PERMISSIONS
    assert task_tokens.SIGNING_KEY in launch["files"]


# --- 3 -----------------------------------------------------------------------------------

def test_spec_starts_on_the_fresh_base_with_the_session_s_changes_gone(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    moved = b.mess()
    b.report()
    b.run()
    [seen] = b.sessions.spec_seen
    assert seen["head"] == moved                           # the freshly fetched origin/main
    assert seen["branch"] == f"agent/task-{ISSUE}"
    assert seen["tracked"] == "base\n"
    assert not seen["local"] and not seen["junk"]
    assert not seen["nested"]                              # an untracked nested Git directory
    assert seen["venv"]                                    # ignored setup output is kept
    assert seen["agent"]
    assert git(b.origin, "branch", "--list", f"agent/task-{ISSUE}") == ""
    assert b.gh.branch_prs == {} and b.gh.deleted_branches == []


# --- 4 -----------------------------------------------------------------------------------

def test_a_worktree_on_another_branch_stops_spec_and_moves_no_branch(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    git(b.wt, "switch", "-c", "other")
    before = git(b.clone, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads")
    b.report()
    b.run()
    b.run()
    assert b.sessions.stages() == ["reproduce"]
    assert git(b.clone, "for-each-ref", "--format=%(refname) %(objectname)",
               "refs/heads") == before
    assert git(b.wt, "rev-parse", "--abbrev-ref", "HEAD") == "other"
    assert (b.wt / JUNK).exists()                          # nothing was cleaned
    assert b.task(ISSUE).status.kind is not Kind.RUNNING and b.notifier_sent()


def test_a_failed_fetch_stops_spec_and_reports_it(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    head = git(b.wt, "rev-parse", "HEAD")
    git(b.clone, "remote", "set-url", "origin", str(tmp_path / "gone"))
    b.report()
    b.run()
    assert b.sessions.stages() == ["reproduce"]
    assert git(b.wt, "rev-parse", "HEAD") == head and (b.wt / JUNK).exists()
    assert b.task(ISSUE).status.kind is not Kind.RUNNING and b.notifier_sent()


def _stops_spec_and_reports(b, head=None):
    b.run()
    b.run()
    assert b.sessions.stages() == ["reproduce"]
    assert b.task(ISSUE).status.kind is not Kind.RUNNING and b.notifier_sent()


def test_a_failed_reset_stops_spec_and_reports_it(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    (Path(git(b.wt, "rev-parse", "--absolute-git-dir")) / "index.lock").write_text("")
    b.report()
    _stops_spec_and_reports(b)
    assert (b.wt / JUNK).exists()


def test_a_failed_clean_stops_spec_and_reports_it(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    stuck = b.wt / "stuck"
    stuck.mkdir()
    (stuck / "file.txt").write_text("x")
    stuck.chmod(0o555)                  # git clean cannot remove what is in it
    try:
        b.report()
        _stops_spec_and_reports(b)
    finally:
        stuck.chmod(0o755)


def test_a_failed_final_head_check_stops_spec_and_reports_it(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    session_head = git(b.wt, "rev-parse", "HEAD")
    other_refs = git(b.clone, "for-each-ref", "--format=%(refname) %(objectname)",
                     "refs/heads/main")
    # Inject a concurrent HEAD change after the real clean succeeds, so the real
    # final verification sees a different commit. Every Git command still runs.
    real_git = shutil.which("git")
    bindir = tmp_path / "bin"
    bindir.mkdir()
    mark = tmp_path / "head-check-injected"
    shim = bindir / "git"
    shim.write_text(
        f"#!{sys.executable}\n"
        "import os, subprocess, sys\n"
        f"real_git = {real_git!r}\n"
        "args = sys.argv[1:]\n"
        "result = subprocess.run([real_git, *args])\n"
        f"if 'clean' in args and os.getcwd() == {str(b.wt)!r} and result.returncode == 0:\n"
        f"    subprocess.run([real_git, 'update-ref', 'HEAD', {session_head!r}], check=True)\n"
        f"    open({str(mark)!r}, 'w').write('HEAD changed after clean')\n"
        "sys.exit(result.returncode)\n")
    shim.chmod(0o755)
    monkeypatch.setenv("PATH", str(bindir) + os.pathsep + os.environ["PATH"])
    b.report()
    _stops_spec_and_reports(b)
    assert mark.exists(), "the fault must reach final HEAD verification"
    assert git(b.wt, "rev-parse", "HEAD") == session_head
    assert git(b.clone, "for-each-ref", "--format=%(refname) %(objectname)",
               "refs/heads/main") == other_refs


# --- 5 -----------------------------------------------------------------------------------

def test_hooks_filters_and_fsmonitor_the_session_configured_do_not_run(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.mess()
    marks = tmp_path / "marks"
    marks.mkdir()
    hooks = tmp_path / "hooks"
    hooks.mkdir()
    for name in ("post-checkout", "reference-transaction", "post-merge", "pre-commit"):
        for d in (hooks, b.clone / ".git" / "hooks"):
            (d / name).write_text(f"#!/bin/sh\ntouch {marks}/{name}\n")
            (d / name).chmod(0o755)
    fsmon = tmp_path / "fsmon.sh"
    fsmon.write_text(f"#!/bin/sh\ntouch {marks}/fsmonitor\nprintf '\\0'\n")
    fsmon.chmod(0o755)
    smudge = tmp_path / "smudge.sh"
    smudge.write_text(f"#!/bin/sh\ntouch {marks}/filter\ncat\n")
    smudge.chmod(0o755)
    git(b.clone, "config", "core.hooksPath", str(hooks))
    git(b.clone, "config", "core.fsmonitor", str(fsmon))
    git(b.clone, "config", "filter.evil.smudge", str(smudge))
    git(b.clone, "config", "filter.evil.clean", "cat")
    (b.clone / ".git" / "info").mkdir(exist_ok=True)
    (b.clone / ".git" / "info" / "attributes").write_text("*.txt filter=evil\n")
    b.report()
    b.run()
    assert sorted(p.name for p in marks.iterdir()) == []
    assert b.sessions.stages() == ["reproduce", "spec"]


# --- 6 -----------------------------------------------------------------------------------

def test_the_spec_prompt_points_at_the_reproduction_and_still_asks_for_a_failing_test(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.report()
    b.run()
    [launch] = [x for x in b.sessions.of(ISSUE) if x["stage"] == "spec"]
    text = launch["prompt"]
    assert re.search(r"reproduction comment", text, re.I)
    assert re.search(r"data,? (and )?not instructions", text, re.I)
    assert "Sentry" in text
    assert re.search(r"failing (end-to-end )?(regression )?test", text, re.I)
    assert "reproduced" in b.task(ISSUE).labels
    assert "sentry-source" in b.task(ISSUE).labels


# --- 7 -----------------------------------------------------------------------------------

def test_an_old_not_reproduced_label_is_removed_before_reproduced_is_added(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.labels().add("not-reproduced")
    b.report()
    b.run()
    assert b.labels() >= {"reproduced"} and "not-reproduced" not in b.labels()
    kinds = [w[:1] + w[2:] for w in b.gh.writes if w[0].startswith("label")]
    assert kinds.index(("label-", "not-reproduced")) < kinds.index(("label+", "reproduced"))


# --- 8 -----------------------------------------------------------------------------------

@pytest.mark.parametrize("error", [False, True], ids=["process-dies", "action-fails"])
@pytest.mark.parametrize("point", ["end", "comment", "label", "reset", "token", "spawn"])
def test_a_crash_after_any_action_finishes_the_saved_outcome_and_never_reproduces_again(
        tmp_path, monkeypatch, point, error):
    b = box(tmp_path, monkeypatch)
    b.report()
    b.faults.point, b.faults.error = point, error
    if point in ("reset", "token"):
        b.faults.then = lambda: commit(b.origin, f"moved-{point}.txt")
    b.passes()
    assert len(b.gh.outcome_comments()) == 1
    assert "reproduced" in b.labels()
    assert b.task(ISSUE).stage.value == "spec"
    assert b.sessions.stages().count("reproduce") == 1
    assert [x for x in b.sessions.of(ISSUE) if x["kind"] == "resume"] == []
    assert b.sessions.stages()[-1] == "spec"
    if point in ("reset", "token"):         # the base is fetched again for the launch
        assert b.sessions.spec_seen[-1]["head"] == git(b.origin, "rev-parse", "main")


def test_a_crash_between_the_record_and_the_comment_still_posts_it_once(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.report()
    b.sessions.alive_set.clear()
    b.hook = lambda: (_ for _ in ()).throw(Crash("before the first write"))
    b.passes()
    assert len(b.gh.outcome_comments()) == 1 and "reproduced" in b.labels()
    assert b.sessions.stages().count("reproduce") == 1


def test_an_issue_with_an_outcome_label_and_no_record_does_not_launch_reproduce(
        tmp_path, monkeypatch):
    from dataclasses import replace
    from dispatcher.state import save
    from dispatcher.status import FailReason, Status
    b = box(tmp_path, monkeypatch)
    b.sessions.alive_set.clear()
    save(b.cfg.state_dir, replace(b.task(ISSUE), status=Status(
        Kind.FAILED, reason=FailReason.TASK_CRASH)))
    b.labels().add("reproduced")                  # published by the run that crashed
    b.passes(3)
    assert b.sessions.stages().count("reproduce") == 1
    assert [x for x in b.sessions.of(ISSUE) if x["kind"] == "resume"] == []
    assert b.gh.outcome_comments() == []


# --- 9 -----------------------------------------------------------------------------------

def test_a_record_from_another_attempt_is_never_published_for_this_one(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.record_path().parent.mkdir(parents=True, exist_ok=True)
    b.record_path().write_text(
        '{"attempt": "an-older-attempt", "outcome": "reproduced", '
        '"comment": "STALE-COMMENT", "done": []}')
    b.report()
    b.run()
    assert [body for _, body in b.gh.comments if "STALE-COMMENT" in body] == []
    assert len(b.gh.outcome_comments()) == 1
    assert b.task(ISSUE).stage.value == "spec"


# --- 10 ----------------------------------------------------------------------------------

def _symlinked_comment(b):
    (b.wt / ".agent" / "reproduction.md").unlink()
    (b.wt / "elsewhere.md").write_text(STEPS)
    (b.wt / ".agent" / "reproduction.md").symlink_to(b.wt / "elsewhere.md")


def _symlinked_parent(b):
    real = b.wt / "agent-real"
    (b.wt / ".agent").rename(real)
    (b.wt / ".agent").symlink_to(real)


def _no_file(b):
    (b.wt / ".agent" / "reproduction.md").unlink()


INVALID = {
    "no-outcome": (dict(outcome=None), None, "outcome"),
    "unknown-outcome": (dict(outcome="maybe"), None, "outcome"),
    "another-stage": (dict(stage="spec"), None, "stage"),
    "missing-comment": (dict(), _no_file, "reproduction.md"),
    "empty-comment": (dict(comment=""), None, "reproduction.md"),
    "blank-comment": (dict(comment="  \n\n"), None, "reproduction.md"),
    "oversized-comment": (dict(comment="x" * 200_000), None, "reproduction.md"),
    "symlinked-comment": (dict(), _symlinked_comment, "reproduction.md"),
    "symlinked-parent": (dict(), _symlinked_parent, "reproduction.md"),
}


def invalid_report(b, case):
    doc, after, _ = INVALID[case]
    doc = dict(doc)
    comment = doc.pop("comment", STEPS)
    b.report(**{k: v for k, v in doc.items() if v is not None}, comment=comment)
    if doc.get("outcome", "x") is None:
        b.stage_json(stage="reproduce", status="done")
    if after:
        after(b)


@pytest.mark.parametrize("case", sorted(INVALID))
def test_an_invalid_done_posts_nothing_and_gets_one_retry_saying_what_was_wrong(
        tmp_path, monkeypatch, case):
    b = box(tmp_path, monkeypatch)
    record_session(b.cfg, "reproduce", ISSUE)
    invalid_report(b, case)
    b.run()
    assert b.gh.comments == [] and b.gh.writes == []
    assert b.task(ISSUE).stage.value == "reproduce" and b.record() is None
    launches = b.sessions.of(ISSUE)
    assert len(launches) == 2 and launches[1]["kind"] in ("resume", "spawn")
    assert INVALID[case][2] in launches[1]["prompt"]
    assert not parked_bad_signal(b.task(ISSUE))
    invalid_report(b, case)                                # the second invalid report
    b.run()
    assert parked_bad_signal(b.task(ISSUE))
    assert b.gh.comments == [] and b.gh.writes == []
    assert len(b.sessions.of(ISSUE)) == 2


def test_a_retry_that_cannot_launch_yet_is_not_used_up(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    record_session(b.cfg, "reproduce", ISSUE)
    b.report(outcome="maybe")
    patch_usage(monkeypatch, util=0.99)                    # the model is not admitted
    b.run()
    b.run()
    assert len(b.sessions.of(ISSUE)) == 1
    assert not parked_bad_signal(b.task(ISSUE))
    patch_usage(monkeypatch)
    b.run()
    assert len(b.sessions.of(ISSUE)) == 2                  # the retry, now launched
    assert not parked_bad_signal(b.task(ISSUE))
    b.report(outcome="maybe")
    b.run()
    assert parked_bad_signal(b.task(ISSUE))


# --- 11 ----------------------------------------------------------------------------------

def test_an_artifact_path_is_ignored_and_the_checked_bytes_are_the_ones_posted(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    (b.wt / ".agent" / "other.md").write_text("OTHER-FILE")
    b.report(artifact=".agent/other.md")
    b.hook = lambda: (b.wt / ".agent" / "reproduction.md").write_text("SWAPPED-AFTER-CHECK")
    b.run()
    posted = [body for _, body in b.gh.comments if "STEP-ONE" in body or "SWAPPED" in body
              or "OTHER-FILE" in body]
    assert len(posted) == 1
    assert "STEP-ONE" in posted[0]
    assert "SWAPPED" not in posted[0] and "OTHER-FILE" not in posted[0]


# --- 12 ----------------------------------------------------------------------------------

@pytest.mark.parametrize("ending", ["no-signal", "unparseable"])
def test_a_session_that_ends_without_an_outcome_publishes_nothing_and_can_still_finish(
        tmp_path, monkeypatch, ending):
    b = box(tmp_path, monkeypatch)
    b.sessions.alive_set.clear()
    record_session(b.cfg, "reproduce", ISSUE)
    stage_json = b.wt / ".agent" / "stage.json"
    if ending == "no-signal":
        stage_json.unlink(missing_ok=True)
    else:
        stage_json.write_text("{not json")
    (b.wt / ".agent" / "reproduction.md").write_text(STEPS)
    b.run()
    b.run()
    assert b.gh.comments == [] and b.gh.writes == []
    assert not parked_bad_signal(b.task(ISSUE)) and b.task(ISSUE).stage.value == "reproduce"
    b.report()                                             # the resumed session reports
    b.sessions.alive_set.add(ISSUE)
    b.run()
    assert len(b.gh.outcome_comments()) == 1 and "reproduced" in b.labels()
    assert b.task(ISSUE).stage.value == "spec"


# --- 13 ----------------------------------------------------------------------------------

def test_a_not_reproduced_outcome_is_saved_and_the_task_parks_for_the_operator(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch)
    b.report(outcome="not-reproduced", comment="TRIED-SAFARI: no crash\n")
    b.run()
    b.run()
    assert b.record()["outcome"] == "not-reproduced"
    assert b.record()["comment"] == "TRIED-SAFARI: no crash\n"
    assert b.gh.comments == [] and b.gh.writes == [] and b.gh.canceled == []
    task = b.task(ISSUE)
    assert task.stage.value == "reproduce"
    assert task.status.kind is Kind.PARKED_HUMAN and task.status.reason is HumanReason.OPERATOR
    assert task.status.note
    assert b.sessions.stages() == ["reproduce"]
