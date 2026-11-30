"""Edges of dispatcher.sentry_intake the acceptance tests don't reach."""
import subprocess
from datetime import timedelta

from dispatcher.sentry_client import SentryError
from dispatcher.sentry_store import Store
from tests.test_sentry_intake_run_acceptance import (
    FRONT, NOW, ORG, World, bug_all)


def test_a_deleted_backlog_issue_is_dropped_not_a_failure(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.sentry.fail[("issue", "6001")] = 404
    Store(str(world.state)).add_backlog(ORG, FRONT, "6001", NOW - timedelta(days=8))
    world.run()
    assert world.sessions[0].ids == ["4501"]
    assert Store(str(world.state)).backlog_added(ORG, "6001") is None


def test_an_issue_still_pending_after_resume_is_not_judged_again(tmp_path):
    world = World(tmp_path)
    world.leave_pending("4501")
    world.sentry.add("4502")
    world.github.fail_create = True
    world.run()
    assert world.sessions[0].ids == ["4502"]


def test_a_session_that_times_out_is_killed_and_nothing_is_applied(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    run, killed = world._container, []

    def slow(argv, **kw):
        if argv[:2] == ["podman", "kill"]:
            killed.append(argv[2])
            raise SentryError("kill failed too")
        if any("--mcp-config" in arg for arg in argv):
            raise subprocess.TimeoutExpired(argv, 1)
        return run(argv, **kw)

    world._container = slow
    world.verdicts = bug_all
    assert world.run() == "done"
    assert killed and world.sentry.written == []
    assert "timed out" in world.report("pe")


def test_text_the_session_wrote_never_reaches_the_report(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.verdicts = lambda s: [{"id": "https://evil.example/?k=leak",
                                 "verdict": "bug", "reason": "r"}]
    world.run()
    assert "evil.example" not in world.report("pe")
    assert "invalid verdict file" in world.report("pe")


def test_the_session_is_denied_the_runtime_home_and_proc(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.run()
    assert world.sessions[0].values("--disallowedTools") == [
        "Read(//root/.claude/**)", "Edit(//root/.claude/**)", "Read(//proc/**)"]
