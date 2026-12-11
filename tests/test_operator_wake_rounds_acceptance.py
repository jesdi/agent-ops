"""Acceptance (#306): an operator wake gives a review loop that reached its
cap a fresh allowance, even though the session reports its round as an
absolute number. Driven through run_pass, observed through the task file
and the fakes."""
import json

import pytest

import dispatcher.main as main
from dispatcher import spec_publish
from dispatcher.lifecycle import Kind
from dispatcher.state import Stage, load
from tests.dispatchfakes import (FakeGitHub, FakeSessions, cfg, deps, make_task,
                                 patch_usage, patch_workspace)

T = "portfolio_eval"


@pytest.fixture
def c(tmp_path, monkeypatch):
    patch_usage(monkeypatch)
    patch_workspace(monkeypatch, tmp_path)
    monkeypatch.setattr(spec_publish, "ensure_published",
                        lambda **kw: spec_publish.PublishResult(url="https://x/spec"))
    return cfg(tmp_path)


def report_round(wt, n):
    (wt / ".agent" / "stage.json").write_text(json.dumps(
        {"stage": "review", "status": "working", "loop": "review", "round": n}))


def run(c, sess):
    d = deps(FakeGitHub(), sess)
    main.run_pass(c, d)
    return d


def test_an_operator_wake_lets_the_review_round_past_the_cap_run(c):
    assert c.loop_caps.review == 2
    wt = make_task(c, stage=Stage.REVIEW)
    sess = FakeSessions(alive={42})
    report_round(wt, 2)
    run(c, sess)
    assert load(c.state_dir, T, 42).review_rounds == 2

    main._wake(c, load(c.state_dir, T, 42), "do fix round 3")
    run(c, sess)                       # the wake relaunches the review session
    report_round(wt, 3)
    d = run(c, sess)

    t = load(c.state_dir, T, 42)
    assert t.status.kind is Kind.RUNNING, t.status
    assert d.sessions.end_calls == []
