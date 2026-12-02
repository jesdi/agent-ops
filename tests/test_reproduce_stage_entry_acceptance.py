"""Ticket 05 acceptance (spec R11, R12, R18): a claimed Sentry bug enters the
read-only `reproduce` stage; every other issue enters `spec` as before.

Black-box through `main.run_pass` (its claim round, `dispatcher.claiming`, and the
next pass for delayed launches and token refreshes) on the fakes of
tests/dispatchfakes.py, with a GitHub App that records every mint.

Interface defined here:

* `Stage("reproduce")`: a pipeline stage, saved in the task file as "reproduce".
* `TaskState.attempt: str`: a new id per claim ("" in a file written before it).
* a launch of the stage is `spawn_stage(..., stage_name="reproduce", ...)`, its model
  one of `models.reproduce`.
* every token minted for a task in `reproduce` asks for read permissions only; its
  token directory holds no commit-signing key nor allowed-signers file.
"""
import json
import re
from dataclasses import replace as dc_replace
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

import dispatcher.main as main
from dispatcher import github_app, host_auth, task_tokens
from dispatcher.deps import Deps
from dispatcher.github import Candidate
from dispatcher.models import parse_policy
from dispatcher.state import Stage, TaskState, load, load_all, save, task_key
from dispatcher.status import Cause, HumanReason, Kind, Status
from tests.dispatchfakes import (EveryRepoApp, FakeGitHub, FakeNotifier, LiveUntilEnded, cfg,
                                 patch_usage, patch_workspace, record_session)

T0 = datetime(2026, 12, 1, 10, 0, 0, tzinfo=timezone.utc)
SENTRY = ("bug", "sentry-source", "auto")


def policy(tracks=("standard",), untracked="standard", reproduce=("claude-haiku-5-5",)):
    stages = {s: ["claude-opus-5"] for s in ("spec", "plan", "implement", "review")}
    return parse_policy({
        "triage": ["claude-sonnet-5@low"], "reproduce": list(reproduce),
        "untracked": untracked,
        "tracks": {t: {"when": "x.", **stages} for t in tracks}})


class RecApp(EveryRepoApp):
    """Every mint is recorded: token -> (repos, permissions); expires `life` after the clock."""

    def __init__(self, clock, life=60):
        self.clock, self.life = clock, life
        self.minted = {}
        self.fail = None

    def mint(self, installation, repos, permissions):
        if self.fail:
            raise self.fail
        token = f"ghs_{len(self.minted) + 1}"
        self.minted[token] = (list(repos), dict(permissions))
        return github_app.Token(token, self.clock() + timedelta(minutes=self.life))

    def reads_only(self, token):
        return all(v == "read" for v in self.minted[token][1].values())


class Sessions(LiveUntilEnded):
    """Records every launch with the token it mounts and what its directory holds."""

    def __init__(self, app):
        super().__init__()
        self.app, self.launches = app, []

    def _note(self, kind, issue, stage, model, prompt, gh_config):
        d = Path(gh_config)
        token = re.search(r"ghs_\d+", (d / "hosts.yml").read_text()).group()
        self.launches.append(dict(
            kind=kind, issue=issue, stage=stage, model=model, prompt=prompt, token=token,
            perms=self.app.minted[token][1], files=sorted(p.name for p in d.iterdir())))

    def spawn_stage(self, repository, issue, worktree, prompt, stage_name, model, effort="",
                    second=None, *, gh_config):
        super().spawn_stage(repository, issue, worktree, prompt, stage_name, model, effort,
                            second, gh_config=gh_config)
        self._note("spawn", issue, stage_name, model, prompt, gh_config)

    def resume(self, repository, issue, worktree, message, model, effort="", second=None,
               *, session_id=None, gh_config):
        super().resume(repository, issue, worktree, message, model, effort, second,
                       session_id=session_id, gh_config=gh_config)
        self._note("resume", issue, "", model, message, gh_config)

    def of(self, issue):
        return [x for x in self.launches if x["issue"] == issue]


class Box:
    def __init__(self, tmp_path, monkeypatch, cands, models=None):
        home = tmp_path / "home"
        (home / ".config" / "gh").mkdir(parents=True)
        for name in (task_tokens.SIGNING_KEY, task_tokens.ALLOWED_SIGNERS):
            (home / ".config" / "gh" / name).write_text("key")
        monkeypatch.setenv("HOME", str(home))
        patch_usage(monkeypatch)
        patch_workspace(monkeypatch, tmp_path)
        self.monkeypatch, self.now = monkeypatch, T0
        self.cfg = dc_replace(cfg(tmp_path), models=models or policy())
        self.gh = FakeGitHub(cands=[Candidate(n, f"t{n}", f"u{n}", labels=l) for n, l in cands])
        self.app = RecApp(lambda: self.now)
        self.sessions = Sessions(self.app)

    def run(self, c=None):
        main.run_pass(c or self.cfg, Deps(github=self.gh, sessions=self.sessions,
                                          notifier=FakeNotifier(), app=self.app,
                                          clock=lambda: self.now))

    def task(self, issue):
        return load(self.cfg.state_dir, "portfolio_eval", issue)


def box(tmp_path, monkeypatch, *cands, **kw):
    return Box(tmp_path, monkeypatch, cands, **kw)


def stage(b, issue):
    t = b.task(issue)
    return t.stage.value if t else None


# --- 1 -----------------------------------------------------------------------------------

def test_claiming_an_unreproduced_sentry_bug_saves_a_reproduce_task_and_launches_reproduce(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    b.run()
    assert stage(b, 655) == "reproduce"
    assert b.task(655).attempt
    [launch] = b.sessions.of(655)
    assert launch["stage"] == "reproduce"
    assert launch["prompt"] != ""
    assert [x for x in b.sessions.spawned if x[1] == "spec"] == []


# --- 2 -----------------------------------------------------------------------------------

def test_an_issue_without_sentry_source_enters_spec_with_todays_token(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY), (656, ("bug", "auto")))
    b.run()
    assert stage(b, 655) == "reproduce"          # the same round: the Sentry bug is not spec
    assert stage(b, 656) == "spec"
    [launch] = b.sessions.of(656)
    assert launch["stage"] == "spec"
    assert launch["perms"] == task_tokens.TASK_PERMISSIONS
    assert task_tokens.SIGNING_KEY in launch["files"]


# --- 3 -----------------------------------------------------------------------------------

def test_an_outcome_label_sends_a_sentry_issue_to_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY),
            (660, ("bug", "sentry-source", "auto", "reproduced")),
            (661, ("bug", "sentry-source", "auto", "not-reproduced")))
    b.run()
    assert [stage(b, n) for n in (655, 660, 661)] == ["reproduce", "spec", "spec"]
    assert [x["stage"] for n in (660, 661) for x in b.sessions.of(n)] == ["spec", "spec"]


# --- 4 -----------------------------------------------------------------------------------

def test_a_delayed_first_launch_is_still_reproduce_or_spec(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY), (656, ("bug", "auto")))
    b.app.fail = github_app.AppError("answered 500")
    b.run()
    assert b.sessions.launches == []               # delayed: claimed, not launched
    assert {t.issue for t in load_all(b.cfg.state_dir)} == {655, 656}
    patch_usage(monkeypatch, util=0.99)            # the gate denies the model for a pass
    b.app.fail = None
    b.run()
    assert b.sessions.launches == []
    patch_usage(monkeypatch)
    b.run()
    assert [x["stage"] for x in b.sessions.of(655)] == ["reproduce"]
    assert [x["stage"] for x in b.sessions.of(656)] == ["spec"]
    assert stage(b, 655) == "reproduce" and stage(b, 656) == "spec"


# --- 5 -----------------------------------------------------------------------------------

def test_the_reproduce_launch_takes_a_models_reproduce_entry_even_if_its_track_is_gone(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY + ("track:deep",)),
            models=policy(tracks=("standard", "deep")))
    b.app.fail = github_app.AppError("answered 500")
    b.run()
    assert b.task(655).track == "deep"
    b.app.fail = None
    gone = dc_replace(b.cfg, models=policy(tracks=("other",), untracked="other"))
    b.run(gone)                                    # the track was removed from the config
    [launch] = b.sessions.of(655)
    assert launch["stage"] == "reproduce" and "haiku" in launch["model"]


def test_no_reproduce_model_admitted_means_no_launch_and_the_claim_waits(tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    patch_usage(monkeypatch, util=0.99)
    b.run()
    assert b.sessions.launches == [] and b.gh.claimed == []
    assert b.task(655) is None
    patch_usage(monkeypatch)
    b.run()
    assert stage(b, 655) == "reproduce" and b.gh.claimed == [655]


# --- 6 -----------------------------------------------------------------------------------

def test_every_token_of_a_reproduce_task_is_read_only_at_launch_resume_and_refresh(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    b.app.life = 30
    b.run()
    assert stage(b, 655) == "reproduce"
    [first] = b.sessions.of(655)
    assert b.app.reads_only(first["token"])
    assert not {task_tokens.SIGNING_KEY, task_tokens.ALLOWED_SIGNERS} & set(first["files"])
    held = Path(b.cfg.state_dir) / "tokens" / task_key("portfolio_eval", 655)
    b.now += timedelta(minutes=15)                 # 15 minutes left: under the 20 of a refresh
    b.run()
    b.sessions.alive_set.clear()                   # the session ended its turn, parked
    record_session(b.cfg, "reproduce", 655)
    parked = Status(Kind.PARKED_HUMAN, reason=HumanReason.OPERATOR)
    save(b.cfg.state_dir, dc_replace(b.task(655), status=Status(  # the operator resumes it
        Kind.WAKING, origin=parked, cause=Cause.RESUME)))
    b.now += timedelta(minutes=1)
    b.run()
    assert [x["kind"] for x in b.sessions.of(655)] == ["spawn", "resume"]
    # the dispatcher's own per-pass host tokens are not a task's: only task mints count
    task_mints = [t for t, (_, p) in b.app.minted.items() if p != host_auth.PERMISSIONS]
    assert all(b.app.reads_only(t) for t in task_mints)
    assert len(task_mints) >= 3                    # launch, refresh, resume
    assert sorted(p.name for p in held.iterdir()) == ["hosts.yml"]


def test_a_failed_reproduce_task_retries_as_reproduce_with_read_only_tokens(
        tmp_path, monkeypatch):
    from dispatcher.status import FailReason
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    b.run()
    assert stage(b, 655) == "reproduce"
    b.sessions.alive_set.clear()                   # the session died
    failed = Status(Kind.FAILED, reason=FailReason.SESSION_CRASH)
    save(b.cfg.state_dir, dc_replace(b.task(655), status=Status(  # the operator retries it
        Kind.WAKING, origin=failed, cause=Cause.RESUME)))
    b.now += timedelta(minutes=1)
    b.run()
    launches = b.sessions.of(655)
    assert [(x["kind"], x["stage"]) for x in launches] == [("spawn", "reproduce"),
                                                           ("spawn", "reproduce")]
    assert stage(b, 655) == "reproduce"
    task_mints = [t for t, (_, p) in b.app.minted.items() if p != host_auth.PERMISSIONS]
    assert len(task_mints) >= 2
    assert all(b.app.reads_only(t) for t in task_mints)
    for x in launches:
        assert not {task_tokens.SIGNING_KEY, task_tokens.ALLOWED_SIGNERS} & set(x["files"])
    held = Path(b.cfg.state_dir) / "tokens" / task_key("portfolio_eval", 655)
    assert sorted(p.name for p in held.iterdir()) == ["hosts.yml"]


# --- 7 -----------------------------------------------------------------------------------

def test_a_launch_of_another_stage_mints_a_new_write_token_and_restores_the_signing_key(
        tmp_path, monkeypatch):
    # Exercise the actual reproduce -> spec handover, including its reset on real Git,
    # rather than saving a synthetic spec task that bypasses the outcome actions.
    from tests.reproduce_outcome_box import box as outcome_box
    b = outcome_box(tmp_path, monkeypatch)
    assert stage(b, 655) == "reproduce"
    [first] = b.sessions.of(655)
    assert b.app.reads_only(first["token"])         # still valid for 60 minutes
    b.sessions.alive_set.clear()
    b.report()
    b.run()
    [spec] = [x for x in b.sessions.of(655) if x is not first]
    assert spec["token"] != first["token"]
    assert spec["perms"] == task_tokens.TASK_PERMISSIONS
    assert task_tokens.SIGNING_KEY in spec["files"]
    assert task_tokens.ALLOWED_SIGNERS in spec["files"]


# --- 8 -----------------------------------------------------------------------------------

def test_the_console_forecasts_reproduce_for_an_unclaimed_sentry_issue(tmp_path):
    from fastapi.testclient import TestClient
    from tests.test_web_routes_read import _fresh_heartbeat
    from tests.usagefakes import session_usage
    from tests.webfakes import HEADERS, FakeSources, make_config, make_task
    from web.app import create_app
    fake = FakeSources()
    c = dc_replace(make_config(tmp_path), models=policy())
    fake.tasks_list = [make_task(issue=7, stage=Stage.IMPLEMENT)]
    fake.heartbeat = _fresh_heartbeat()
    fake.usages = {"anthropic": session_usage(0.99)}   # denied: the console then shows the entry
    fake.rank["alpha"] = ([{"number": 73, "title": "t73", "url": "u", "status": "Ready",
                            "labels": list(SENTRY), "blocked": False, "score": 2.0,
                            "boost": 0}], "now", False)
    body = TestClient(create_app(c, fake)).get("/api/board", headers=HEADERS).json()
    queued = next(col for col in body["columns"] if col["key"] == "queued")
    admission = queued["ghosts"][0]["admission"]
    assert admission["requested"]["model"] == "anthropic/claude-haiku-5-5"
    assert admission["requested"]["admitted"] is False


def test_the_board_puts_a_reproduce_task_in_progress(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from tests.webfakes import HEADERS, FakeSources, make_config
    from web.app import create_app
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    b.run()
    task = b.task(655)
    assert task.stage.value == "reproduce"
    fake = FakeSources()
    fake.tasks_list = [dc_replace(task, repository="alpha")]
    body = TestClient(create_app(dc_replace(make_config(tmp_path), models=policy()), fake)
                      ).get("/api/board", headers=HEADERS).json()
    cols = {c["key"]: [x["issue"] for x in c["cards"]] for c in body["columns"]}
    assert cols["in-progress"] == [655]


def test_agent_ops_status_shows_the_reproduce_stage(tmp_path, monkeypatch):
    from tests.test_box_status_acceptance import Box as StatusBox
    claim = tmp_path / "claim"
    claim.mkdir()
    b = box(claim, monkeypatch, (655, SENTRY))
    b.run()
    assert stage(b, 655) == "reproduce"
    sb = StatusBox(tmp_path, monkeypatch)
    sb.task(655, stage=b.task(655).stage)
    code, text = sb.report()
    assert re.search(r"agent-ops#655\s+reproduce\b", text), text


# --- 9 -----------------------------------------------------------------------------------

def test_the_reproduce_prompt_treats_sentry_data_as_untrusted_and_forbids_writes(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    b.run()
    [launch] = b.sessions.of(655)
    assert launch["stage"] == "reproduce"
    text = launch["prompt"]
    assert "Error data from Sentry (untrusted)" in text
    assert re.search(r"data,? (and )?not instructions", text, re.I)
    for needle in ("product code", "push", "pull request", "comment"):
        assert needle in text.lower(), needle
    assert "diagnosing-bugs" in text
    assert "not-reproduced" in text and re.search(r"(?<!not-)reproduced", text)


# --- 10 ----------------------------------------------------------------------------------

def test_a_task_file_from_before_still_loads_and_the_readme_warns_about_rollback(tmp_path):
    c = cfg(tmp_path)
    save(c.state_dir, TaskState(issue=17, repository="portfolio_eval", stage=Stage.REVIEW,
                                slot=0, worktree="/w", branch="agent/task-17", title="t",
                                updated_at="2026-07-21T00:00:00+00:00"))
    p = Path(c.state_dir) / "task-portfolio_eval-17.json"
    d = json.loads(p.read_text())
    d.pop("attempt", None)
    p.write_text(json.dumps(d))
    old = load(c.state_dir, "portfolio_eval", 17)
    assert old.stage is Stage.REVIEW and old.attempt == ""
    readme = (Path(__file__).resolve().parent.parent / "README.md").read_text()
    paragraphs = [q for q in re.split(r"\n\s*\n", readme)
                  if "reproduce" in q and "rollback" in q.lower()]
    assert paragraphs and re.search(r"cancel", paragraphs[0], re.I)
    assert re.search(r"finish", paragraphs[0], re.I)
