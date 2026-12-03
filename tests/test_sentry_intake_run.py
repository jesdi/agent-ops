"""Edges of dispatcher.sentry_intake the acceptance tests don't reach."""
import subprocess

import pytest

from dispatcher.sentry_client import SentryError
from dispatcher.sentry_store import Pending, Record, Store
from tests.test_sentry_intake_run_acceptance import (
    BACK, FRONT, ORG, REPO, Client, World, bug_all, ignore_all)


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
    world.sentry.add("4502")                # tracked, never judged `ignore`
    Store(str(world.state)).save(ORG, "4502", Record(filed=640, filed_repo=REPO))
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


def test_an_issue_pending_for_an_unmapped_project_is_not_judged_daily(tmp_path):
    # Its attempt belongs to a Sentry project no longer mapped: no run resumes
    # it, and a new verdict could only be thrown away.
    world = World(tmp_path)
    world.sentry.add("4501")
    world.sentry.add("4502")
    store = Store(str(world.state))
    store.save(ORG, "4501", Record(pending=Pending(
        attempt="a1b2c3d4e5f6", project="pe-gone", repo=REPO, short="X-1",
        verdict="ignore", reason="r", escalating=False)))
    world.run()
    assert world.sessions[0].ids == ["4502"]
