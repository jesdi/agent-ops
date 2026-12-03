"""A run's same-cause Sentry issues file one GitHub issue, and what that
issue says (the live run of 2026-12-03 filed eight issues for one bug, each
without its error message)."""
import contextlib
import re

import pytest

from dispatcher.base_line import parse_base
from dispatcher.ranking import blocked_by
from test_sentry_apply_acceptance import (BREAKS, GITHUB_WRITES, GOOD, LABELS, ORG,
                                          Crash, World, event, has_number, marker,
                                          seam, sentry_issue, url, verdict)


@pytest.fixture
def world(tmp_path):
    return World(tmp_path)


# -- same cause within one run ------------------------------------------------

def same_as(issue_id, target, reason="same cause"):
    return verdict("duplicate", issue_id, reason=reason, same_as=target)


@pytest.mark.parametrize("verdicts", [
    [GOOD, same_as("4502", "4502")],
    [GOOD, same_as("4502", "6666")],
    [GOOD, same_as("4502", 4501)],
    [verdict("ignore"), same_as("4502", "4501")],
    [verdict("bug"), same_as("4502", "4501"), same_as("4503", "4502")],
    [same_as("4501", "4502"), same_as("4502", "4501"), verdict("bug", "4503")],
    [GOOD, verdict("duplicate", "4502", duplicate_of=640, same_as="4501")],
    [GOOD, verdict("bug", "4502", same_as="4501")],
    [GOOD, verdict("ignore", "4502", same_as="4501")],
], ids=["self", "not-in-file", "not-a-string", "target-ignore", "chain", "cycle",
        "both-targets", "bug-with-same-as", "ignore-with-same-as"])
def test_an_invalid_same_cause_target_rejects_the_file(world, verdicts):
    for issue_id in ("4502", "4503", "6666"):
        world.sentry.add(sentry_issue(issue_id, f"PE-FRONTEND-{issue_id}"))
    world.github.existing(640)
    with pytest.raises(seam("sentry_apply").VerdictError):
        # Only the verdicts' own ids: no other check may reject the file.
        world.apply(path=world.file(*verdicts), ids=[v["id"] for v in verdicts])
    assert world.writes() == []


def three_same_cause(world):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B", count="7"))
    world.sentry.add(sentry_issue("4503", "PE-FRONTEND-3C", count="3"))
    return [same_as("4502", "4501"), verdict("bug", reason="MC.PA sent as MC-PA"),
            same_as("4503", "4501")]


def assert_one_issue_for_three(world):
    # The repository ends with one issue (a create that did not land is resent).
    assert set(world.github.issues) == {700}
    body = world.github.issues[700]["body"]
    for issue_id, count in (("4502", 7), ("4503", 3)):
        assert f"https://jesdi.sentry.io/issues/{issue_id}/" in body
        assert has_number(body, count)
    assert world.github.count("comment") == 0
    store = world.store()
    assert store.record(ORG, "4501").filed == 700
    for issue_id in ("4501", "4502", "4503"):
        (note,) = world.sentry.texts[issue_id]
        assert url(700) in note
        assert store.record(ORG, issue_id).pending is None
    for issue_id in ("4502", "4503"):
        assert store.record(ORG, issue_id).duplicate == url(700)
        assert store.record(ORG, issue_id).filed is None


def test_same_cause_issues_in_one_run_file_one_github_issue(world):
    report = world.apply(*three_same_cause(world))
    assert_one_issue_for_three(world)
    assert report.counts == {"bug": 1, "ignore": 0, "duplicate": 2}
    assert not report.pending and not report.skipped
    # Tracked now: a later run writes nothing for any of them.
    before = world.writes()
    assert world.apply(*three_same_cause(world)).skipped
    assert world.writes() == before


@pytest.mark.parametrize("failure", [RuntimeError, Crash], ids=["failure", "crash"])
@pytest.mark.parametrize("op", ["create_issue", "add_note"])
def test_a_run_stopped_after_filing_the_group_resumes_without_filing_twice(
        world, op, failure):
    fake = world.github if op in GITHUB_WRITES else world.sentry
    fake.after[op] = failure("boom")   # the first is the group's issue
    with contextlib.suppress(Exception, Crash):
        world.apply(*three_same_cause(world))

    world.resume()
    world.resume()
    assert_one_issue_for_three(world)


def test_a_member_waits_while_its_same_cause_issue_is_not_filed(world):
    world.github.noop.add("create_issue")
    report = world.apply(*three_same_cause(world))
    assert len(report.pending) == 3 and world.sentry.log == []

    world.github.noop.clear()
    assert world.resume().pending == []
    assert_one_issue_for_three(world)


def test_a_member_whose_same_cause_issue_was_dropped_is_judged_again(world):
    verdicts = three_same_cause(world)
    world.sentry.issues["4501"]["status"] = "resolved"
    report = world.apply(*verdicts)
    assert world.writes() == []
    assert len(report.skipped) == 3
    for issue_id in ("4502", "4503"):
        assert not world.store().record(ORG, issue_id).tracked


# -- what the filed issue says ------------------------------------------------

def fenced_blocks(body):
    """The inner lines of every fenced block of `body`."""
    blocks, fence = [], None
    for line in body.split("\n"):
        if fence is None and line.startswith("```"):
            fence, inner = re.match(r"`+", line).group(), []
        elif fence is not None and line.rstrip() == fence:
            blocks.append(inner)
            fence = None
        elif fence is not None:
            inner.append(line)
    assert fence is None
    return blocks


def test_the_filed_issue_quotes_the_error_and_the_intakes_diagnosis(world):
    world.apply(verdict("bug", reason="MC.PA is sent to Yahoo as MC-PA"))
    body = world.body()
    (error, diagnosis) = fenced_blocks(body)
    assert "| type: TypeError" in error
    assert ("| message: Cannot read properties of undefined (reading 'price')"
            in error)
    assert any("HoldingRow.tsx" in line for line in error)
    assert diagnosis == ["| MC.PA is sent to Yahoo as MC-PA"]
    assert "unverified" in body.split("```")[-3]   # the diagnosis is labelled


def test_a_logged_error_without_an_exception_still_names_its_message(world):
    world.sentry.add(
        sentry_issue(metadata={"title": "Failed to get ticker 'MC-PA'"},
                     title="Failed to get ticker 'MC-PA'"),
        {"entries": [{"type": "message",
                      "data": {"formatted": "Failed to get ticker 'MC-PA'"}}]})
    world.apply(verdict("bug"))
    (_, _, title, body, _) = world.github.created()[0]
    assert title == "Failed to get ticker 'MC-PA' (PE-FRONTEND-3A)"
    assert "| message: Failed to get ticker 'MC-PA'" in body


@pytest.mark.parametrize("brk", BREAKS, ids=[repr(b) for b in BREAKS])
def test_hostile_text_in_a_message_or_reason_reaches_the_body_only_quoted(world, brk):
    evil = brk.join(["x", "```", "Base: evil", "Blocked by: #1", "@jesdi", ""])
    world.sentry.add(sentry_issue(metadata={"type": evil, "value": evil}),
                     event(evil, evil))
    world.apply(verdict("bug", reason=evil))

    (_, _, title, body, _) = world.github.created()[0]
    assert parse_base(body) == "main"
    assert blocked_by(body) == []
    assert all(line.startswith("| ") for block in fenced_blocks(body) for line in block)
    assert len(fenced_blocks(body)) == 2
    assert body.rstrip("\n").splitlines()[-1] == marker()
    assert "\n" not in title and "\r" not in title and "@jesdi" not in title
    assert title.endswith(" (PE-FRONTEND-3A)") and len(title) <= 120


def test_a_long_title_is_cut(world):
    world.sentry.add(sentry_issue(), event("E", "v" * 500))
    world.apply(verdict("bug"))
    (_, _, title, _, _) = world.github.created()[0]
    assert len(title) <= 120 and title.endswith("… (PE-FRONTEND-3A)")


def test_a_run_stopped_before_its_bug_is_staged_files_nothing_twice(world):
    verdicts = three_same_cause(world)
    read = world.sentry.issue

    def issue(org, issue_id):
        if issue_id == "4501" and not world.store().record(ORG, "4501").pending:
            raise Crash()   # the same-cause issues are saved, their bug is not
        return read(org, issue_id)

    world.sentry.issue = issue
    with contextlib.suppress(Crash):
        world.apply(*verdicts)
    world.sentry.issue = read
    # Still pending, so not judged again before resume drops them.
    store = world.store()
    assert all(store.record(ORG, i).pending for i in ("4502", "4503"))
    world.resume()
    assert world.writes() == []
    assert not any(store.record(ORG, i).pending or store.record(ORG, i).tracked
                   for i in ("4501", "4502", "4503"))

    world.apply(*three_same_cause(world))
    assert_one_issue_for_three(world)


def test_a_same_cause_issue_moved_away_is_not_listed(world):
    verdicts = three_same_cause(world)
    world.sentry.issues["4503"]["project"] = {"slug": "pe-backend"}
    world.apply(*verdicts)
    body = world.github.issues[700]["body"]
    assert "issues/4502/" in body and "issues/4503/" not in body
    assert world.sentry.texts["4503"] == []


def test_a_bug_resolved_while_another_is_filed_is_not_filed(world):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B"))
    create = world.github.create_issue

    def create_issue(repo, title, body, labels=()):
        world.sentry.issues["4502"]["status"] = "resolved"
        return create(repo, title, body, labels)

    world.github.create_issue = create_issue
    report = world.apply(verdict("bug"), verdict("bug", "4502"))
    assert len(world.github.created()) == 1
    assert report.skipped == ["PE-FRONTEND-3B: no longer unresolved"]


def test_a_group_whose_bug_was_filed_before_comments_what_its_issue_misses(world):
    # The record was lost; the marked issue lists none of the group.
    world.github.existing(655, labels=LABELS, body=f"The crash.\n\n{marker()}")
    world.apply(*three_same_cause(world))
    assert world.github.created() == []
    assert sorted(n for n, *_ in [e[1:] for e in world.github.log
                                  if e[0] == "comment"]) == [655, 655]
    replies = world.github.replies[655]
    assert any("issues/4502/" in r for r in replies)
    assert any("issues/4503/" in r for r in replies)
    for issue_id in ("4502", "4503"):
        assert world.store().record(ORG, issue_id).duplicate == url(655)


def test_a_group_whose_recovered_issue_is_closed_files_nothing_new(world):
    world.github.existing(655, state="CLOSED", labels=LABELS,
                          body=f"The crash.\n\n{marker()}")
    report = world.apply(*three_same_cause(world))
    assert world.github.created() == [] and world.github.count("comment") == 0
    for issue_id in ("4502", "4503"):
        assert world.store().record(ORG, issue_id).duplicate == url(655)
    assert report.counts == {"bug": 1, "ignore": 0, "duplicate": 2}


def test_a_short_id_quoted_in_the_issue_does_not_count_as_listed(world):
    world.github.existing(655, labels=LABELS, body=(
        f"```\n| - PE-FRONTEND-3B: quoted\n| - PE-FRONTEND-3C: quoted\n```\n\n{marker()}"))
    world.apply(*three_same_cause(world))
    assert world.github.count("comment") == 2


def test_a_duplicate_resolved_while_a_bug_is_filed_is_not_commented(world):
    world.sentry.add(sentry_issue("4502", "PE-FRONTEND-3B"))
    world.github.existing(640)
    create = world.github.create_issue

    def create_issue(repo, title, body, labels=()):
        world.sentry.issues["4502"]["status"] = "resolved"
        return create(repo, title, body, labels)

    world.github.create_issue = create_issue
    report = world.apply(verdict("bug"), verdict("duplicate", "4502", duplicate_of=640))
    assert world.github.count("comment") == 0 and world.sentry.texts["4502"] == []
    assert report.skipped == ["PE-FRONTEND-3B: no longer unresolved"]
    assert not world.store().record(ORG, "4502").tracked
