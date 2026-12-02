"""A not-reproduced teardown runs no hook the session planted in the clone (ticket 07)."""
from tests.reproduce_finish_box import ATTEMPTS, fbox
from tests.reproduce_outcome_box import ISSUE, git


def test_a_planted_hook_never_runs_during_the_not_reproduced_teardown(tmp_path, monkeypatch):
    b = fbox(tmp_path, monkeypatch)
    ran = tmp_path / "hook-ran"
    hooks = b.clone / ".git" / "hooks"
    for name in ("reference-transaction", "post-checkout", "post-index-change"):
        hook = hooks / name
        hook.write_text(f"#!/bin/sh\necho {name} >> {ran}\n")
        hook.chmod(0o755)
    b.report(outcome="not-reproduced", comment=ATTEMPTS)
    b.run()
    assert not b.wt.exists()
    assert git(b.clone, "branch", "--list", f"agent/task-{ISSUE}") == ""
    assert not ran.exists(), ran.read_text()
