"""Edges of the Sentry apply path the acceptance tests leave out."""
import json
import subprocess
from datetime import timedelta

import pytest

from dispatcher import github, sentry_apply, sentry_client, sentry_text
from test_sentry_apply_acceptance import (NOW, ORG, World, client, fake_sentry_server,
                                          marker, sentry_issue, verdict)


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
    assert world.apply(verdict("bug")).pending
    assert world.store().record(ORG, "4501")["filed"] is None
    assert world.resume().pending == []
    assert len(world.github.created()) == 1
    assert world.store().record(ORG, "4501")["filed"] == 700


def test_a_created_issue_without_its_labels_stays_pending(world):
    create = world.github.create_issue
    world.github.create_issue = lambda repo, title, body, labels=(): create(
        repo, title, body, labels=("sentry-source",))
    assert world.apply(verdict("bug")).pending
    assert world.resume().pending
    assert len(world.github.created()) == 1 and world.sentry.log == []
    assert world.store().record(ORG, "4501")["filed"] is None


def test_a_created_issue_with_differently_cased_labels_completes(world):
    create = world.github.create_issue
    world.github.create_issue = lambda repo, title, body, labels=(): create(
        repo, title, body, labels=("Bug", "Sentry-Source"))
    assert world.apply(verdict("bug")).pending == []
    assert world.store().record(ORG, "4501")["filed"] == 700
    assert len(world.sentry.texts["4501"]) == 1


def test_a_marker_is_found_under_a_differently_cased_label(world):
    world.github.existing(655, labels=("Sentry-Source",), body=f"x\n\n{marker()}")
    assert world.apply(verdict("bug")).pending == []
    assert world.github.created() == []
    assert world.store().record(ORG, "4501")["filed"] == 655
