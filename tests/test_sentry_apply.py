"""Edges of the Sentry apply path the acceptance tests leave out."""
import json
import subprocess
from dataclasses import replace
from datetime import timedelta

import pytest

from dispatcher import github, sentry_apply, sentry_client, sentry_text
from test_sentry_apply_acceptance import (NOW, ORG, REPO, Crash, World, client,
                                          fake_sentry_server, marker, sentry_issue,
                                          url, verdict)


@pytest.fixture
def world(tmp_path):
    return World(tmp_path)


@pytest.mark.parametrize("text", [
    "not json", "[]", '{"verdicts": {}}', '{"verdicts": [1]}',
    json.dumps({"verdicts": [{"id": "4501", "verdict": "bug"}]}),
    json.dumps({"verdicts": [{"id": ["4501"], "verdict": "bug", "reason": "r"}]}),
    json.dumps({"verdicts": [verdict("duplicate", duplicate_of=True)]}),
])
def test_a_malformed_verdict_file_is_rejected(world, text):
    with pytest.raises(sentry_apply.VerdictError):
        world.apply(path=world.file(text=text))
    assert world.writes() == []


def test_an_unreadable_issue_is_reported_and_the_others_applied(world):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B"))
    read = world.sentry.issue

    def issue(org, issue_id):
        if issue_id == "4501":
            raise sentry_client.SentryError("500", status=500)
        return read(org, issue_id)

    world.sentry.issue = issue
    report = world.apply(verdict("bug"), verdict("bug", "4502"))
    assert report.pending == ["4501: 500"]
    assert len(report.lines) == 1


def test_a_pending_attempt_is_finished_instead_of_starting_another(world):
    world.github.existing(640)
    world.sentry.noop.add("add_note")
    world.apply(verdict("duplicate", duplicate_of=640))
    world.sentry.noop.clear()

    world.apply(verdict("duplicate", duplicate_of=640))
    assert world.github.count("comment") == 1
    assert len(world.sentry.texts["4501"]) == 1
    assert world.resume().pending == []


def test_a_comment_that_does_not_show_stays_pending(world):
    world.github.existing(640)
    world.github.noop.add("comment")
    report = world.apply(verdict("duplicate", duplicate_of=640))
    assert report.pending and not report.lines
    assert world.sentry.log == []


def test_resume_reports_an_issue_it_cannot_read(world):
    world.sentry.noop.add("add_note")
    world.apply(verdict("bug"))

    def issue(org, issue_id):
        raise sentry_client.SentryError("401", status=401)

    world.sentry.issue = issue
    assert world.resume().pending == ["PE-FRONTEND-3A: 401"]


def test_a_finished_issue_leaves_the_backlog(world):
    world.store().add_backlog(ORG, "pe-frontend", "4501", NOW - timedelta(days=1))
    world.apply(verdict("bug"))
    assert world.store().backlog_added(ORG, "4501") is None


def test_an_unsafe_short_id_is_replaced_by_the_numeric_id():
    assert sentry_text.short_name({"shortId": "Base: x"}, "4501") == "4501"


def test_a_backtick_flood_still_fits_the_block():
    body = sentry_text.issue_body(ORG, "4501", sentry_issue(
        metadata={"type": "`" * 200, "value": "`\ud800\0" * 1500},
        culprit="`" * 200), {})
    block = body.split(sentry_text.HEADING)[1].split("\nsentry-issue:")[0].strip()
    assert len(block.encode()) <= 4096 and "\0" not in block


@pytest.mark.parametrize("status, headers", [(401, {}), (429, {"Retry-After": "soon"})])
def test_a_failing_status_raises_with_its_status(status, headers):
    waits = []
    with fake_sentry_server(lambda *_: (status, headers, {})) as server:
        with pytest.raises(sentry_client.SentryError) as e:
            client(server, waits.append).issue(ORG, "1")
    assert e.value.status == status
    assert (1.0 in waits) is (status == 429)


def test_an_unreachable_sentry_raises():
    sentry = sentry_client.SentryClient("t", base_url="http://127.0.0.1:1",
                                        sleep=lambda s: None)
    with pytest.raises(sentry_client.SentryError) as e:
        sentry.issue(ORG, "1")
    assert e.value.status is None


def test_create_issue_sets_labels_and_comments_reads_every_page(monkeypatch):
    calls = []

    def fake_run(args, cwd=None, env=None):
        calls.append(args)
        if args[1] == "api":
            return json.dumps([[{"body": "a"}], [{"body": None}]])
        return "https://github.com/o/r/issues/7\n"

    monkeypatch.setattr(github, "_run", fake_run)
    gh = github.GitHubClient()
    assert gh.create_issue("o/r", "t", "b", labels=("bug", "sentry-source")) == 7
    assert calls[0][-4:] == ["--label", "bug", "--label", "sentry-source"]
    assert gh.comments("o/r", 7) == ["a", ""]


def test_a_failed_gh_call_is_reported_without_its_argv(world):
    def create_issue(repo, title, body, labels=()):
        raise subprocess.CalledProcessError(1, ["gh", "--body", body])

    world.github.create_issue = create_issue
    assert world.apply(verdict("bug")).pending == [
        "PE-FRONTEND-3A: gh failed (CalledProcessError)"]


def test_an_event_without_an_exception_entry_has_no_frames():
    body = sentry_text.issue_body(ORG, "4501", sentry_issue(),
                                  {"entries": [{"type": "message"}]})
    assert "type: TypeError" in body and "  at " not in body


def test_a_lagging_re_read_does_not_create_twice(world):
    read, reads = world.github.repo_issues, []

    def repo_issues(repo):
        reads.append(repo)
        return [] if len(reads) == 2 else read(repo)   # the re-read lags

    world.github.repo_issues = repo_issues
    assert world.apply(verdict("bug")).pending == []   # fetched by number instead
    assert len(world.github.created()) == 1
    assert world.store().record(ORG, "4501").filed == 700


def hide_from_listing(world, number):
    """The listing lags: it never shows `number`."""
    read = world.github.repo_issues
    world.github.repo_issues = lambda repo: [
        i for i in read(repo) if i["number"] != number]


def test_a_create_the_listing_misses_twice_is_not_repeated(world):
    hide_from_listing(world, 700)
    fetch = world.github.repo_issue

    def flaky(repo, number):   # the first confirmation fails as well
        world.github.repo_issue = fetch
        raise subprocess.CalledProcessError(1, ["gh"], stderr="HTTP 502")

    world.github.repo_issue = flaky
    assert world.apply(verdict("bug")).pending
    assert world.resume().pending == []
    assert len(world.github.created()) == 1
    assert world.store().record(ORG, "4501").filed == 700


def test_a_create_that_cannot_be_looked_up_stays_pending(world):
    hide_from_listing(world, 700)

    def failing(repo, number):
        raise subprocess.CalledProcessError(1, ["gh"], stderr="HTTP 502")

    world.github.repo_issue = failing
    assert world.apply(verdict("bug")).pending
    assert world.resume().pending
    assert len(world.github.created()) == 1 and world.sentry.log == []
    assert world.store().record(ORG, "4501").pending.created == 700


def test_a_created_number_that_is_another_issue_is_never_created_again(world):
    world.github.noop.add("create_issue")
    world.github.existing(700, labels=("bug",), body="someone else's")
    hide_from_listing(world, 700)   # only a fetch by number finds it
    report = world.apply(verdict("bug"))
    (line,) = report.pending
    assert "700" in line
    world.github.noop.clear()
    assert world.resume().pending
    assert len(world.github.created()) == 1 and world.sentry.log == []


def test_a_created_issue_without_its_labels_stays_pending(world):
    create = world.github.create_issue
    world.github.create_issue = lambda repo, title, body, labels=(): create(
        repo, title, body, labels=("sentry-source",))
    assert world.apply(verdict("bug")).pending
    assert world.resume().pending
    assert len(world.github.created()) == 1 and world.sentry.log == []
    assert world.store().record(ORG, "4501").filed is None


def test_a_created_issue_with_differently_cased_labels_completes(world):
    create = world.github.create_issue
    world.github.create_issue = lambda repo, title, body, labels=(): create(
        repo, title, body, labels=("Bug", "Sentry-Source"))
    assert world.apply(verdict("bug")).pending == []
    assert world.store().record(ORG, "4501").filed == 700
    assert len(world.sentry.texts["4501"]) == 1


def test_a_marker_is_found_under_a_differently_cased_label(world):
    world.github.existing(655, labels=("Sentry-Source",), body=f"x\n\n{marker()}")
    assert world.apply(verdict("bug")).pending == []
    assert world.github.created() == []
    assert world.store().record(ORG, "4501").filed == 655


@pytest.mark.parametrize("verdicts", [[], [verdict("bug")]], ids=["empty", "partial"])
def test_a_verdict_file_that_leaves_an_issue_out_is_rejected(world, verdicts):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B"))
    with pytest.raises(sentry_apply.VerdictError, match="no verdict"):
        world.apply(*verdicts)
    assert world.writes() == []


# -- what changed between the verdict and its resume --------------------------

def fail_next_read_after(world, op):
    """`op` lands, and the read that would confirm it answers 502."""
    write, read = getattr(world.sentry, op), world.sentry.issue

    def failing(org, issue_id):
        world.sentry.issue = read
        raise sentry_client.SentryError("502", status=502)

    def landed(org, issue_id):
        write(org, issue_id)
        world.sentry.issue = failing

    setattr(world.sentry, op, landed)
    return lambda: setattr(world.sentry, op, write)


@pytest.mark.parametrize("kind, op", [("ignore", "archive"), ("bug", "mark_reviewed")])
def test_resume_does_not_undo_an_escalation_after_a_landed_write(world, kind, op):
    restore = fail_next_read_after(world, op)
    assert world.apply(verdict(kind)).pending
    restore()
    world.sentry.escalate("4501")
    filed = world.store().record(ORG, "4501").filed

    report = world.resume()
    assert report.skipped and not report.pending
    assert world.sentry.count(op) == 1
    assert world.sentry.issues["4501"]["status"] == "unresolved"
    assert world.sentry.issues["4501"]["inbox"]
    record = world.store().record(ORG, "4501")
    assert record.pending is None and record.filed == filed
    assert bool(filed) is (kind == "bug") is bool(report.lines)
    # Judged again, as a new attempt.
    assert world.apply(verdict("ignore")).counts["ignore"] == 1
    assert world.sentry.issues["4501"]["substatus"] == "archived_until_escalating"


def test_an_issue_that_came_back_keeps_its_backlog_entry(world):
    # Sentry clears for_review after about 7 days, so only the backlog keeps
    # an escalated issue that aged out of the inbox in line to be judged again.
    added = NOW - timedelta(days=1)
    world.store().add_backlog(ORG, "pe-frontend", "4501", added)
    restore = fail_next_read_after(world, "archive")
    assert world.apply(verdict("ignore")).pending
    restore()
    world.sentry.escalate("4501")

    assert world.resume().skipped
    assert world.store().record(ORG, "4501").pending is None
    assert world.store().backlog_added(ORG, "4501") == added


def test_an_issue_that_came_back_is_put_back_in_the_backlog(world):
    # The next run's selection saw it archived and dropped its entry; it
    # escalated before recovery found its attempt.
    restore = fail_next_read_after(world, "archive")
    assert world.apply(verdict("ignore")).pending
    restore()
    world.store().drop_backlog(ORG, "4501")
    world.sentry.issues["4501"].update(
        status="unresolved", substatus="escalating",
        inbox={"reason": 3, "date_added": "2026-11-29T04:00:00Z"})

    assert world.resume().skipped
    assert world.store().record(ORG, "4501").pending is None
    assert world.store().backlog_added(ORG, "4501") == NOW - timedelta(days=1)


def test_an_issue_that_came_back_and_aged_out_stays_eligible(world):
    # Its entry was dropped and its inbox entry expired before recovery found
    # it escalating: it must not look as if it entered review today.
    restore = fail_next_read_after(world, "archive")
    assert world.apply(verdict("ignore")).pending
    restore()
    world.store().drop_backlog(ORG, "4501")
    world.sentry.issues["4501"].update(status="unresolved", substatus="escalating", inbox=None)

    assert world.resume().skipped
    issue = world.sentry.issues["4501"]
    added = world.store().backlog_added(ORG, "4501")
    assert sentry_apply.eligible(issue, "pe-frontend", added, NOW)
    assert sentry_apply.eligible(issue, "pe-frontend", added, NOW + timedelta(days=1))


def test_a_second_escalation_is_told_from_the_first_by_its_inbox_date(world):
    def escalate(date):
        world.sentry.issues["4501"].update(
            status="unresolved", substatus="escalating",
            inbox={"reason": 3, "date_added": date})

    escalate("2026-11-29T04:00:00Z")
    restore = fail_next_read_after(world, "archive")
    assert world.apply(verdict("ignore")).pending
    restore()
    escalate("2026-11-30T04:00:00Z")
    assert world.resume().skipped
    assert world.sentry.count("archive") == 1


@pytest.mark.parametrize("stopped_at", ["add_note", "archive"])
def test_resume_leaves_an_issue_a_person_resolved(world, stopped_at):
    world.sentry.noop.add(stopped_at)
    assert world.apply(verdict("ignore")).pending
    world.sentry.noop.clear()
    world.sentry.issues["4501"].update(status="resolved", inbox=None)
    before = world.writes()

    report = world.resume()
    assert report.skipped and not report.pending and report.counts["ignore"] == 0
    assert world.writes() == before
    assert world.sentry.issues["4501"]["status"] == "resolved"
    assert list(world.store().pending(ORG, "pe-frontend")) == []


def merge(world, old, into):
    """Sentry answers the id of a merged issue with the surviving issue."""
    read = world.sentry.issue
    world.sentry.issue = lambda org, i: read(org, into if i == old else i)


def test_a_merged_issue_gets_no_write(world):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B"))
    merge(world, "4501", into="4502")
    report = world.apply(verdict("bug"), verdict("ignore", "4502"))
    assert report.skipped == ["4501: no longer eligible"]
    assert world.github.log == []
    assert {entry[1] for entry in world.sentry.log} == {"4502"}


def test_resume_does_not_archive_the_issue_its_own_was_merged_into(world):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B"))
    world.sentry.noop.add("archive")
    assert world.apply(verdict("ignore"), ids=["4501"]).pending
    world.sentry.noop.clear()
    merge(world, "4501", into="4502")
    before = world.writes()

    assert world.resume().skipped
    assert world.writes() == before
    assert list(world.store().pending(ORG, "pe-frontend")) == []


def test_a_bug_without_any_event_left_is_filed_without_frames(world):
    def latest_event(org, issue_id):
        raise sentry_client.SentryError("404", status=404)

    world.sentry.latest_event = latest_event
    assert world.apply(verdict("bug")).pending == []
    assert "TypeError" in world.body() and "  at " not in world.body()


# -- a Sentry project mapped to another repository ----------------------------

OTHER = "jesdi/other"


def remap(world):
    """Map the project to OTHER, where #640 and #700 are unrelated open issues.
    The fake GitHub fails on any call for REPO, or for OTHER before this."""
    world.repository = replace(world.repository, repo=OTHER)
    touched = []
    for name in ("repo_issues", "create_issue", "comments", "comment"):
        setattr(world.github, name, lambda *a, _n=name, **k: touched.append(_n))
    return touched


def test_an_issue_filed_before_a_remap_is_linked_where_it_was_filed(world):
    world.apply(verdict("bug"))
    world.sentry.escalate("4501")
    touched = remap(world)

    report = world.apply(verdict("bug"))
    assert report.lines == [f"PE-FRONTEND-3A: already filed as {url(700)}"]
    assert url(700) in world.sentry.texts["4501"][-1]
    assert touched == []
    record = world.store().record(ORG, "4501")
    assert (record.filed_repo, record.filed) == (REPO, 700)


@pytest.mark.parametrize("kind, op, extra", [
    ("bug", "create_issue", {}), ("duplicate", "comment", {"duplicate_of": 640})])
def test_a_pending_github_write_is_not_made_in_another_repository(world, kind, op, extra):
    world.github.existing(640)
    world.github.noop.add(op)
    assert world.apply(verdict(kind, **extra)).pending
    touched = remap(world)

    for _ in range(2):
        (line,) = world.resume().pending
        assert REPO in line and OTHER in line
    assert touched == [] and world.sentry.log == []


def test_a_finished_comment_is_linked_where_it_was_posted(world):
    world.github.existing(640)
    world.sentry.noop.add("add_note")
    assert world.apply(verdict("duplicate", duplicate_of=640)).pending
    world.sentry.noop.clear()
    touched = remap(world)

    report = world.resume()
    assert report.lines == [f"PE-FRONTEND-3A: duplicate of {url(640)}"]
    assert url(640) in world.sentry.texts["4501"][0]
    assert touched == []


@pytest.mark.parametrize("kind, op, extra", [
    ("bug", "create_issue", {}), ("duplicate", "comment", {"duplicate_of": 640})])
def test_an_issue_moved_during_the_github_step_gets_no_sentry_write(world, kind, op, extra):
    world.github.existing(640)
    write = getattr(world.github, op)

    def moving(*args, **kwargs):
        world.sentry.issues["4501"]["project"] = {"slug": "pe-backend"}
        return write(*args, **kwargs)

    setattr(world.github, op, moving)
    report = world.apply(verdict(kind, **extra))
    assert world.sentry.log == []
    assert report.skipped and not report.pending
    assert world.store().record(ORG, "4501").pending is None


def test_a_crash_while_closing_does_not_post_twice(world):
    # Aged out of the inbox, so only its backlog entry keeps it eligible.
    world.sentry.issues["4501"]["inbox"] = None
    world.store().add_backlog(ORG, "pe-frontend", "4501", NOW - timedelta(days=8))
    world.github.existing(640)
    store = world.store()

    def crash(*args):
        raise Crash()

    store.drop_backlog = crash
    with pytest.raises(Crash):
        sentry_apply.apply(world.run(), world.file(verdict("duplicate", duplicate_of=640)),
                           world.sentry, world.github, store)

    world.apply(verdict("duplicate", duplicate_of=640))
    assert world.github.count("comment") == 1
    assert len(world.sentry.texts["4501"]) == 1
    assert world.store().backlog_added(ORG, "4501") is None
    assert world.store().record(ORG, "4501").pending is None


def test_repo_issue_reads_one_issue_and_knows_a_missing_one(monkeypatch):
    calls = []

    def fake_run(args, cwd=None, env=None):
        calls.append(args)
        if args[-1].endswith("/9"):
            raise subprocess.CalledProcessError(
                1, args, stderr="gh: Not Found (HTTP 404)")
        if args[-1].endswith("/8"):
            raise subprocess.CalledProcessError(1, args, stderr="gh: HTTP 502")
        return json.dumps({"number": 7, "state": "closed", "body": None,
                           "labels": [{"name": "bug"}]})

    monkeypatch.setattr(github, "_run", fake_run)
    gh = github.GitHubClient()
    assert gh.repo_issue("o/r", 7) == {"number": 7, "state": "CLOSED", "body": "",
                                       "labels": ["bug"]}
    assert calls[0] == ["gh", "api", "repos/o/r/issues/7"]
    assert gh.repo_issue("o/r", 9) is None
    with pytest.raises(subprocess.CalledProcessError):
        gh.repo_issue("o/r", 8)


def test_repo_issue_raises_a_network_error_that_names_404(monkeypatch):
    def fake_run(args, cwd=None, env=None):
        raise subprocess.CalledProcessError(1, args, stderr=(
            'Get "https://api.github.com/repos/o/r/issues/404": dial tcp:'
            ' connect: connection refused'))

    monkeypatch.setattr(github, "_run", fake_run)
    with pytest.raises(subprocess.CalledProcessError):
        github.GitHubClient().repo_issue("o/r", 404)


def test_ending_an_attempt_keeps_another_projects_backlog_entry(world):
    world.sentry.noop.add("add_note")
    assert world.apply(verdict("bug")).pending
    world.sentry.noop.clear()
    # It moved to another mapped project, whose selection saved it.
    world.sentry.issues["4501"]["project"] = {"slug": "pe-backend"}
    added = NOW - timedelta(days=2)
    world.store().add_backlog(ORG, "pe-backend", "4501", added)

    assert world.resume().skipped
    assert world.store().record(ORG, "4501").pending is None
    assert world.store().backlog(ORG, "pe-backend") == {"4501": added}
