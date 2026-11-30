"""Sentry triage ticket 04 (specs/sentry-triage/spec.md, requirements 2, 9, 18):
the `sentry` managed job, its queueing, launch and capacity.

Interface this locks (design.md "The `sentry` job"):

- `--sentry` queues `<state_dir>/sentry-request.json` (`{"requested_at": ISO}`);
  `--sentry-run` is the runner.
- The runner holds `state.state_lock(state_dir, "sentry/intake.lock")`, and its
  herdr tab is labelled `sentry`. `tick` runs inside `main.run_pass`.
- A launch holds its capacity unit without depending on a tab lookup.
- The board's `claims-paused` forecast names each cause in `blocked_by`
  ("sentry", "triage"), which the console shows. A `Sources` method the app
  asks for it is `claims_paused_by() -> str`.
- The runner decrypts every secret from the secret cache (`github_app.cached`):
  both Sentry tokens, the App's id and key, Telegram's token and chat id.
- The managed job is `sentry` in the services config, `agent-ops-sentry` as a unit.
"""
import contextlib
import io
import json
import re
import subprocess
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
import yaml
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient

from dispatcher import (github, github_app, herdr, main, onboarding_sessions,
                        operator_chat, sentry_client, sentry_intake,
                        services_config, state, triage, usage_providers)
from dispatcher.config import Sentry
from dispatcher.github import Candidate
from telegram.templates import render
from tests.configfakes import with_project
from tests.dispatchfakes import (FakeGitHub, FakeSessions, cfg, deps, make_task,
                                 patch_workspace)
from tests.statuses import waking
from tests.test_box_status_acceptance import BLOCKED, Box, row, verdict
from tests.test_migrate import legacy_file, write
from tests.test_sentry_intake_run_acceptance import READ, WRITE, World
from tests.test_services_config import base_config, env, render as sync_render  # noqa: F401
from tests.test_web_services_acceptance import CLOCK, USER_DIR
from tests.usagefakes import session_usage
from tests.webfakes import FakeSources, HEADERS, make_config
from tests.webfakes import make_task as web_task
from web.app import create_app
from web.sources import Sources

ROOT = Path(__file__).resolve().parent.parent
REQUEST = "sentry-request.json"
LOCK = "sentry/intake.lock"
CONFIG_PATH = "/etc/targets.yaml"


# -- fakes ---------------------------------------------------------------------

class Herdr:
    """A herdr server with one `agent-ops` workspace. A tab is busy once a
    command runs in it (or when preset by `busy`)."""

    def __init__(self, monkeypatch):
        self.tabs = {}      # label -> {"n": int, "busy": bool}
        self.calls, self.launches = [], []      # launches: pane run commands
        self.on_launch = None
        self.count = 1
        self.lookups_to_fail = 0    # the next `tab list` calls that fail
        self.slow = set()           # flags whose shell is not busy yet after `pane run`
        monkeypatch.setattr(herdr, "_run", self._run)

    def busy(self, label):
        self.count += 1
        self.tabs[label] = {"n": self.count, "busy": True}

    def _tab(self, label):
        n = self.tabs[label]["n"]
        return {"label": label, "tab_id": f"w9:t{n}", "workspace_id": "w9", "number": n,
                "focused": False, "pane_count": 1, "agent_status": "unknown"}

    def _pane(self, n):
        return {"pane_id": f"w9:p{n}", "tab_id": f"w9:t{n}", "workspace_id": "w9",
                "agent_status": "unknown", "focused": False, "revision": 0,
                "terminal_id": f"t{n}"}

    def _run(self, args):
        self.calls.append(list(args))
        result = {"type": "ok"}
        head = args[:2]
        if head == ["tab", "list"] and self.lookups_to_fail:
            self.lookups_to_fail -= 1
            return subprocess.CompletedProcess(["herdr", *args], 1, "", "")
        if head == ["workspace", "list"]:
            result = {"workspaces": [{"label": "agent-ops", "workspace_id": "w9", "number": 9,
                                      "tab_count": len(self.tabs), "active_tab_id": "w9:t1"}]}
        elif head == ["tab", "list"]:
            result = {"tabs": [self._tab(label) for label in self.tabs]}
        elif head == ["tab", "create"]:
            label = args[args.index("--label") + 1]
            self.count += 1
            self.tabs[label] = {"n": self.count, "busy": False}
            result = {"tab": self._tab(label), "root_pane": self._pane(self.count)}
        elif head == ["tab", "close"]:
            self.tabs = {k: v for k, v in self.tabs.items() if f"w9:t{v['n']}" != args[2]}
        elif head == ["pane", "list"]:
            result = {"panes": [self._pane(t["n"]) for t in self.tabs.values()]}
        elif head == ["pane", "process-info"]:
            pane = next(a for a in args if a.startswith("w9:p"))
            busy = any(t["busy"] for t in self.tabs.values() if f"w9:p{t['n']}" == pane)
            result = {"process_info": {"pane_id": pane, "shell_pid": 100,
                                       "foreground_process_group_id": 200 if busy else 100,
                                       "foreground_processes": []}}
        elif head == ["pane", "run"]:
            self.launches.append(args[3])
            for t in self.tabs.values():
                if f"w9:p{t['n']}" == args[2]:
                    t["busy"] = not any(flag in args[3] for flag in self.slow)
            if self.on_launch:
                self.on_launch(args[3])
        return subprocess.CompletedProcess(["herdr", *args], 0,
                                           json.dumps({"id": "i", "result": result}), "")

    def sentry_launches(self):
        return [c for c in self.launches if "--sentry-run" in c]


@contextlib.contextmanager
def intake_lock(state_dir):
    (Path(state_dir) / "sentry").mkdir(parents=True, exist_ok=True)
    with state.state_lock(state_dir, LOCK, timeout=0):
        yield


def lock_is_held(state_dir):
    try:
        with intake_lock(state_dir):
            return False
    except TimeoutError:
        return True


def request(state_dir, age=timedelta(), name=REQUEST):
    path = Path(state_dir) / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(
        {"requested_at": (datetime.now(timezone.utc) - age).isoformat()}))
    return path


def usages(anthropic=0.2):
    return {"anthropic": session_usage(anthropic),
            "openai": session_usage(0.2, provider="openai")}


def patch_fetch(monkeypatch, fetch):
    for module in (usage_providers, main, sentry_intake):
        if hasattr(module, "fetch_all"):
            monkeypatch.setattr(module, "fetch_all", fetch)


def box_config(tmp_path, capacity=1, triage_models=None):
    """The dispatcher suite's config, with a `sentry:` block on its project."""
    c = cfg(tmp_path)
    repository = c.repositories[0]
    c = replace(c, capacity=capacity, repositories=[with_project(
        repository, sentry=Sentry(org="jesdi", projects={"pe-frontend": repository.name}))])
    if triage_models:
        c = replace(c, models=replace(c.models, triage=World(
            _dir(tmp_path / "policy"), triage=triage_models).cfg.models.triage))
    Path(c.state_dir).mkdir(parents=True, exist_ok=True)
    return c


def _dir(path):
    path.mkdir(parents=True, exist_ok=True)
    return path


def onboarding_request(c, tmp_path):
    clone = _dir(tmp_path / "onboard-clone")
    return onboarding_sessions.ensure_request(
        Path(c.state_dir), "demo", "owner/repo", "one", str(clone), {})


def waiting(c, ident):
    return onboarding_sessions.status(c.state_dir, ident)["state"] == "waiting"


def dispatcher_pass(c, monkeypatch, tmp_path, d=None, anthropic=0.2):
    patch_workspace(monkeypatch, tmp_path)
    patch_fetch(monkeypatch, lambda *a, **k: usages(anthropic))
    d = d or deps(FakeGitHub(), FakeSessions())
    main.run_pass(c, d, config_path=CONFIG_PATH)
    return d


def run_main(monkeypatch, c, flag):
    monkeypatch.setattr(main, "_load", lambda path: (c, c))
    monkeypatch.setattr(main.sys, "argv",
                        ["agent-ops-dispatcher", "--config", "t.yaml", flag])
    main.main()


class Runner:
    """Everything outside the box that `--sentry-run` talks to."""

    def __init__(self, tmp_path, monkeypatch):
        # conftest points AGENT_OPS_STATE_DIR elsewhere, and parse_config prefers
        # it: the runner must use the state directory this fixture checks.
        monkeypatch.setenv("AGENT_OPS_STATE_DIR", str(tmp_path / "world" / "state"))
        self.world = world = World(_dir(tmp_path / "world"))
        self.state = str(world.state)
        assert world.cfg.state_dir == self.state
        self.anthropic = 0.2
        self.telegram = []          # (url, text)
        self.secrets = self._secret_cache(tmp_path, monkeypatch)
        patch_fetch(monkeypatch, lambda *a, **k: usages(self.anthropic))

        def init(client, token, *a, **k):
            client.fake = world.sentry.client(token)

        monkeypatch.setattr(sentry_client.SentryClient, "__init__", init)
        for name in ("list_issues", "issue", "latest_event", "notes", "add_note",
                     "mark_reviewed", "archive"):
            monkeypatch.setattr(sentry_client.SentryClient, name,
                                lambda client, *a, _n=name: getattr(client.fake, _n)(*a))
        for name in ("repo_issues", "create_issue", "comments", "comment"):
            monkeypatch.setattr(github.GitHubClient, name,
                                lambda client, *a, _n=name, **k:
                                getattr(world.github, _n)(*a, **k))
        monkeypatch.setattr(github_app, "_http", self._github_http)
        monkeypatch.setattr("urllib.request.urlopen", self._urlopen)
        real = subprocess.run

        def run(argv, *a, **kw):
            words = [str(w) for w in argv] if isinstance(argv, (list, tuple)) else [str(argv)]
            if Path(words[0]).name == "podman" or "--mcp-config" in " ".join(words):
                return world._container(words, **kw)
            return real(argv, *a, **kw)

        monkeypatch.setattr(subprocess, "run", run)

    def _secret_cache(self, tmp_path, monkeypatch):
        key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        values = {
            "SENTRY_READ_TOKEN": READ, "SENTRY_WRITE_TOKEN": WRITE,
            "GITHUB_APP_ID": "123456",
            "GITHUB_APP_PRIVATE_KEY": key.private_bytes(
                serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption()).decode(),
            "TELEGRAM_BOT_TOKEN": "telegram-cached-token", "TELEGRAM_CHAT_ID": "4242"}
        cache = _dir(tmp_path / "secrets")
        for name, value in values.items():
            (cache / f"{name}.cred").write_text(value)
            monkeypatch.setenv(name, "")    # restores what the runner may export
            monkeypatch.delenv(name)
        log = tmp_path / "decrypted"
        log.write_text("")
        creds = tmp_path / "systemd-creds"
        creds.write_text(f'#!/bin/sh\nbasename "$4" .cred >> "{log}"\nexec cat "$4"\n')
        creds.chmod(0o755)
        monkeypatch.setenv("AGENT_OPS_CREDS", str(creds))
        monkeypatch.setenv("AGENT_OPS_SECRETS_DIR", str(cache))
        return lambda: set(log.read_text().split())

    def _github_http(self, method, url, headers, body=None):
        if url.endswith("/installation"):
            return 200, {"id": 9001, "account": {"login": "jesdi", "type": "User"}}
        if url.endswith("/access_tokens"):
            return 201, {"token": "ghs_runner", "expires_at": "2099-01-01T00:00:00Z"}
        return 200, {}

    def _urlopen(self, req, *a, **kw):
        url = req.full_url
        assert url.startswith("https://api.telegram.org/"), f"unexpected network call: {url}"
        self.telegram.append((url, json.loads(req.data)["text"]))
        return io.BytesIO(b'{"ok": true, "result": {"message_id": 1}}')


# -- queueing --------------------------------------------------------------------

def test_sentry_queues_one_request_and_nothing_while_an_intake_runs(
        tmp_path, monkeypatch, capsys):
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    queued = Path(c.state_dir) / REQUEST

    run_main(monkeypatch, c, "--sentry")
    first = queued.read_text()
    assert json.loads(first)["requested_at"]
    run_main(monkeypatch, c, "--sentry")
    assert queued.read_text() == first
    assert [p.name for p in Path(c.state_dir).glob("*request*")] == [REQUEST]

    queued.unlink()
    capsys.readouterr()
    with intake_lock(c.state_dir):                  # only the lock shows it
        run_main(monkeypatch, c, "--sentry")
    out = capsys.readouterr()
    assert "already running" in out.out + out.err
    assert not queued.exists()

    server.busy("sentry")                           # launched, lock not yet taken
    run_main(monkeypatch, c, "--sentry")
    out = capsys.readouterr()
    assert "already running" in out.out + out.err
    assert not queued.exists()
    assert sentry_intake.enqueue(c.state_dir) is False
    assert not queued.exists()


# -- launch ----------------------------------------------------------------------

def test_a_free_unit_launches_the_runner_once_after_usage_and_before_onboarding_and_claims(
        tmp_path, monkeypatch):
    c = box_config(tmp_path, triage_models=("openai/gpt-sol", "claude-sonnet-5"))
    server = Herdr(monkeypatch)
    events = []
    server.on_launch = lambda command: events.append("launch")
    queued = request(c.state_dir)
    ident = onboarding_request(c, tmp_path)
    patch_workspace(monkeypatch, tmp_path)
    patch_fetch(monkeypatch, lambda *a, **k: events.append("usage") or usages())
    gh = FakeGitHub([Candidate(42, "New task", "url", labels=("auto",))])

    for _ in range(2):
        main.run_pass(c, deps(gh, FakeSessions()), config_path=CONFIG_PATH)

    (command,) = server.sentry_launches()
    assert CONFIG_PATH in command and command.endswith("; exit")
    assert server.launches == [command]             # onboarding got no unit
    assert "sentry" in server.tabs
    assert events.index("usage") < events.index("launch")
    assert waiting(c, ident)
    assert gh.claimed == []
    assert queued.exists()                          # only the runner deletes it

    # The runner: not while another holds the lock, and gone once it has it
    # and an admitted model.
    runner = Runner(tmp_path, monkeypatch)
    runner.world.sentry.add("4501")
    queued = request(runner.state)
    with intake_lock(runner.state):
        run_main(monkeypatch, runner.world.cfg, "--sentry-run")
    assert queued.exists() and runner.world.sessions == []
    seen = []
    runner.world.during = lambda session: seen.append(
        (queued.exists(), lock_is_held(runner.state)))
    run_main(monkeypatch, runner.world.cfg, "--sentry-run")
    assert seen == [(False, True)]
    assert not queued.exists()


def test_with_no_admitted_anthropic_model_nothing_starts_and_the_request_expires(
        tmp_path, monkeypatch):
    c = box_config(tmp_path, triage_models=("openai/gpt-sol", "claude-sonnet-5"))
    server = Herdr(monkeypatch)
    queued = request(c.state_dir, age=timedelta(hours=1, minutes=55))

    d = dispatcher_pass(c, monkeypatch, tmp_path, anthropic=1.0)
    assert server.sentry_launches() == []
    assert queued.exists()

    def reports():
        return [(t, ctx) for t, ctx in d.notifier.calls
                if re.search("sentry|intake", f"{t} {ctx}", re.I)]

    assert reports() == []
    queued = request(c.state_dir, age=timedelta(hours=2, minutes=5))
    d = dispatcher_pass(c, monkeypatch, tmp_path, d=d, anthropic=1.0)
    assert not queued.exists()
    assert server.sentry_launches() == []
    ((template, ctx),) = reports()
    assert render(template, **ctx)

    # Admitted at the tick, refused in the runner.
    runner = Runner(tmp_path, monkeypatch)
    runner.world.sentry.add("4501")
    runner.anthropic = 1.0
    queued = request(runner.state)
    before = queued.read_text()
    run_main(monkeypatch, runner.world.cfg, "--sentry-run")
    assert queued.read_text() == before
    assert runner.world.sessions == []
    assert runner.world.sentry.written == []
    assert runner.world.github.created == [] and runner.world.github.replies == {}


def test_the_tab_gets_no_secret_and_the_runner_decrypts_its_own(tmp_path, monkeypatch):
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    secrets = ("TELEGRAM_BOT_TOKEN", "GH_PROJECT_TOKEN", "OP_SERVICE_ACCOUNT_TOKEN",
               "SENTRY_READ_TOKEN", "SENTRY_WRITE_TOKEN", "GITHUB_APP_PRIVATE_KEY")
    for name in secrets:
        monkeypatch.setenv(name, f"MARKER-{name}")

    def forbidden():
        raise AssertionError("triage._launch_env forwards secrets into argv")

    monkeypatch.setattr(triage, "_launch_env", forbidden)
    request(c.state_dir)
    dispatcher_pass(c, monkeypatch, tmp_path)

    assert len(server.sentry_launches()) == 1
    words = " ".join(w for call in server.calls for w in call)
    assert "MARKER-" not in words
    assert not any(name in words for name in secrets)

    runner = Runner(tmp_path, monkeypatch)          # an env with none of them
    runner.world.sentry.add("4501")
    request(runner.state)
    run_main(monkeypatch, runner.world.cfg, "--sentry-run")

    assert {"SENTRY_READ_TOKEN", "SENTRY_WRITE_TOKEN", "GITHUB_APP_ID",
            "GITHUB_APP_PRIVATE_KEY", "TELEGRAM_BOT_TOKEN",
            "TELEGRAM_CHAT_ID"} <= runner.secrets()
    assert len(runner.world.sessions) == 1
    assert {token for _, _, token in runner.world.sentry.written} == {WRITE}
    assert runner.telegram
    assert all("/bottelegram-cached-token/" in url for url, _ in runner.telegram)


# -- capacity --------------------------------------------------------------------

def test_a_running_or_launching_intake_holds_one_capacity_unit(tmp_path, monkeypatch):
    # Running: triage, onboarding, chat and claims all see the unit taken.
    c = box_config(tmp_path / "running")
    server = Herdr(monkeypatch)
    server.busy("sentry")
    with intake_lock(c.state_dir):
        assert operator_chat._status_lines(c)[-1] == "capacity 1/1"

        gh = FakeGitHub([Candidate(42, "New task", "url", labels=("auto",))])
        ident = onboarding_request(c, tmp_path / "running")
        dispatcher_pass(c, monkeypatch, tmp_path, d=deps(gh, FakeSessions()))
        assert waiting(c, ident)
        assert server.launches == []
        assert gh.claimed == []

        queued = request(c.state_dir, name=triage.REQUEST_FILE)
        dispatcher_pass(c, monkeypatch, tmp_path)
        assert server.launches == []
        assert queued.exists()

    # One free unit, a triage and a Sentry request: only one of them launches.
    c = box_config(tmp_path / "both")
    server = Herdr(monkeypatch)
    sentry_queued = request(c.state_dir)
    request(c.state_dir, name=triage.REQUEST_FILE)
    for _ in range(2):
        dispatcher_pass(c, monkeypatch, tmp_path)
    (command,) = server.launches
    assert "--sentry-run" in command or "--triage-run" in command
    assert sentry_queued.exists()


def both_requests(c):
    request(c.state_dir)
    request(c.state_dir, name=triage.REQUEST_FILE)


@pytest.mark.parametrize("failures", [1, 2, 3])
def test_a_triage_launch_holds_its_unit_when_the_next_tab_lookups_fail(
        tmp_path, monkeypatch, failures):
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    server.on_launch = lambda command: (
        setattr(server, "lookups_to_fail", failures) if "--triage-run" in command else None)
    both_requests(c)
    dispatcher_pass(c, monkeypatch, tmp_path)
    (command,) = server.launches
    assert "--triage-run" in command or "--sentry-run" in command


def test_a_triage_launch_holds_its_unit_before_its_shell_is_busy(tmp_path, monkeypatch):
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    server.slow.add("--triage-run")
    both_requests(c)
    dispatcher_pass(c, monkeypatch, tmp_path)
    (command,) = server.launches
    assert "--triage-run" in command or "--sentry-run" in command


@pytest.mark.parametrize("failures", [1, 2, 3, 4])
def test_a_sentry_launch_holds_its_unit_before_the_lock_when_tab_lookups_fail(
        tmp_path, monkeypatch, failures):
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    request(c.state_dir)
    dispatcher_pass(c, monkeypatch, tmp_path)
    (command,) = server.launches
    assert "--sentry-run" in command

    # The next pass: the runner has not taken the lock, and herdr does not answer.
    request(c.state_dir, name=triage.REQUEST_FILE)
    server.lookups_to_fail = failures
    dispatcher_pass(c, monkeypatch, tmp_path)
    assert server.launches == [command]


def test_a_refused_intake_launches_again_before_its_request_expires(tmp_path, monkeypatch):
    c = box_config(tmp_path)
    server = Herdr(monkeypatch)
    queued = request(c.state_dir)
    dispatcher_pass(c, monkeypatch, tmp_path)
    assert len(server.sentry_launches()) == 1

    patch_fetch(monkeypatch, lambda *a, **k: usages(1.0))
    run_main(monkeypatch, c, "--sentry-run")    # refused in the runner
    del server.tabs["sentry"]                   # `; exit` closed its tab
    assert queued.exists()

    dispatcher_pass(c, monkeypatch, tmp_path)
    assert len(server.sentry_launches()) == 2


def test_a_pending_request_pauses_claims_and_status_and_console_count_the_intake(
        tmp_path, monkeypatch):
    # The dispatcher: no new claim, work in progress goes on.
    c = box_config(tmp_path / "pass", capacity=3)
    Herdr(monkeypatch)
    make_task(c, issue=7, status=waking())
    request(c.state_dir)
    gh = FakeGitHub([Candidate(42, "New task", "url", labels=("auto",))])
    sess = FakeSessions()
    dispatcher_pass(c, monkeypatch, tmp_path, d=deps(gh, sess))
    assert gh.claimed == []
    assert [i for i, *_ in sess.resumed] == [7] and sess.spawned == []

    # `agent-ops status`
    box = Box(_dir(tmp_path / "status"), monkeypatch)
    queued = request(box.state)
    queued.write_text(json.dumps(
        {"requested_at": "2026-11-06T11:46:00+00:00"}))
    text = box.report()[1]
    assert verdict(text).startswith(BLOCKED + "claims-paused (")
    assert "sentry" in verdict(text).lower() and "14m" in verdict(text)
    assert "sentry" in row(text, "holds").lower()

    queued.unlink()
    box.task(1)
    box.task(2)
    box.tabs.add("sentry")
    with intake_lock(box.state):
        text = box.report()[1]
    assert verdict(text) == BLOCKED + "capacity-full (3/3 slots)"
    assert "3/3" in row(text, "slots")

    # The console
    def next_claim(state_dir):
        return forecast(state_dir)["verdict"]

    def forecast(state_dir):
        fake = FakeSources()
        fake.heartbeat = {"finished_at": datetime.now(timezone.utc).isoformat(),
                          "interval_minutes": 5}
        fake.rank["alpha"] = ([{"number": 73, "title": "t73", "url": "u",
                                "status": "Ready", "labels": ["auto"],
                                "blocked": False, "score": 2.0, "boost": 0}],
                              "2026-08-01T12:00:00+00:00", False)
        real = Sources(str(state_dir), SimpleNamespace(), None)
        for name in ("triage_state", "claims_paused_by"):
            if hasattr(real, name):
                setattr(fake, name, getattr(real, name))
        client = TestClient(create_app(make_config(state_dir, capacity=1), fake))
        return client.get("/api/board", headers=HEADERS).json()["next_claim"]

    def causes(state_dir):
        text = forecast(state_dir)["blocked_by"].lower()
        return {cause for cause in ("sentry", "triage") if cause in text}

    server = Herdr(monkeypatch)
    pending = _dir(tmp_path / "console-pending")
    request(pending)
    assert next_claim(pending) == "claims-paused"
    assert causes(pending) == {"sentry"}
    swept = _dir(tmp_path / "console-triage")
    request(swept, name=triage.REQUEST_FILE)
    assert next_claim(swept) == "claims-paused"
    assert causes(swept) == {"triage"}
    request(swept)
    assert causes(swept) == {"sentry", "triage"}
    running = _dir(tmp_path / "console-running")
    server.busy("sentry")
    with intake_lock(running):
        assert next_claim(running) == "capacity-full"


def test_sentry_runs_beside_old_task_files_and_the_runner_does_not(tmp_path, monkeypatch):
    c = box_config(tmp_path)
    Herdr(monkeypatch)
    old = write(Path(c.state_dir), legacy_file())
    before = old.read_text()

    run_main(monkeypatch, c, "--sentry")
    queued = Path(c.state_dir) / REQUEST
    assert queued.exists()
    request_text = queued.read_text()

    with pytest.raises(SystemExit) as refused:
        run_main(monkeypatch, c, "--sentry-run")
    assert refused.value.code not in (0, 2)         # not argparse: the file check
    assert old.read_text() == before
    assert queued.read_text() == request_text


# -- the services config and the console's Services page --------------------------

SENTRY_JOB = {"name": "Sentry intake", "description": "Judges the new Sentry issues.",
              "schedule": {"daily": "05:00", "tz": "Europe/Madrid"}, "paused": False}


def services_yaml(path, with_sentry=True):
    config = base_config()
    config.pop("sentry", None)
    if with_sentry:
        config["sentry"] = SENTRY_JOB
    path.write_text(yaml.safe_dump(config))
    return str(path)


def test_the_services_config_requires_a_sentry_entry(tmp_path):
    loaded = services_config.load(services_yaml(tmp_path / "with.yaml"))
    assert loaded["sentry"]["schedule"] == {"daily": "05:00", "tz": "Europe/Madrid"}

    with pytest.raises(ValueError, match="sentry"):
        services_config.load(services_yaml(tmp_path / "without.yaml", with_sentry=False))


def test_the_services_page_lists_the_sentry_timer_and_pauses_it(tmp_path, env):  # noqa: F811
    fake = FakeSources()
    fake.box_timers = [{
        "scope": "user", "unit": "agent-ops-sentry.timer",
        "fragment_path": f"{USER_DIR}/agent-ops-sentry.timer",
        "description": "stale unit text", "active_state": "active",
        "on_calendar": "*-*-* 05:00:00 Europe/Madrid", "last_run": None, "next_run": None}]
    services_yaml(tmp_path / "services.yaml")
    client = TestClient(create_app(make_config(tmp_path), fake, clock=lambda: CLOCK))

    def managed():
        body = client.get("/api/services", headers=HEADERS).json()
        return {j["id"]: j for j in body["managed"]}

    assert list(managed()) == ["agent-ops-sentry"]
    job = managed()["agent-ops-sentry"]
    assert (job["name"], job["description"]) == (
        SENTRY_JOB["name"], SENTRY_JOB["description"])
    # The route takes the same id form as `agent-ops-triage` does.
    res = client.post("/api/services/agent-ops-sentry/pause", headers=HEADERS)

    assert res.status_code == 200
    assert fake.systemctl_calls == [("disable", "agent-ops-sentry.timer")]
    assert managed()["agent-ops-sentry"]["state"] == "paused"
    changes = yaml.safe_load((tmp_path / "services-changes.yaml").read_text())
    assert changes["sentry"]["paused"] is True

    # The pause holds across a deploy: the sync renders what the console recorded.
    config = yaml.safe_load((tmp_path / "services.yaml").read_text())
    synced, _ = sync_render(env, _dir(tmp_path / "sync"), config, changes)
    assert synced.returncode == 0, synced.stderr
    assert "agent-ops-sentry.timer" in json.loads(synced.stdout)["disabled"]


# -- rollout ---------------------------------------------------------------------

def test_the_readme_tells_agent_ops_infra_what_to_change_and_what_to_check():
    readme = " ".join((ROOT / "README.md").read_text().split())
    for needed in (
            # what agent-ops-infra must make
            r"agent-ops-infra", r"session image", r"SENTRY_READ_TOKEN\b",
            r"SENTRY_WRITE_TOKEN\b", r"\.cred", r"agent-ops-sentry\.service",
            r"agent-ops-sentry\.timer", r"services\.yaml", r"--sentry\b",
            # rollout
            r"(either|neither)[^.]*(alone|order|side)", r"\b(5|five)[- ]min",
            r"heartbeat|_pass_schedule", r"sync-services\.sh",
            # the design's live checks, before unpausing
            r"throwaway Sentry issue", r"mark(ed)? reviewed", r"archive", r"dontAsk",
            r"feedback tool", r"non-US", r"unpaus"):
        assert re.search(needed, readme, re.I), f"the README says nothing matching {needed!r}"
