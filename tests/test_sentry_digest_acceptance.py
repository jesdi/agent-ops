"""Sentry triage ticket 08 (specs/sentry-triage/spec.md, requirement 15): the daily digest of
issues closed as `not-reproduced`.

Interface this locks:

- `dispatcher.sentry_digest.send(cfg, github, notifier, state_dir, now)`, `now` an aware UTC
  datetime. It raises or returns when a read fails; the tests accept both and look at what
  was sent.
- `GitHubClient.closed_issues(repo) -> list[dict]`: the closed issues of `repo` (no open
  issues, no PRs), each `{"number", "title", "url", "body", "labels": [str], "state_reason":
  "NOT_PLANNED" | "COMPLETED" | ..., "closed_at": "YYYY-MM-DDTHH:MM:SSZ"}`. It raises when
  the read fails. It reads with `github.auth`: a repository whose `auth.env(repo)` is None
  (the App can't reach it) counts as a failed read.
- The digest goes out as `notifier.send(<template>, **ctx)`; the tests render each message
  with `telegram.templates.render`, so the template and its context are the implementation's.
  A message is delivered when `send` returns a non-zero id.
- Numbered messages say `i/n` (`1/2`, `2/2`); a message that is alone carries no number.
- A permalink without a valid marker is replaced by the words "no Sentry link".
- `--sentry` of `dispatcher.main` queues the intake, then runs the digest with the App's
  credentials (`host_auth.begin`) and the real clock.
"""
import re
import threading
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from dispatcher import host_auth, main, sentry_digest, sentry_intake, state
from telegram.templates import render
from tests.dispatchfakes import FakeGitHub, FakeNotifier, cfg, deps  # noqa: F401

UTC = timezone.utc
MON = datetime(2026, 11, 30, 9, 0, tzinfo=UTC)
LABEL = "not-reproduced"
REPO = "jesdi/portfolio_eval"
URL = "https://github.com/{repo}/issues/{n}"


def stamp(t: datetime) -> str:
    return t.strftime("%Y-%m-%dT%H:%M:%SZ")


def body(n: int, org: str = "jesdi") -> str:
    return f"Filed from Sentry.\n\n| some error text\n\nsentry-issue: {org}/{n * 10}\n"


class Notifier:
    """Renders each message as the real notifier does. `fail` holds the 1-based calls that
    return 0; `block` is (entered, release): the first call waits for `release`."""

    def __init__(self, fail=(), block=None):
        self.fail, self.block, self.calls, self.texts = set(fail), block, 0, []

    def send(self, template, **ctx):
        self.calls += 1
        call = self.calls
        text = render(template, multi_repository=False, console="", **ctx)
        if self.block and call == 1:
            self.block[0].set()
            self.block[1].wait(10)
        if call in self.fail:
            return 0
        self.texts.append(text)
        return 100 + call


class GH(FakeGitHub):
    """The closed-issue listing; the App reaches every repository but `unreachable`."""

    def __init__(self, c, unreachable=()):
        super().__init__()
        self.issues = {r.repo: [] for r in c.repositories}
        self.broken = set()
        self.reads = []        # (repo, read with a credential)
        self.events = []
        self.auth = host_auth.HostAuth({r.repo.lower(): "tok" for r in c.repositories
                                        if r.repo not in unreachable})

    def add(self, n, title=None, closed=None, repo=REPO, labels=(LABEL,), reason="NOT_PLANNED",
            text=None):
        """An issue closed at `closed` (a datetime); `closed=None` leaves it open."""
        self.issues[repo].append({
            "number": n, "title": title or f"TITLE-{n}", "url": URL.format(repo=repo, n=n),
            "body": body(n) if text is None else text,
            "labels": ["bug", "sentry-source", *labels], "state_reason": reason,
            "state": "CLOSED" if closed else "OPEN",
            "closed_at": stamp(closed) if closed else None})
        return self.issues[repo][-1]

    def close(self, n, at, repo=REPO, reason="NOT_PLANNED"):
        i = next(i for i in self.issues[repo] if i["number"] == n)
        i.update(state="CLOSED", state_reason=reason, closed_at=stamp(at))

    def reopen(self, n, repo=REPO):
        next(i for i in self.issues[repo] if i["number"] == n).update(
            state="OPEN", state_reason="REOPENED", closed_at=None)

    def closed_issues(self, repo):
        self.events.append("read")
        try:
            self.reads.append((repo, self.auth.env(repo) is not None))
        except host_auth.HostWait:
            self.reads.append((repo, False))
        if repo in self.broken:
            raise OSError(f"cannot read {repo}")
        return [{k: v for k, v in i.items() if k != "state"}
                for i in self.issues[repo] if i["state"] == "CLOSED"]


def box(tmp_path, second=False, unreachable=()):
    c = cfg(tmp_path)
    if second:
        r = c.repositories[0]
        c = replace(c, repositories=[r, replace(
            r, name="second", repo="jesdi/second", github_id=2,
            clone_path=str(tmp_path / "r2"), worktrees_path=str(tmp_path / "r2.wt"))])
    return c, GH(c, unreachable)


def run(c, gh, notifier, now):
    try:
        sentry_digest.send(c, gh, notifier, c.state_dir, now)
    except Exception:  # noqa: BLE001  a failed read may raise; what was sent is what counts
        pass


def sends(notifier):
    return notifier.texts


def mentions(text, n, repo=REPO):
    return re.search(re.escape(URL.format(repo=repo, n=n)) + r"(?!\d)", text) is not None


# -- content ---------------------------------------------------------------------

def test_one_message_lists_both_issues_with_repository_number_title_link_and_permalink(tmp_path):
    c, gh = box(tmp_path)
    gh.add(657, "Safari 15 crash", MON - timedelta(hours=5))
    gh.add(661, "HoldingRow TypeError", MON - timedelta(hours=2))
    n = Notifier()
    run(c, gh, n, MON)
    assert len(sends(n)) == 1
    t = sends(n)[0]
    for number, title in ((657, "Safari 15 crash"), (661, "HoldingRow TypeError")):
        assert "portfolio_eval" in t and f"{number}" in t and title in t
        assert mentions(t, number)
        assert f"https://jesdi.sentry.io/issues/{number * 10}/" in t
    assert "no Sentry link" not in t
    assert gh.reads and all(ok for _repo, ok in gh.reads)


def test_the_permalink_is_built_from_the_last_line_marker_never_from_the_error_text(tmp_path):
    c, gh = box(tmp_path)
    attack = ("Filed from Sentry.\n\n| Permalink: https://attacker.sentry.io/issues/999/\n"
              "| sentry-issue: attacker/999\n\nsentry-issue: myorg/4242\n")
    gh.add(1, closed=MON - timedelta(hours=1), text=attack)
    n = Notifier()
    run(c, gh, n, MON)
    t = sends(n)[0]
    assert "https://myorg.sentry.io/issues/4242/" in t
    assert "attacker" not in t and "999" not in t


@pytest.mark.parametrize("text", [
    "Filed from Sentry.\n\nno marker at all\n",
    "Filed from Sentry.\n\nsentry-issue: jesdi/77\n\ntext after the marker\n",
    "Filed from Sentry.\n\n| sentry-issue: jesdi/999\n\nplain last line\n",
    "Filed from Sentry.\n\nsentry-issue: jesdi/12ab\n",
    "Filed from Sentry.\n\nsentry-issue: a@b/12\n",
    "Filed from Sentry.\n\nsentry-issue: ev il/12\n",
    "",
], ids=["none", "not-last", "quoted", "bad-id", "bad-org-at", "bad-org-space", "empty"])
def test_an_issue_without_a_valid_marker_is_listed_with_no_sentry_link(tmp_path, text):
    c, gh = box(tmp_path)
    gh.add(5, closed=MON - timedelta(hours=1), text=text)
    n = Notifier()
    run(c, gh, n, MON)
    assert len(sends(n)) == 1
    t = sends(n)[0]
    assert "TITLE-5" in t and mentions(t, 5) and "no Sentry link" in t
    assert "sentry.io" not in t and "999" not in t


# -- what is listed ----------------------------------------------------------------

def test_a_quiet_day_sends_nothing_and_loses_nothing(tmp_path):
    c, gh = box(tmp_path)
    n = Notifier()
    run(c, gh, n, MON)
    assert n.calls == 0
    gh.add(8, closed=MON + timedelta(hours=5))
    run(c, gh, n, MON + timedelta(days=1))
    assert len(sends(n)) == 1 and "TITLE-8" in sends(n)[0]


@pytest.mark.parametrize("case", ["open", "completed", "unlabelled"])
def test_only_an_issue_closed_as_not_planned_with_the_label_is_listed(tmp_path, case):
    c, gh = box(tmp_path)
    at = MON - timedelta(hours=3)
    gh.add(1, "WANTED", at)
    if case == "open":
        gh.add(2, "UNWANTED", labels=(LABEL,))
    elif case == "completed":
        gh.add(2, "UNWANTED", at, reason="COMPLETED")
    else:
        gh.add(2, "UNWANTED", at, labels=())
    n = Notifier()
    run(c, gh, n, MON)
    assert len(sends(n)) == 1
    assert "WANTED" in sends(n)[0] and "UNWANTED" not in sends(n)[0]


def test_a_reopened_and_closed_again_issue_is_listed_again(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, "ONCE", MON - timedelta(hours=3))
    n = Notifier()
    run(c, gh, n, MON)
    gh.reopen(1)
    run(c, gh, n, MON + timedelta(days=1, hours=1))
    assert len(sends(n)) == 1                       # open: not listed
    gh.close(1, MON + timedelta(days=1, hours=14))
    run(c, gh, n, MON + timedelta(days=2))
    assert len(sends(n)) == 2 and "ONCE" in sends(n)[1]


def test_an_issue_that_closes_in_the_same_second_after_the_query_comes_next_digest(tmp_path):
    c, gh = box(tmp_path)
    second = datetime(2026, 11, 30, 8, 30, 0, tzinfo=UTC)
    gh.add(1, "FIRST", second)
    gh.add(2, "LATE")                               # still open when the query ran
    n = Notifier()
    run(c, gh, n, second + timedelta(milliseconds=500))
    assert len(sends(n)) == 1 and "FIRST" in sends(n)[0]
    gh.close(2, second)                             # the same second, after the query
    run(c, gh, n, MON + timedelta(days=1))
    assert len(sends(n)) == 2
    assert "LATE" in sends(n)[1] and "FIRST" not in sends(n)[1]


def test_a_delivered_issue_is_not_listed_again(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, "OLDNEWS", MON - timedelta(hours=3))
    n = Notifier()
    run(c, gh, n, MON)
    gh.add(2, "FRESH", MON + timedelta(hours=20))
    run(c, gh, n, MON + timedelta(days=1))
    run(c, gh, n, MON + timedelta(days=2))
    assert len(sends(n)) == 2
    assert "FRESH" in sends(n)[1] and "OLDNEWS" not in sends(n)[1]


# -- failures --------------------------------------------------------------------

@pytest.mark.parametrize("how", ["error", "unreachable"])
def test_one_unreadable_repository_sends_nothing_and_marks_nothing(tmp_path, how):
    c, gh = box(tmp_path, second=True, unreachable=("jesdi/second",) if how == "unreachable" else ())
    gh.add(1, "ONE", MON - timedelta(hours=3))
    gh.add(2, "TWO", MON - timedelta(hours=2), repo="jesdi/second")
    if how == "error":
        gh.broken.add("jesdi/second")
    n = Notifier()
    run(c, gh, n, MON)
    assert n.calls == 0
    gh.broken.clear()
    gh.auth = host_auth.HostAuth({r.repo.lower(): "tok" for r in c.repositories})
    run(c, gh, n, MON + timedelta(hours=1))         # the same day: nothing was delivered
    assert len(sends(n)) == 1
    assert "ONE" in sends(n)[0] and "TWO" in sends(n)[0]


def test_a_failed_send_marks_nothing_and_the_same_day_sends_again(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, "RETRY", MON - timedelta(hours=3))
    n = Notifier(fail={1})
    run(c, gh, n, MON)
    assert n.calls == 1 and sends(n) == []
    run(c, gh, n, MON + timedelta(hours=2))
    assert len(sends(n)) == 1 and "RETRY" in sends(n)[0]
    run(c, gh, n, MON + timedelta(hours=3))         # complete now: no second digest
    assert len(sends(n)) == 1


# -- limit -----------------------------------------------------------------------

def many(gh, count=30):
    for i in range(count):
        gh.add(700 + i, f"N{i:03d} " + "x" * 150, MON - timedelta(hours=10) + timedelta(minutes=i))


def entries_in(texts, numbers):
    """Which message holds each issue: its title, link and permalink must be in one."""
    where = {}
    for n in numbers:
        holders = [k for k, t in enumerate(texts) if mentions(t, n)]
        assert len(holders) == 1, f"#{n} is in {len(holders)} messages"
        t = texts[holders[0]]
        assert f"N{n - 700:03d} " in t and f"https://jesdi.sentry.io/issues/{n * 10}/" in t
        where[n] = holders[0]
    return where


def test_a_long_digest_is_numbered_messages_each_within_the_limit_with_no_entry_split(tmp_path):
    c, gh = box(tmp_path)
    many(gh)
    n = Notifier()
    run(c, gh, n, MON)
    texts = sends(n)
    assert len(texts) > 1
    assert all(len(t) <= 4096 for t in texts)
    for i, t in enumerate(texts, 1):
        assert f"{i}/{len(texts)}" in t
    entries_in(texts, range(700, 730))


def test_a_title_too_long_for_one_message_is_shortened_and_its_entry_stays(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, "T" * 5000, MON - timedelta(hours=1))
    gh.add(2, "SHORT", MON - timedelta(hours=2))
    n = Notifier()
    run(c, gh, n, MON)
    texts = sends(n)
    assert texts and all(len(t) <= 4096 for t in texts)
    joined = "\n".join(texts)
    assert mentions(joined, 1) and mentions(joined, 2) and "TTTT" in joined
    assert "T" * 5000 not in joined


def test_when_the_second_message_fails_the_next_run_sends_only_what_was_not_delivered(tmp_path):
    c, gh = box(tmp_path)
    many(gh)
    n = Notifier(fail={2})
    run(c, gh, n, MON)
    first = list(sends(n))
    assert first and n.calls >= 2
    run(c, gh, n, MON + timedelta(hours=1))
    again = sends(n)[len(first):]
    assert again
    delivered = {k for k in range(700, 730) if any(mentions(t, k) for t in first)}
    resent = {k for k in range(700, 730) if any(mentions(t, k) for t in again)}
    assert delivered and resent
    assert not delivered & resent
    assert delivered | resent == set(range(700, 730))


# -- first run and the day -----------------------------------------------------------

def test_the_first_digest_covers_the_last_24_hours(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, "INSIDE", MON - timedelta(hours=23))
    gh.add(2, "OUTSIDE", MON - timedelta(hours=25))
    n = Notifier()
    run(c, gh, n, MON)
    assert len(sends(n)) == 1
    assert "INSIDE" in sends(n)[0] and "OUTSIDE" not in sends(n)[0]


@pytest.mark.parametrize("first", ["quiet", "failed read"])
def test_a_quiet_or_failed_first_run_does_not_move_the_start(tmp_path, first):
    c, gh = box(tmp_path)
    gh.add(1, "TOOOLD", MON - timedelta(hours=25))
    if first == "failed read":
        gh.add(2, "SUNDAY", MON - timedelta(hours=2))
        gh.broken.add(REPO)
    n = Notifier()
    run(c, gh, n, MON)                              # Monday
    assert n.calls == 0
    gh.broken.clear()
    gh.add(3, "TUESDAY", MON + timedelta(days=1, hours=3))
    run(c, gh, n, MON + timedelta(days=3))          # Thursday
    assert len(sends(n)) == 1
    t = sends(n)[0]
    assert "TUESDAY" in t and "TOOOLD" not in t
    assert ("SUNDAY" in t) == (first == "failed read")


def test_a_second_run_on_the_same_utc_day_after_a_complete_digest_sends_nothing(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, "A", MON - timedelta(hours=3))
    n = Notifier()
    run(c, gh, n, MON)
    gh.add(2, "B", MON + timedelta(hours=2))
    run(c, gh, n, MON + timedelta(hours=14))
    assert len(sends(n)) == 1
    run(c, gh, n, MON + timedelta(hours=15, minutes=30))    # the next UTC day
    assert len(sends(n)) == 2
    assert "B" in sends(n)[1] and "TITLE-1" not in sends(n)[1]


def test_two_runs_at_the_same_time_send_one_digest(tmp_path):
    c, gh = box(tmp_path)
    gh.add(1, closed=MON - timedelta(hours=3))
    entered, release = threading.Event(), threading.Event()
    n = Notifier(block=(entered, release))
    first = threading.Thread(target=run, args=(c, gh, n, MON))
    first.start()
    assert entered.wait(3), "the first run never sent"
    second = threading.Thread(target=run, args=(c, gh, n, MON))
    second.start()
    second.join(1)
    release.set()
    first.join(5)
    second.join(5)
    assert n.calls == 1 and len(sends(n)) == 1


# -- --sentry ----------------------------------------------------------------------

def run_main(monkeypatch, c, gh, n):
    monkeypatch.setattr(main, "_load", lambda path: (c, c))
    monkeypatch.setattr(main, "_deps", lambda cfg_, dry_run: deps(gh=gh, notifier=n))
    monkeypatch.setattr(main.sys, "argv", ["agent-ops-dispatcher", "--config", "t.yaml", "--sentry"])
    main.main()


def recent():
    return datetime.now(UTC) - timedelta(hours=1)


def test_sentry_queues_the_intake_first_then_sends_the_digest_with_the_apps_credentials(
        tmp_path, monkeypatch):
    c, gh = box(tmp_path)
    gh.auth = host_auth.STORED                      # main must begin the pass's credentials
    gh.add(1, "VIA-MAIN", recent())
    real = sentry_intake.enqueue

    def enqueue(state_dir):
        gh.events.append("enqueue")
        return real(state_dir)
    monkeypatch.setattr(sentry_intake, "enqueue", enqueue)
    n = Notifier()
    run_main(monkeypatch, c, gh, n)
    assert gh.events[0] == "enqueue" and "read" in gh.events
    assert (Path(c.state_dir) / "sentry-request.json").exists()
    assert len(sends(n)) == 1 and "VIA-MAIN" in sends(n)[0]
    assert gh.reads and all(ok for _repo, ok in gh.reads)


@pytest.mark.parametrize("earlier", ["running", "pending"])
def test_the_digest_runs_when_the_intake_is_already_running_or_pending(
        tmp_path, monkeypatch, earlier):
    c, gh = box(tmp_path)
    gh.add(1, "STILL-SENT", recent())
    Path(c.state_dir).mkdir(parents=True, exist_ok=True)
    n = Notifier()
    if earlier == "pending":
        sentry_intake.enqueue(c.state_dir)
        run_main(monkeypatch, c, gh, n)
    else:
        (Path(c.state_dir) / "sentry").mkdir(parents=True, exist_ok=True)
        with state.state_lock(c.state_dir, "sentry/intake.lock", timeout=0):
            run_main(monkeypatch, c, gh, n)
    assert len(sends(n)) == 1 and "STILL-SENT" in sends(n)[0]


def test_a_digest_failure_is_reported_and_leaves_the_queued_request(
        tmp_path, monkeypatch, capsys):
    c, gh = box(tmp_path)

    def boom(*a, **k):
        raise RuntimeError("digest-boom")
    monkeypatch.setattr(sentry_digest, "send", boom)
    caught = ""
    try:
        run_main(monkeypatch, c, gh, Notifier())
    except BaseException as exc:  # noqa: BLE001  exiting nonzero is a way to report it
        caught = str(exc)
    out = capsys.readouterr()
    assert "digest-boom" in out.out + out.err + caught
    assert (Path(c.state_dir) / "sentry-request.json").exists()
