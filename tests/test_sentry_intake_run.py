"""Edges of dispatcher.sentry_intake the acceptance tests don't reach."""
import subprocess
from datetime import timedelta

import pytest

from dispatcher.sentry_client import SentryError
from dispatcher.sentry_store import Store
from tests.test_sentry_intake_run_acceptance import (
    BACK, FRONT, NOW, ORG, Client, World, bug_all, ignore_all)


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


@pytest.mark.parametrize("judged", [[], ["4501"]], ids=["empty", "partial"])
def test_a_session_that_leaves_an_issue_out_fails_its_project(tmp_path, judged):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.sentry.add("4502")
    world.verdicts = lambda s: [v for v in bug_all(s) if v["id"] in judged]
    world.run()
    assert world.sentry.written == [] and world.github.created == []
    report = world.report("pe")
    assert "FAILED" in report and FRONT in report


def test_an_issue_with_no_event_left_is_judged_and_filed(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.sentry.add("4502")
    world.sentry.fail[("latest_event", "4501")] = 404
    world.verdicts = bug_all
    world.run()
    assert sorted(world.sessions[0].ids) == ["4501", "4502"]
    assert "MESSAGE-4501" in world.sessions[0].files["issues.json"]
    assert len(world.github.created) == 2
    assert "FAILED" not in world.report("pe")


def redirect(monkeypatch, old, into):
    """Sentry answers the id of a merged issue with the surviving one."""
    read = Client.issue
    monkeypatch.setattr(Client, "issue", lambda client, org, issue_id: read(
        client, org, into if issue_id == old else issue_id))


def test_a_merged_backlog_issue_is_dropped_and_its_survivor_filed_once(
        tmp_path, monkeypatch):
    world = World(tmp_path)
    world.sentry.add("4502")
    Store(str(world.state)).add_backlog(ORG, FRONT, "4501", NOW - timedelta(days=8))
    redirect(monkeypatch, "4501", into="4502")
    world.verdicts = bug_all
    world.run()
    assert world.sessions[0].ids == ["4502"]
    assert len(world.github.created) == 1
    assert Store(str(world.state)).backlog_added(ORG, "4501") is None


def test_an_issue_merged_after_it_was_chosen_is_left_out(tmp_path, monkeypatch):
    world = World(tmp_path)
    world.sentry.add("4501")        # still in the listing
    world.sentry.add("4502")
    redirect(monkeypatch, "4501", into="4502")
    world.run()
    assert world.sessions[0].ids == ["4502"]
    assert "FAILED" not in world.report("pe")


def test_a_pending_archive_spares_the_issue_its_own_was_merged_into(
        tmp_path, monkeypatch):
    world = World(tmp_path)
    world.leave_pending("4501", ignore_all)
    world.sentry.add("4502", inbox=None)    # tracked, never judged `ignore`
    world.sentry.issues["4501"]["inbox"] = None
    redirect(monkeypatch, "4501", into="4502")
    world.run()
    assert world.sentry.written == []
    assert list(Store(str(world.state)).pending(ORG, FRONT)) == []


@pytest.mark.parametrize("failure", ["list", "bad-verdict-file"])
def test_a_failed_sentry_project_stops_the_pending_writes_of_its_project(tmp_path, failure):
    world = World(tmp_path, slugs=(FRONT, BACK))
    world.leave_pending("4501")
    world.github.fail_create = world.github.fail_comment = False
    world.sentry.fail.clear()
    written, created = list(world.sentry.written), list(world.github.created)
    world.sentry.add("4601", slug=BACK)
    if failure == "list":
        world.sentry.fail[("list_issues", BACK)] = 500
    world.verdicts = lambda session: "{not json"
    world.run()

    assert world.sentry.written == written and world.github.created == created
    assert list(Store(str(world.state)).pending(ORG, FRONT)) == ["4501"]
    assert BACK in world.report("pe")
