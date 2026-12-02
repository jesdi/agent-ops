"""Harness of the ticket 06 acceptance tests: the dispatcher pass over real Git and a
fake GitHub that records every write, its order and what the worktree held at that time.

Interface defined here (GitHub client methods ticket 06 adds):

* `remove_label(repository, issue, label)`.
* `find_comment(repository, issue, marker) -> str | None`: the body of the first comment
  of the issue that contains `marker`, None when there is none.
"""
import json
import subprocess
from datetime import timedelta
from dataclasses import replace as dc_replace
from pathlib import Path

from dispatcher import claiming, task_tokens, workspace
from dispatcher.github import Candidate
from dispatcher.models import parse_policy
from dispatcher.state import task_key
from dispatcher.deps import Deps
import dispatcher.main as main
from tests.dispatchfakes import FakeGitHub, FakeNotifier
from tests.test_reproduce_stage_entry_acceptance import Box, RecApp, Sessions

ISSUE = 655
SENTRY = ("bug", "sentry-source", "auto")
STEPS = ("1. STEP-ONE open /portfolio/1 with a holding without a quote\n"
         "2. STEP-TWO run `pytest tests/test_holding_row.py`\n"
         "observed: TypeError: unsupported operand\n")
JUNK = "untracked.txt"


class Crash(BaseException):
    """The dispatcher process dying: nothing in the pass may catch it."""


def git(cwd, *args) -> str:
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True,
                          text=True).stdout.strip()


def commit(repo, name, text=None):
    (Path(repo) / name).write_text(text or name)
    git(repo, "add", name)
    git(repo, "commit", "-m", name)


def policy(spec_model="claude-opus-5"):
    stages = {s: ["claude-opus-5"] for s in ("plan", "implement", "review")}
    return parse_policy({
        "triage": ["claude-sonnet-5@low"], "reproduce": ["claude-haiku-5-5"],
        "untracked": "standard",
        "tracks": {"standard": {"when": "x.", "spec": [spec_model], **stages}}})


class Faults:
    """`point` fails once, after it did its work: the process dies (`Crash`) or the action
    raises an ordinary error."""

    def __init__(self):
        self.point, self.error, self.then = None, False, None

    def hit(self, point):
        if self.point == point:
            self.point = None
            if self.then:
                self.then()     # what happens while the process is down
            raise RuntimeError(point) if self.error else Crash(point)


class RGH(FakeGitHub):
    def __init__(self, box, cands):
        super().__init__(cands=cands)
        self.box = box
        self.labels = {c.number: set(c.labels) for c in cands}
        self.writes = []            # ("comment", issue) ("label+", issue, name) ...
        self.snapshots = {}         # first write of each kind -> what the box looked like
        self.closed_issues = []

    def _write(self, *what):
        self.writes.append(what)
        self.snapshots.setdefault(what[0], self.box.snapshot())
        self.box.before_write()

    def candidates(self, repositories):
        return [dc_replace(c, labels=tuple(sorted(self.labels[c.number])))
                for c in super().candidates(repositories)]

    def comment(self, repository, issue, body):
        self._write("comment", issue)
        super().comment(repository, issue, body)
        self.box.faults.hit("comment")

    def add_label(self, repository, issue, label):
        self._write("label+", issue, label)
        self.labels[issue].add(label)
        super().add_label(repository, issue, label)
        self.box.faults.hit("label")

    def remove_label(self, repository, issue, label):
        self._write("label-", issue, label)
        self.labels[issue].discard(label)

    def find_comment(self, repository, issue, marker):
        self.box.before_write()
        return next((b for i, b in self.comments if i == issue and marker in b), None)

    def close_issue(self, repo, number):
        self._write("close", number)
        super().close_issue(repo, number)

    def outcome_comments(self, issue=ISSUE):
        return [b for i, b in self.comments if i == issue and "STEP-ONE" in b]


class RSessions(Sessions):
    def __init__(self, box):
        super().__init__(box.app)
        self.box = box
        self.spec_seen = []         # what the worktree held when `spec` was launched

    def end(self, repository, issue):
        super().end(repository, issue)
        self.box.faults.hit("end")

    def spawn_stage(self, repository, issue, worktree, prompt, stage_name, model, effort="",
                    second=None, *, gh_config):
        super().spawn_stage(repository, issue, worktree, prompt, stage_name, model, effort,
                            second, gh_config=gh_config)
        if stage_name == "spec":
            self.spec_seen.append(self.box.snapshot())
            self.box.faults.hit("spawn")

    def stages(self, issue=ISSUE):
        return [x["stage"] for x in self.of(issue) if x["kind"] == "spawn"]


class RApp(RecApp):
    def __init__(self, box, clock):
        super().__init__(clock)
        self.box = box
        self.write_mints = []

    def mint(self, installation, repos, permissions):
        if dict(permissions) == task_tokens.TASK_PERMISSIONS:
            self.box.faults.hit("reset")        # the reset is done, no token yet
        token = super().mint(installation, repos, permissions)
        if dict(permissions) == task_tokens.TASK_PERMISSIONS:
            self.write_mints.append(self.box.snapshot())
            self.box.faults.hit("token")
        return token


class RBox(Box):
    """A claimed `#655` in stage `reproduce`, on a real origin, clone and worktree."""

    def __init__(self, tmp_path, monkeypatch, models=None, labels=SENTRY):
        super().__init__(tmp_path, monkeypatch, [(ISSUE, labels)], models=models or policy())
        self.tmp, self.faults, self.hook = tmp_path, Faults(), None
        self.notifier = FakeNotifier()
        repo = dc_replace(self.cfg.repositories[0], setup_cmd="")
        self.cfg = dc_replace(self.cfg, repositories=[repo])
        self.origin, self.clone = tmp_path / "origin", Path(repo.clone_path)
        self.origin.mkdir()
        git(self.origin, "init", "-b", "main")
        (self.origin / ".gitignore").write_text(".venv/\n")
        commit(self.origin, "tracked.txt", "base\n")
        git(self.origin, "add", ".gitignore")
        git(self.origin, "commit", "-m", "ignore")
        # The clone's origin is the repository's GitHub URL, which a global-scope
        # insteadOf (a session cannot write it) maps to the local origin.
        self.url = f"https://github.com/{repo.repo}.git"
        gitconfig = tmp_path / "gitconfig"
        monkeypatch.setenv("GIT_CONFIG_GLOBAL", str(gitconfig))
        git(tmp_path, "config", "--global", f"url.{self.origin}.insteadOf", self.url)
        git(tmp_path, "clone", self.url, str(self.clone))
        monkeypatch.setattr(claiming, "create_workspace", workspace.create_workspace)
        self.gh = RGH(self, [Candidate(ISSUE, f"t{ISSUE}", f"u{ISSUE}", labels=labels)])
        self.app = RApp(self, lambda: self.now)
        self.sessions = RSessions(self)
        self.wt = Path(repo.worktrees_path) / f"task-{ISSUE}"
        self.run()                                  # the claim and the `reproduce` launch
        assert self.task(ISSUE).stage.value == "reproduce"

    def run(self, c=None):
        main.run_pass(c or self.cfg, Deps(github=self.gh, sessions=self.sessions,
                                          notifier=self.notifier, app=self.app,
                                          clock=lambda: self.now))

    def notifier_sent(self):
        return list(self.notifier.sent)

    # what the dispatcher saw of the box at one moment -----------------------------------
    def snapshot(self):
        record = self.record()
        return dict(
            ended=ISSUE in self.sessions.ended,
            record=record,
            junk=(self.wt / JUNK).exists(),
            head=git(self.wt, "rev-parse", "HEAD") if (self.wt / ".git").exists() else "",
            branch=git(self.wt, "rev-parse", "--abbrev-ref", "HEAD")
            if (self.wt / ".git").exists() else "",
            tracked=(self.wt / "tracked.txt").read_text()
            if (self.wt / "tracked.txt").exists() else None,
            local=(self.wt / "local.txt").exists(),
            nested=(self.wt / "nested").exists(),
            venv=(self.wt / ".venv" / "keep.txt").exists(),
            agent=(self.wt / ".agent").exists(),
            comments=len(self.gh.comments), ranked=list(self.gh.writes))

    def before_write(self):
        if self.hook:
            hook, self.hook = self.hook, None
            hook()

    def record_path(self):
        return Path(self.cfg.state_dir) / "reproductions" / f"{task_key('portfolio_eval', ISSUE)}.json"

    def record(self):
        p = self.record_path()
        return json.loads(p.read_text()) if p.exists() else None

    # the session's side ------------------------------------------------------------------
    def stage_json(self, **doc):
        (self.wt / ".agent").mkdir(exist_ok=True)
        (self.wt / ".agent" / "stage.json").write_text(json.dumps(doc))

    def report(self, outcome="reproduced", comment=STEPS, **extra):
        self.stage_json(**{"stage": "reproduce", "status": "done", "outcome": outcome, **extra})
        if comment is not None:
            (self.wt / ".agent" / "reproduction.md").write_text(comment)

    def mess(self):
        """What a session leaves behind, and an origin that moved on."""
        (self.wt / "local.txt").write_text("local")
        git(self.wt, "add", "local.txt")
        git(self.wt, "commit", "-m", "session commit")
        (self.wt / "tracked.txt").write_text("edited\n")
        (self.wt / JUNK).write_text("junk")
        (self.wt / "nested").mkdir()
        git(self.wt / "nested", "init", "-b", "main")
        (self.wt / ".venv").mkdir()
        (self.wt / ".venv" / "keep.txt").write_text("setup output")
        commit(self.origin, "moved.txt")
        return git(self.origin, "rev-parse", "main")

    def passes(self, n=4):
        """Passes after a crash: each simulated process death ends one pass."""
        for _ in range(n):
            self.now += timedelta(seconds=30)
            try:
                self.run()
            except Crash:
                pass

    def labels(self, issue=ISSUE):
        return self.gh.labels[issue]


def box(tmp_path, monkeypatch, **kw):
    return RBox(tmp_path, monkeypatch, **kw)

