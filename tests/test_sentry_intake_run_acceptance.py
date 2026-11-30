"""Sentry triage ticket 03 (specs/sentry-triage/spec.md, requirements 1-3, 9,
18): run one Sentry intake end to end.

Interface this locks:

- `sentry_intake.run(cfg, state_dir, edges) -> str`: "done", "not admitted" (no
  Anthropic `models.triage` entry is admitted: the caller keeps its request) or
  "already running".
- `sentry_intake.Edges(run, secret, sentry, github, app, admit, notifier, now)`:
  - `run(argv, env=..., **kw)`: the container runner, like `subprocess.run`;
  - `secret(name) -> str`: reads `SENTRY_READ_TOKEN` and `SENTRY_WRITE_TOKEN`;
  - `sentry(token)`: a client with `sentry_client.SentryClient`'s methods;
  - `github`: one client with `github.GitHubClient`'s `repo_issues`,
    `create_issue`, `comments`, `comment` and its `auth` attribute
    (`host_auth.HostAuth`), which the run sets from `app`;
  - `app`: a `github_app.Client`;
  - `admit(model_id) -> bool`: the usage gate;
  - `notifier.send(template, **ctx)`: `telegram.notify.Notifier`;
  - `now()`: an aware datetime.
- The run directory, mounted at /intake: the session finds `prompt.md` and
  `issues.json` (`{"issues": [{"id": ...}, ...]}`) there, and writes
  `verdicts.json` (the format `sentry_apply` reads).
- A Sentry issue's `inbox.date_added` is when it entered review.
- The report gives each verdict count next to its verdict name.
"""
import contextlib
import copy
import importlib
import json
import os
import re
import shlex
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from dispatcher import host_auth, state
from dispatcher.config import parse_config
from dispatcher.sentry_client import SentryError
from dispatcher.sentry_store import Store
from telegram.templates import render
from tests.test_host_installation_tokens_acceptance import FakeApp

NOW = datetime(2026, 11, 30, 4, 0, tzinfo=timezone.utc)
ORG, FRONT, BACK = "jesdi", "pe-frontend", "pe-backend"
REPO, OTHER_REPO = "jesdi/portfolio_evaluator", "jesdi/billing"
READ, WRITE = "sntryu-read-SECRET", "sntryu-write-SECRET"
MCP_TOOLS = {"get_issue_details", "get_event_stacktrace", "get_issue_breadcrumbs",
             "get_issue_activity", "get_issue_tag_values"}


def seam():
    try:
        return importlib.import_module("dispatcher.sentry_intake")
    except ModuleNotFoundError as e:
        if e.name != "dispatcher.sentry_intake":
            raise
        pytest.fail("behavior missing: there is no dispatcher.sentry_intake",
                    pytrace=False)


def iso(moment):
    return moment.strftime("%Y-%m-%dT%H:%M:%SZ")


class FakeSentry:
    """Sentry itself. `client(token)` is what `edges.sentry` returns."""

    def __init__(self):
        self.issues, self.notes_by_id = {}, {}
        self.calls = []             # (operation, org, id or slug, token)
        self.written = []           # (operation, id, token) of writes that landed
        self.down = {}              # org -> status every call on it answers
        self.revoked = set()        # (org, token): calls with it answer 401
        self.fail = {}              # (operation, id or slug) -> status

    def add(self, issue_id, slug=FRONT, count=1, org=ORG, short=None, **over):
        self.issues[issue_id] = {
            "id": issue_id, "shortId": short or f"{slug.upper()}-{issue_id}",
            "title": f"TITLE-{issue_id}",
            "permalink": f"https://{org}.sentry.io/issues/{issue_id}/",
            "count": str(count), "userCount": 1, "status": "unresolved",
            "substatus": "new", "project": {"slug": slug}, "org": org,
            "inbox": {"reason": 0, "date_added": iso(NOW - timedelta(days=1))},
            "firstRelease": {"version": "sha-0fd0461e"},
            "metadata": {"type": "TypeError", "value": f"MESSAGE-{issue_id}"},
            **over}
        self.notes_by_id.setdefault(issue_id, [])

    def client(self, token):
        return Client(self, token)

    def touched(self, issue_id):
        return [w for w in self.written if w[1] == issue_id]


class Client:
    def __init__(self, server, token):
        self.server, self.token = server, token

    def _call(self, op, org, key):
        s = self.server
        s.calls.append((op, org, key, self.token))
        status = s.down.get(org) or s.fail.get((op, key))
        if (org, self.token) in s.revoked:
            status = 401
        if status:
            raise SentryError(f"{status} on {op}", status=status)

    def list_issues(self, org, project):
        self._call("list_issues", org, project)
        # Least frequent first: the choice of the top 20 is not the server's.
        return sorted((copy.deepcopy(i) for i in self.server.issues.values()
                       if i["org"] == org and i["project"]["slug"] == project
                       and i["status"] == "unresolved" and i["inbox"]),
                      key=lambda i: int(i["count"]))

    def issue(self, org, issue_id):
        self._call("issue", org, issue_id)
        return copy.deepcopy(self.server.issues[issue_id])

    def latest_event(self, org, issue_id):
        self._call("latest_event", org, issue_id)
        return {"entries": []}

    def notes(self, org, issue_id):
        self._call("notes", org, issue_id)
        return [{"id": str(n), "data": {"text": t}}
                for n, t in enumerate(self.server.notes_by_id[issue_id])]

    def _write(self, op, org, issue_id):
        self._call(op, org, issue_id)
        self.server.written.append((op, issue_id, self.token))

    def add_note(self, org, issue_id, text):
        self._write("add_note", org, issue_id)
        self.server.notes_by_id[issue_id].append(text)

    def mark_reviewed(self, org, issue_id):
        self._write("mark_reviewed", org, issue_id)
        self.server.issues[issue_id]["inbox"] = None

    def archive(self, org, issue_id):
        self._write("archive", org, issue_id)
        self.server.issues[issue_id].update(
            status="ignored", substatus="archived_until_escalating", inbox=None)


class FakeGitHub:
    def __init__(self):
        self.auth = host_auth.STORED
        self.issues = {}            # repo -> {number: row}
        self.calls = []             # (operation, repo, token; None = stored auth)
        self.created = []           # (repo, number)
        self.replies = {}
        self.next = 700
        self.fail_create = False
        self.fail_comment = False

    def _call(self, op, repo):
        self.calls.append((op, repo, (self.auth.env(repo) or {}).get("GH_TOKEN")))

    def existing(self, repo, number, title, state="OPEN", labels=(), body=""):
        self.issues.setdefault(repo, {})[number] = {
            "id": f"I_{number}", "number": number, "title": title,
            "url": f"https://github.com/{repo}/issues/{number}", "body": body,
            "state": state, "labels": list(labels), "repository": repo}

    def repo_issues(self, repo):
        self._call("repo_issues", repo)
        return copy.deepcopy(list(self.issues.get(repo, {}).values()))

    def create_issue(self, repo, title, body, labels=()):
        self._call("create_issue", repo)
        if self.fail_create:
            raise RuntimeError("gh: HTTP 502")
        number, self.next = self.next, self.next + 1
        self.existing(repo, number, title, labels=labels, body=body)
        self.created.append((repo, number))
        return number

    def comments(self, repo, number):
        self._call("comments", repo)
        return list(self.replies.get((repo, number), []))

    def comment(self, repository, number, body):
        self._call("comment", repository.repo)
        if self.fail_comment:
            raise RuntimeError("gh: HTTP 502")
        self.replies.setdefault((repository.repo, number), []).append(body)


class Notifier:
    def __init__(self):
        self.texts = []

    def send(self, template, **ctx):
        self.texts.append(render(template, **ctx))
        return len(self.texts)


class Session:
    """What the runner saw of one container start."""

    def __init__(self, argv, env):
        self.argv, self.env = argv, env
        self.words = []
        for arg in argv:
            for word in shlex.split(arg):
                flag, eq, value = word.partition("=")
                self.words += [flag, value] if eq and flag.startswith("--") else [word]
        self.mounts = {}            # destination -> source
        for flag, value in zip(argv, argv[1:]):
            if flag in ("-v", "--volume"):
                source, dest = shlex.split(value)[0].split(":")[:2]
                self.mounts[dest] = source
        self.dir = Path(self.mounts["/intake"])
        self.files = {p.name: p.read_text() for p in self.dir.iterdir() if p.is_file()}
        self.ids = [str(i["id"]) for i in json.loads(self.files["issues.json"])["issues"]]

    def values(self, flag):
        """The words that follow `flag`, up to the next flag or redirect."""
        assert flag in self.words, f"{flag} is not in the command: {self.words}"
        out = []
        for word in self.words[self.words.index(flag) + 1:]:
            if word.startswith(("-", "<", ">", "|", ";", "&", "2>")):
                break
            out += [part for part in word.split(",") if part]
        return out


def ignore_all(session):
    return [{"id": i, "verdict": "ignore", "reason": "noise"} for i in session.ids]


def bug_all(session):
    return [{"id": i, "verdict": "bug", "reason": "real"} for i in session.ids]


def policy(triage):
    stage = ["claude-sonnet-5@medium"]
    return {"triage": triage, "untracked": "standard", "tracks": {"standard": {
        "when": "Any task.", "spec": stage, "plan": stage,
        "implement": stage, "review": stage}}}


class World:
    def __init__(self, tmp_path, slugs=(FRONT,), other=False, alpha=False,
                 triage=("claude-sonnet-5@medium",), pe_models=None):
        self.tmp = tmp_path
        self.state = tmp_path / "state"
        self.state.mkdir(exist_ok=True)
        projects = [self._project("pe", "portfolio_evaluator", REPO, 1,
                                  {"org": ORG, "projects": {
                                      s: "portfolio_evaluator" for s in slugs}},
                                  pe_models)]
        if other:
            projects.append(self._project("web", "billing", OTHER_REPO, 2,
                                          {"org": "acme", "projects": {"billing-api": "billing"}}))
        if alpha:
            projects.append(self._project("alpha", "analytics", "jesdi/analytics", 3, None))
        self.cfg = parse_config({"state_dir": str(self.state), "capacity": 1,
                                 "models": policy(list(triage)), "projects": projects})
        self.sentry, self.github, self.notifier = FakeSentry(), FakeGitHub(), Notifier()
        self.app = FakeApp(reached=(REPO, OTHER_REPO, "jesdi/analytics"))
        self.clock = NOW
        self.events = []            # ("secret", name) and ("session",), in order
        self.sessions = []
        self.admit = lambda model_id: True
        self.verdicts = ignore_all  # (Session) -> list, str (raw file) or None (no file)
        self.during = None          # called inside the session, before it ends

    def _project(self, name, repository, repo, number, sentry, models=None):
        row = {"name": name, "board": {"owner": "jesdi", "number": number},
               "repositories": [{
                   "name": repository, "repo": repo, "github_id": number,
                   "clone_path": f"/home/agent/repos/{repository}",
                   "worktrees_path": f"/home/agent/repos/{repository}.worktrees",
                   "gate_cmd": "make gate"}]}
        if sentry:
            row["sentry"] = sentry
        if models:
            row["models"] = models
        return row

    def _secret(self, name):
        self.events.append(("secret", name))
        return {"SENTRY_READ_TOKEN": READ, "SENTRY_WRITE_TOKEN": WRITE}.get(name, "")

    def _container(self, argv, **kw):
        if not any("--mcp-config" in arg for arg in argv):
            return subprocess.CompletedProcess(argv, 0, "", "")
        session = Session(list(argv), kw.get("env"))
        session.environ = dict(os.environ)
        self.sessions.append(session)
        self.events.append(("session",))
        if self.during:
            self.during(session)
        result = self.verdicts(session)
        if result is not None:
            text = result if isinstance(result, str) else json.dumps({"verdicts": result})
            (session.dir / "verdicts.json").write_text(text)
        return subprocess.CompletedProcess(argv, 0, "", "")

    def run(self):
        module = seam()
        return module.run(self.cfg, str(self.state), module.Edges(
            run=self._container, secret=self._secret, sentry=self.sentry.client,
            github=self.github, app=self.app, admit=lambda m: self.admit(m),
            notifier=self.notifier, now=lambda: self.clock))

    def report(self, project="pe"):
        """The one report of this agent-ops project."""
        named = [t for t in self.notifier.texts
                 if re.search(rf"(?<![\w/-]){project}(?![\w/-])", t)]
        assert len(named) == 1, self.notifier.texts
        return named[0]

    def leave_pending(self, issue_id="4501", verdicts=bug_all):
        """An earlier run whose first write failed (a bug's GitHub create, a
        duplicate's comment, an ignore's note): the verdict stays pending."""
        self.sentry.add(issue_id)
        self.verdicts = verdicts
        self.github.fail_create = self.github.fail_comment = True
        self.sentry.fail[("add_note", issue_id)] = 500
        self.run()
        assert list(Store(str(self.state)).pending(ORG, FRONT)) == [issue_id]
        self.verdicts = ignore_all
        self.github.fail_create = self.github.fail_comment = False
        del self.sentry.fail[("add_note", issue_id)]
        self.clock += timedelta(days=1)
        for log in (self.sentry.calls, self.sentry.written, self.github.calls,
                    self.github.created, self.notifier.texts, self.events, self.sessions):
            log.clear()


def counted(text, verdict, number):
    word = rf"{verdict}(?:s|d)?"
    return re.search(rf"\b{word}\b\W{{0,3}}{number}\b|\b{number}\b\W{{0,3}}{word}\b",
                     text, re.I)


def has_number(text, number):
    return re.search(rf"(?<![\w./-]){number}(?![\w/-]|\.\d)", text)


# -- which projects and issues ------------------------------------------------

def test_a_project_without_a_sentry_block_is_never_read_nor_reported(tmp_path):
    world = World(tmp_path, alpha=True)
    world.sentry.add("4501")
    assert world.run() == "done"

    assert {(org, key) for op, org, key, _ in world.sentry.calls
            if op == "list_issues"} == {(ORG, FRONT)}
    assert {org for _, org, _, _ in world.sentry.calls} == {ORG}
    assert "jesdi/analytics" not in {repo for _, repo, _ in world.github.calls}
    assert world.report("pe")
    assert not any("alpha" in t or "analytics" in t for t in world.notifier.texts)


def test_only_the_20_most_frequent_issues_reach_the_session(tmp_path):
    world = World(tmp_path)
    ids = [str(5000 + n) for n in range(1, 36)]
    for n, issue_id in enumerate(ids, 1):
        world.sentry.add(issue_id, count=n)      # counts "1".."35", as strings
    left, chosen = ids[:15], ids[15:]
    saved = []
    world.during = lambda s: saved.extend(
        i for i in left if Store(str(world.state)).backlog_added(ORG, i))
    world.run()

    (session,) = world.sessions
    assert sorted(session.ids) == chosen
    assert saved == left
    for issue_id in left:
        assert world.sentry.touched(issue_id) == []
        assert world.sentry.issues[issue_id]["inbox"]
        assert Store(str(world.state)).backlog_added(ORG, issue_id)
    for issue_id in chosen:
        assert world.sentry.issues[issue_id]["status"] == "ignored"
        assert Store(str(world.state)).backlog_added(ORG, issue_id) is None


def test_the_backlog_keeps_only_issues_that_aged_out_of_the_inbox(tmp_path):
    world = World(tmp_path)
    listed = [str(5000 + n) for n in range(20)]
    for n, issue_id in enumerate(listed):
        world.sentry.add(issue_id, count=100 + n)
    world.sentry.add("6001", count=1000, inbox=None)                     # aged out
    world.sentry.add("6002", count=2000, inbox=None)                     # reviewed
    world.sentry.add("6003", count=3000, inbox=None, status="resolved")
    store = Store(str(world.state))
    store.add_backlog(ORG, FRONT, "6001", NOW - timedelta(days=8))
    store.add_backlog(ORG, FRONT, "6002", NOW - timedelta(days=1))
    store.add_backlog(ORG, FRONT, "6003", NOW - timedelta(days=8))
    world.run()

    (session,) = world.sessions
    assert sorted(session.ids) == sorted(["6001", *listed[1:]])
    store = Store(str(world.state))
    for gone in ("6001", "6002", "6003"):
        assert store.backlog_added(ORG, gone) is None, gone
    assert store.backlog_added(ORG, listed[0])
    assert world.sentry.touched("6002") == world.sentry.touched("6003") == []


def test_a_reviewed_issue_is_not_sent_again_until_it_escalates(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")                # will be ignored, then escalates
    world.sentry.add("4502")                # filed, and so marked reviewed
    world.verdicts = lambda s: [
        {"id": i, "verdict": "bug" if i == "4502" else "ignore", "reason": "r"}
        for i in s.ids]
    world.run()
    assert sorted(world.sessions[0].ids) == ["4501", "4502"]
    assert world.sentry.issues["4502"]["inbox"] is None

    world.sentry.add("4503")
    world.clock += timedelta(days=1)
    world.verdicts = ignore_all
    world.run()
    assert world.sessions[1].ids == ["4503"]

    world.sentry.issues["4501"].update(
        status="unresolved", substatus="escalating",
        inbox={"reason": 3, "date_added": iso(world.clock)})
    world.clock += timedelta(days=1)
    world.run()
    assert world.sessions[2].ids == ["4501"]


# -- the container ------------------------------------------------------------

def test_the_container_is_restricted_to_read_write_and_five_mcp_tools(
        tmp_path, monkeypatch):
    monkeypatch.setenv("SENTRY_ACCESS_TOKEN", "ambient-access-token")
    world = World(tmp_path)
    world.sentry.add("4501")
    world.run()
    (session,) = world.sessions
    words = session.words

    assert "--restricted" in words and "--strict-mcp-config" in words
    assert "--safe-mode" not in words
    assert session.values("--tools") == ["Read", "Write"]
    assert session.values("--permission-mode") == ["dontAsk"]

    (config_path,) = session.values("--mcp-config")
    assert config_path.startswith("/intake/")
    config_text = (session.dir / Path(config_path).relative_to("/intake")).read_text()
    ((server, spec),) = json.loads(config_text)["mcpServers"].items()
    assert [spec["command"], *spec.get("args", [])] == [
        "sentry-mcp", f"{ORG}/{FRONT}", "--skills=inspect"]
    telemetry = (spec.get("env", {}).get("SENTRY_CLI_NO_TELEMETRY") == "1"
                 or "SENTRY_CLI_NO_TELEMETRY=1" in session.argv)
    assert telemetry
    assert READ not in config_text and WRITE not in config_text
    assert "TOKEN" not in config_text
    assert not any("npx" in word for word in [*words, config_text])

    assert sorted(session.values("--allowedTools")) == sorted(
        ["Read", "Write", *(f"mcp__{server}__{tool}" for tool in MCP_TOOLS)])

    assert ("-e", "SENTRY_AUTH_TOKEN") in zip(session.argv, session.argv[1:])
    assert session.env["SENTRY_AUTH_TOKEN"] == READ
    assert "SENTRY_ACCESS_TOKEN" not in session.env
    assert not any("SENTRY_ACCESS_TOKEN" in word for word in words)

    claude_home = str(world.state / "claude-home")
    for dest, source in session.mounts.items():
        assert (dest == "/intake"
                or (dest, source) == ("/root/.claude", claude_home)
                or (dest == "/usr/local/bin/claude"
                    and source.startswith(str(Path.home() / ".local")))), (source, dest)
        assert "gh" not in Path(dest).parts and ".config" not in Path(source).parts
        assert not source.startswith("/home/agent/repos")
        assert not (Path(source) == world.state
                    or Path(source).is_relative_to(world.state / "sentry"))
    assert session.dir.is_relative_to(world.state / "sentry-runs")
    assert len(session.dir.relative_to(world.state / "sentry-runs").parts) == 2


def test_tokens_stay_out_of_argv_environ_files_and_report(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.verdicts = bug_all
    world.run()
    (session,) = world.sessions
    github_tokens = [token for _, _, token in world.app.mints]
    assert github_tokens and world.github.created      # the secrets were in use

    secrets = [READ, WRITE, *github_tokens]
    files = [p.read_text() for p in (world.state / "sentry-runs").rglob("*") if p.is_file()]
    for secret in secrets:
        for text in [*session.argv, *session.environ.values(), *os.environ.values(),
                     *files, *world.notifier.texts]:
            assert secret not in text
    assert WRITE not in session.env.values()
    assert not set(github_tokens) & set(session.env.values())

    # Listing and prefetch use the read token, every write the write token.
    assert {t for op, _, _, t in world.sentry.calls
            if op in ("list_issues", "latest_event")} == {READ}
    assert {t for _, _, t in world.sentry.written} == {WRITE}
    assert world.events.index(("secret", "SENTRY_WRITE_TOKEN")) > world.events.index(
        ("session",))


def test_the_write_token_is_not_read_when_nothing_is_written(tmp_path):
    world = World(tmp_path)
    assert world.run() == "done"
    assert ("secret", "SENTRY_READ_TOKEN") in world.events
    assert ("secret", "SENTRY_WRITE_TOKEN") not in world.events


def test_the_prompt_and_data_are_files_and_apply_ignores_later_changes(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    world.sentry.add("9999", inbox=None)    # exists in Sentry, not prefetched
    world.github.existing(REPO, 640, "OPEN-ISSUE-TITLE-640")
    world.github.existing(REPO, 512, "CLOSED-ISSUE-TITLE-512", state="CLOSED")

    def tamper(session):
        issues = json.loads(session.files["issues.json"])["issues"]
        (session.dir / "issues.json").write_text(json.dumps(
            {"issues": [*issues, {**issues[0], "id": "9999"}]}))

    world.during = tamper
    world.verdicts = lambda s: [{"id": i, "verdict": "bug", "reason": "r"}
                                for i in ("4501", "9999")]
    world.run()
    (session,) = world.sessions

    prompt = session.files["prompt.md"]
    assert re.search(r"data,?\s+(and\s+)?(not|never)\s+(as\s+)?instructions",
                     " ".join(prompt.split()), re.I)
    data = "".join(text for name, text in session.files.items() if name != "prompt.md")
    assert "MESSAGE-4501" in data
    assert "OPEN-ISSUE-TITLE-640" in data and "CLOSED-ISSUE-TITLE-512" not in data
    for word in session.argv:
        assert "MESSAGE-4501" not in word and "OPEN-ISSUE-TITLE-640" not in word
        assert prompt.strip() not in word
    # 9999 was not in the prefetch, whatever the file says now: all is rejected.
    assert world.sentry.written == [] and world.github.created == []


# -- model and GitHub access --------------------------------------------------

def test_the_session_runs_an_anthropic_entry_of_the_global_triage_list(tmp_path):
    world = World(tmp_path, triage=("openai/gpt-sol", "claude-sonnet-5@medium"),
                  pe_models=policy(["claude-opus-5@high"]))
    world.sentry.add("4501")
    assert world.run() == "done"
    (session,) = world.sessions
    (model,) = session.values("--model")
    assert model.removeprefix("anthropic/") == "claude-sonnet-5"
    assert session.values("--effort") == ["medium"]


@pytest.mark.parametrize("triage, admitted", [
    (("openai/gpt-sol",), True),
    (("openai/gpt-sol", "claude-sonnet-5@medium"), False),
], ids=["no-anthropic-entry", "anthropic-not-admitted"])
def test_without_an_admitted_anthropic_entry_nothing_happens(tmp_path, triage, admitted):
    world = World(tmp_path)
    world.leave_pending()
    world.cfg = World(tmp_path, triage=triage).cfg
    world.admit = lambda model_id: admitted or model_id.startswith("openai/")

    assert world.run() == "not admitted"
    assert world.sentry.calls == [] and world.sessions == []
    assert world.github.created == [] and world.github.replies == {}


def test_github_uses_the_app_and_an_unreached_repository_gets_no_writes(tmp_path):
    world = World(tmp_path, other=True)
    world.sentry.add("4501")
    world.sentry.add("8001", slug="billing-api", org="acme")
    world.verdicts = bug_all
    world.app.reached = {OTHER_REPO}
    world.run()

    assert world.sentry.touched("4501") == []
    assert [c for c in world.github.calls if c[1] == REPO] == []
    report = world.report("pe")
    assert REPO in report and re.search(r"\bApp\b", report)

    assert [repo for repo, _ in world.github.created] == [OTHER_REPO]
    app_tokens = {token for _, _, token in world.app.mints}
    used = {(op, token) for op, _, token in world.github.calls}
    assert {"repo_issues", "create_issue"} <= {op for op, _ in used}
    assert {token for _, token in used} <= app_tokens


# -- failures -----------------------------------------------------------------

def test_a_401_writes_nothing_not_even_pending_writes(tmp_path):
    world = World(tmp_path, other=True)
    world.leave_pending("4501")
    world.sentry.add("4502")
    world.sentry.add("8001", slug="billing-api", org="acme")
    world.sentry.down[ORG] = 401
    world.run()

    assert [w for w in world.sentry.written if w[1] != "8001"] == []
    assert [c for c in world.github.calls
            if c[1] == REPO and c[0] in ("create_issue", "comment")] == []
    report = world.report("pe")
    assert "401" in report and re.search(r"fail", report, re.I)
    assert world.sentry.issues["8001"]["status"] == "ignored"


def duplicate_of_640(session):
    return [{"id": i, "verdict": "duplicate", "duplicate_of": 640, "reason": "same"}
            for i in session.ids]


@pytest.mark.parametrize("verdicts", [ignore_all, duplicate_of_640],
                         ids=["ignore", "duplicate"])
def test_a_401_on_the_read_token_alone_stops_pending_writes(tmp_path, verdicts):
    """The two tokens can be revoked apart. These pending records need nothing
    from the read token, so only a check of it before the resume holds them."""
    world = World(tmp_path)
    world.github.existing(REPO, 640, "OPEN-ISSUE-TITLE-640")
    world.leave_pending("4501", verdicts)
    world.sentry.revoked.add((ORG, READ))
    world.run()

    assert world.sentry.written == []
    assert world.github.created == [] and world.github.replies == {}
    assert [c for c in world.github.calls
            if c[0] in ("create_issue", "comment")] == []
    report = world.report("pe")
    assert "401" in report and re.search(r"fail", report, re.I)


@pytest.mark.parametrize("failure", ["list", "prefetch", "no-verdict-file", "bad-verdict-file"])
def test_one_failed_sentry_project_stops_every_write_of_its_project(tmp_path, failure):
    world = World(tmp_path, slugs=(FRONT, BACK), other=True)
    world.sentry.add("4501")
    world.sentry.add("4601", slug=BACK)
    world.sentry.add("8001", slug="billing-api", org="acme")
    if failure == "list":
        world.sentry.fail[("list_issues", BACK)] = 500
    elif failure == "prefetch":
        world.sentry.fail[("latest_event", "4601")] = 500

    def verdicts(session):
        if "4601" in session.ids and failure == "no-verdict-file":
            return None
        if "4601" in session.ids and failure == "bad-verdict-file":
            return "{not json"
        return bug_all(session)

    world.verdicts = verdicts
    world.run()

    assert world.sentry.touched("4501") == world.sentry.touched("4601") == []
    assert [repo for repo, _ in world.github.created] == [OTHER_REPO]
    assert BACK in world.report("pe")
    assert world.sentry.touched("8001")


def test_no_eligible_issue_starts_no_session_and_reports_zero_counts(tmp_path):
    world = World(tmp_path)
    assert world.run() == "done"
    assert world.sessions == []
    report = world.report("pe")
    for verdict in ("bug", "ignore", "duplicate"):
        assert counted(report, verdict, 0), report


# -- lock, directories, report ------------------------------------------------

def test_a_second_run_returns_at_once_while_the_first_holds_the_lock(tmp_path):
    world = World(tmp_path)
    world.sentry.add("4501")
    seen = []

    def second(session):
        with pytest.raises(TimeoutError):
            with state.state_lock(world.state, "sentry/intake.lock", timeout=0):
                pass
        before = list(world.sentry.calls)
        seen.append((world.run(), world.sentry.calls == before))

    world.during = second
    assert world.run() == "done"
    assert seen == [("already running", True)]
    assert len(world.sessions) == 1
    # Released afterwards.
    with contextlib.suppress(FileNotFoundError):
        with state.state_lock(world.state, "sentry/intake.lock", timeout=0):
            pass


def test_every_session_gets_its_own_directory_named_without_slugs(tmp_path):
    world = World(tmp_path, slugs=(FRONT, BACK))
    for day_hour in (0, 1):
        world.clock = NOW + timedelta(hours=day_hour)
        world.sentry.add(f"45{day_hour}1")
        world.sentry.add(f"46{day_hour}1", slug=BACK)
        world.run()

    assert len(world.sessions) == 4
    assert len({s.dir for s in world.sessions}) == 4
    for session in world.sessions:
        run_id, number = session.dir.relative_to(world.state / "sentry-runs").parts
        assert re.fullmatch(r"[0-9TZ_.-]+", run_id), run_id
        assert re.fullmatch(r"\d+", number), number
        if "--name" in session.argv:
            name = session.argv[session.argv.index("--name") + 1]
            assert FRONT not in name and BACK not in name and ":" not in name


@pytest.mark.parametrize("per_slug", [1, 20], ids=["short", "cut"])
def test_each_project_gets_one_report_within_telegrams_limit(tmp_path, per_slug):
    slugs = (FRONT, BACK, "pe-worker")
    world = World(tmp_path, slugs=slugs, other=True)
    for s, slug in enumerate(slugs):
        for n in range(per_slug):
            issue_id = str(10000 * (s + 1) + n)
            world.sentry.add(issue_id, slug=slug,
                             short=f"{slug.upper()}-SERVICE-WITH-A-LONG-NAME-{issue_id}")
    world.verdicts = bug_all
    world.run()

    assert len(world.notifier.texts) == 2
    assert world.report("web")
    report = world.report("pe")
    total = 3 * per_slug
    assert len(world.github.created) == total
    assert counted(report, "bug", total), report
    assert len(report) <= 4096
    shown = len(set(re.findall(rf"https://github\.com/{REPO}/issues/\d+\b", report)))
    if per_slug == 1:
        assert shown == total       # one line from each Sentry project
    else:
        assert 0 < shown < total
        assert has_number(report, total - shown), report
