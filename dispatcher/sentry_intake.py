"""One Sentry intake run over every project with a `sentry:` block: finish
pending writes, list and prefetch, let a restricted session judge, then apply.

The session sees one fresh directory and a read-only Sentry token. What apply
trusts (the prefetched ids) stays in this process's memory. A failure in any
Sentry project of an agent-ops project stops that project's new verdicts."""
from __future__ import annotations

import fcntl
import itertools
import json
import logging
import os
import shlex
import subprocess
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterator

from dispatcher import (containers, github_app, herdr, host_auth, sentry_apply,
                        sentry_text, state, triage)
from dispatcher.config import Config, Repository, Sentry, by_project
from dispatcher.models import DEFAULT_PROVIDER, Entry
from dispatcher.prompts import render_sentry_intake_prompt
from dispatcher.sentry_client import SentryClient, find_event, find_issue
from dispatcher.sentry_store import Store
from dispatcher.usage import admits
from dispatcher.usage_providers import fetch_all
from telegram.notify import Notifier

log = logging.getLogger(__name__)

LOCK = "sentry/intake.lock"
LAUNCHED = "sentry/launched"   # from a launch until its runner takes the lock
# ponytail: a runner that dies before the lock holds its unit this long
LAUNCH_GRACE_SECONDS = 10 * 60
REQUEST_FILE = "sentry-request.json"
TAB_LABEL = "sentry"
RUNS_DIR = "sentry-runs"   # not under sentry/: a session mounts its own directory
VERDICTS_FILE = "verdicts.json"
MCP_SERVER = "sentry"
CAP = sentry_apply.MAX_VERDICTS   # issues per Sentry project and run
BODY_CHARS = 1000                 # of each open GitHub issue
SESSION_TIMEOUT_SECONDS = 20 * 60
# What the runner starts its container with. A herdr pane inherits the herdr
# server's env, not the pass's. Never a secret: herdr gets `env` in its argv.
LAUNCH_ENV_VARS = ("AGENT_OPS_STATE_DIR", "AGENT_OPS_COMMAND_WRAPPER",
                   "AGENT_OPS_SESSION_IMAGE")


@dataclass(frozen=True)
class Edges:
    run: Callable          # the container runner, like subprocess.run
    secret: Callable[[str], str]
    sentry: Callable       # (token) -> a sentry_client.SentryClient
    github: object         # a github.GitHubClient
    app: object            # a github_app.Client
    admit: Callable[[str], bool]
    notifier: object
    now: Callable[[], datetime]


@dataclass(frozen=True)
class _Intake:
    """What one run shares."""
    cfg: Config
    state_dir: str
    edges: Edges
    entry: Entry
    store: Store
    run_id: str
    numbers: Iterator[int]


class IntakeError(Exception):
    pass


# -- the request and its launch -----------------------------------------------

def locked(state_dir: str | Path) -> bool:
    """A runner holds the intake lock. Writes nothing: `agent-ops status` asks."""
    try:
        with open(Path(state_dir) / LOCK) as fh:   # closing releases the probe
            fcntl.flock(fh, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except BlockingIOError:
        return True
    except OSError:
        return False
    return False


def _launching(state_dir: str | Path) -> bool:
    try:
        launched = (Path(state_dir) / LAUNCHED).stat().st_mtime
    except OSError:
        return False
    return time.time() - launched < LAUNCH_GRACE_SECONDS


def running(state_dir: str | Path) -> bool:
    """The lock, a launch that has not taken it yet, or a busy tab. The tab
    alone is not enough: a failed lookup reads as no tab."""
    if locked(state_dir) or _launching(state_dir):
        return True
    tab = herdr.Tab.find(TAB_LABEL)
    return tab is not None and tab.alive


def pending(state_dir: str | Path) -> bool:
    """A request waits for its runner; it pauses new claims."""
    return (Path(state_dir) / REQUEST_FILE).exists()


def enqueue(state_dir: str | Path) -> bool:
    if pending(state_dir) or running(state_dir):
        return False
    state.write_json_atomic(Path(state_dir) / REQUEST_FILE,
                            {"requested_at": datetime.now(timezone.utc).isoformat()})
    return True


def tick(cfg: Config, deps, admit: Callable[[str], bool], config_path: str,
         free: int) -> int:
    """Once per pass: expire or launch a pending request; the capacity units a
    launch took. The request stays until the runner consumes it."""
    if not pending(cfg.state_dir) or running(cfg.state_dir):
        return 0
    if _expired(cfg.state_dir):
        (Path(cfg.state_dir) / REQUEST_FILE).unlink(missing_ok=True)
        deps.notifier.send("sentry_report", project="all projects",
                           lines=["skipped: the intake did not start within 2 h"])
        return 0
    if free <= 0 or _entry(cfg, admit) is None:
        return 0
    return int(_launch(cfg.state_dir, config_path))


def _expired(state_dir: str) -> bool:
    """An unreadable request is expired too."""
    try:
        doc = json.loads((Path(state_dir) / REQUEST_FILE).read_text())
        requested = str(doc["requested_at"])
    except (OSError, ValueError, KeyError, TypeError):
        return True
    return triage.expired(requested, datetime.now(timezone.utc).isoformat())


def _launch(state_dir: str, config_path: str) -> bool:
    """The tab gets no secret: its argv and env are visible, so the runner
    decrypts its own. A failed launch keeps the request for the next pass."""
    env = {k: os.environ[k] for k in LAUNCH_ENV_VARS if os.environ.get(k)}
    tab = herdr.Tab.ensure(herdr.SYSTEM_WORKSPACE, TAB_LABEL, triage._repo_dir(), env=env)
    if tab is not None:
        # Written first: the runner removes it, perhaps before `run` returns.
        marker = Path(state_dir) / LAUNCHED
        marker.parent.mkdir(parents=True, exist_ok=True)
        marker.touch()
        # `; exit`: the shell ends with the runner, so the tab never reads as busy after it
        if tab.run(f"{shlex.quote(sys.executable)} -m dispatcher.main "
                   f"--config {shlex.quote(config_path)} --sentry-run; exit"):
            return True
        marker.unlink(missing_ok=True)
    log.warning("sentry runner launch failed: herdr tab could not run it")
    return False


def run_standalone(cfg: Config, github) -> str:
    """`run` as `--sentry-run` does it: in a herdr tab no unit loaded
    credentials into, so every secret comes from the secret cache."""
    usages = fetch_all(cfg)
    now = datetime.now(timezone.utc)
    return run(cfg, cfg.state_dir, Edges(
        run=subprocess.run, secret=github_app.cached, sentry=SentryClient, github=github,
        app=github_app.Client(secret=github_app.cached),
        admit=lambda model: admits(usages, model, now, cfg.pace).admitted,
        notifier=Notifier(console_url=cfg.console_url,
                          multi_repository=len(cfg.repositories) > 1,
                          secret=lambda name: github_app.cached(name).strip()),
        now=lambda: datetime.now(timezone.utc)))


# -- one run ------------------------------------------------------------------

def run(cfg: Config, state_dir: str, edges: Edges) -> str:
    """"done", "not admitted" (keep the request) or "already running"."""
    try:
        with state.state_lock(state_dir, LOCK, timeout=0):
            (Path(state_dir) / LAUNCHED).unlink(missing_ok=True)
            return _locked(cfg, state_dir, edges)
    except TimeoutError:
        return "already running"


def _entry(cfg: Config, admit) -> Entry | None:
    """The session's flags exist only in Claude."""
    return next((e for e in cfg.models.triage
                 if e.provider == DEFAULT_PROVIDER and admit(e.model_id)), None)


def _locked(cfg: Config, state_dir: str, edges: Edges) -> str:
    entry = _entry(cfg, edges.admit)
    if entry is None:
        return "not admitted"
    (Path(state_dir) / REQUEST_FILE).unlink(missing_ok=True)   # this run is it
    run_id = edges.now().astimezone(timezone.utc).strftime("%Y%m%dT%H%M%S.%fZ")
    intake = _Intake(cfg, state_dir, edges, entry, Store(state_dir), run_id,
                     itertools.count(1))
    for name, repositories in by_project(cfg.repositories).items():
        sentry = repositories[0].project.sentry
        if sentry:
            _project(intake, name, repositories, sentry)
    return "done"


# -- one agent-ops project ----------------------------------------------------

def _project(intake: _Intake, name: str, repositories: list[Repository],
             sentry: Sentry) -> None:
    """Apply what can be applied and send the project's one report."""
    by_name = {r.name: r for r in repositories}
    mapped = {slug: by_name[repo] for slug, repo in sentry.projects.items()}
    report, problems = sentry_apply.Report(), []
    try:
        _intake_project(intake, sentry.org, mapped, report)
    except Exception as e:  # noqa: BLE001 — isolate projects from each other
        log.warning("sentry intake of %s failed", name, exc_info=True)
        problems.append(f"intake FAILED: {sentry_apply.why(e)}")
    intake.edges.notifier.send("sentry_report", project=name,
                               lines=problems + _lines(report))


def _lines(report: sentry_apply.Report) -> list[str]:
    """Counts and problems first: a long report is cut from the end."""
    return [", ".join(f"{verdict} {n}" for verdict, n in report.counts.items()),
            *(f"pending: {line}" for line in report.pending),
            *(f"skipped: {line}" for line in report.skipped),
            *report.lines]


def _merge(into: sentry_apply.Report, more: sentry_apply.Report) -> None:
    for verdict, n in more.counts.items():
        into.counts[verdict] += n
    into.lines += more.lines
    into.skipped += more.skipped
    into.pending += more.pending


def _use_app(intake: _Intake, access: github_app.Access, repos: list[str]) -> None:
    """Point GitHub at the App's tokens, never at the stored account."""
    auth = host_auth.begin([repos], access)
    for repo in repos:
        if auth.env(repo) is None:
            raise IntakeError(f"the GitHub App can't reach {repo}")
    intake.edges.github.auth = auth


def _client(intake: _Intake, secret: str):
    token = intake.edges.secret(secret).strip()
    if not token:
        raise IntakeError(f"no {secret} in the secret cache")
    return intake.edges.sentry(token)


def _writer(intake: _Intake, reader):
    """The write-token client, whose secret is read only here. Events are
    still fetched with the read token."""
    client = _client(intake, "SENTRY_WRITE_TOKEN")
    client.latest_event = reader.latest_event
    return client


def _context(intake: _Intake, org: str, slug: str, repository: Repository,
             ids=()) -> sentry_apply.Run:
    return sentry_apply.Run(org, slug, repository, frozenset(ids), intake.edges.now())


def _resume(intake: _Intake, org: str, mapped: dict, reader,
            report: sentry_apply.Report) -> None:
    for slug, repository in mapped.items():
        pending = list(intake.store.pending(org, slug))
        if pending:
            # The writes use the other token: a refused read token stops them here.
            find_issue(reader, org, pending[0])
            _merge(report, sentry_apply.resume(
                _context(intake, org, slug, repository), _writer(intake, reader),
                intake.edges.github, intake.store))


def _intake_project(intake: _Intake, org: str, mapped: dict,
                    report: sentry_apply.Report) -> None:
    access = github_app.Access(intake.edges.app)
    repos = [r.repo for r in mapped.values()]
    _use_app(intake, access, repos)
    reader = _client(intake, "SENTRY_READ_TOKEN")
    _resume(intake, org, mapped, reader, report)
    # Every Sentry project is judged before any verdict is applied.
    judged = [_judge(intake, reader, org, slug, repository)
              for slug, repository in mapped.items()]
    _use_app(intake, access, repos)   # the sessions may have outlived the tokens
    for context, verdicts in filter(None, judged):
        _merge(report, sentry_apply.apply(context, verdicts, _writer(intake, reader),
                                          intake.edges.github, intake.store))


# -- one Sentry project -------------------------------------------------------

def _judge(intake: _Intake, reader, org: str, slug: str,
           repository: Repository) -> tuple[sentry_apply.Run, Path] | None:
    """The context and the checked verdict file of one session; None when no
    issue is eligible."""
    try:
        issues = _prefetch(reader, org, _choose(intake, reader, org, slug))
        if not issues:
            return None
        ids = [i["id"] for i in issues]
        verdicts = _session(intake, org, slug, repository, issues)
        sentry_apply.read_verdicts(verdicts, frozenset(ids))
    except sentry_apply.VerdictError as e:
        # Its text quotes what the session wrote: log it, never send it.
        log.warning("sentry %s/%s: %s", org, slug, e)
        raise IntakeError(f"{slug}: missing or invalid verdict file") from None
    except Exception as e:  # noqa: BLE001 — name the Sentry project that failed
        raise IntakeError(f"{slug}: {sentry_apply.why(e)}") from e
    return _context(intake, org, slug, repository, ids), verdicts


def _candidates(reader, org: str, slug: str, backlog: dict) -> dict[str, dict]:
    """The listed issues and the backlog ones no longer listed, by id."""
    found = {str(i["id"]): i for i in reader.list_issues(org, slug)}
    for issue_id in backlog.keys() - found.keys():
        found[issue_id] = find_issue(reader, org, issue_id)
    # An id names a record file.
    return {i: issue for i, issue in found.items() if i.isdigit()}


def _wait_in_backlog(intake: _Intake, org: str, slug: str, issue_id: str,
                     issue: dict) -> None:
    """Save it while Sentry still says when it entered the inbox."""
    inbox = issue.get("inbox")
    if inbox:
        added = inbox.get("date_added")
        intake.store.add_backlog(
            org, slug, issue_id,
            datetime.fromisoformat(added) if added else intake.edges.now())


def _choose(intake: _Intake, reader, org: str, slug: str) -> list[str]:
    """The most frequent eligible issues, up to CAP. Every eligible one is in
    the backlog until its verdict is applied; the others leave it."""
    backlog = intake.store.backlog(org, slug)
    # Still pending after the resume: judging it again would change nothing.
    unfinished = set(intake.store.pending(org, slug))
    ready = {}
    for issue_id, issue in _candidates(reader, org, slug, backlog).items():
        if not sentry_apply.eligible(issue, slug, backlog.get(issue_id), intake.edges.now()):
            intake.store.drop_backlog(org, issue_id)
            continue
        _wait_in_backlog(intake, org, slug, issue_id, issue)
        if issue_id not in unfinished:
            ready[issue_id] = int(issue.get("count") or 0)
    return sorted(ready, key=ready.get, reverse=True)[:CAP]


def _prefetch(reader, org: str, ids: list[str]) -> list[dict]:
    """What the session reads of each issue. One gone since it was chosen is
    left out; the next run drops it from the backlog."""
    found = {i: find_issue(reader, org, i) for i in ids}
    return [{"id": i, "short": sentry_text.short_name(issue, i),
             "details": f"{sentry_text.facts(issue)}\n\n"
                        f"{sentry_text.quoted(issue, find_event(reader, org, i))}"}
            for i, issue in found.items() if issue]


def _open_issues(github, repo: str) -> list[dict]:
    return [{"number": i["number"], "title": i["title"],
             "body": (i.get("body") or "")[:BODY_CHARS]}
            for i in github.repo_issues(repo) if i["state"] == "OPEN"]


# -- the session --------------------------------------------------------------

def _write_inputs(directory: Path, org: str, slug: str, repo: str,
                  issues: list[dict], open_issues: list[dict]) -> None:
    directory.mkdir(parents=True)
    (directory / "prompt.md").write_text(
        render_sentry_intake_prompt({"org": org, "slug": slug, "repo": repo}))
    server = {"command": "sentry-mcp", "args": [f"{org}/{slug}", "--skills=inspect"],
              "env": {"SENTRY_CLI_NO_TELEMETRY": "1"}}
    for name, content in (("issues.json", {"issues": issues}),
                          ("github-issues.json", {"issues": open_issues}),
                          ("mcp.json", {"mcpServers": {MCP_SERVER: server}})):
        (directory / name).write_text(json.dumps(content, indent=2))


def _session_env(intake: _Intake) -> dict[str, str]:
    """The podman process's env: the read token and no other Sentry variable
    (SENTRY_ACCESS_TOKEN would override it)."""
    own = {k: v for k, v in os.environ.items() if not k.startswith("SENTRY_")}
    return {**own, "SENTRY_AUTH_TOKEN": intake.edges.secret("SENTRY_READ_TOKEN").strip()}


def _kill(intake: _Intake, name: str) -> None:
    try:
        intake.edges.run(["podman", "kill", name], capture_output=True, text=True,
                         timeout=60)
    except Exception:  # noqa: BLE001 — the timeout is what gets reported
        log.warning("could not kill %s", name, exc_info=True)


def _run_container(intake: _Intake, name: str, cmd: list[str]) -> None:
    try:
        proc = intake.edges.run(cmd, env=_session_env(intake), capture_output=True,
                                text=True, timeout=SESSION_TIMEOUT_SECONDS)
    except subprocess.TimeoutExpired:
        _kill(intake, name)
        raise IntakeError(f"session timed out after {SESSION_TIMEOUT_SECONDS // 60} min")
    if proc.returncode:
        log.warning("%s exited %s: %s", name, proc.returncode, (proc.stderr or "")[-300:])


def _session(intake: _Intake, org: str, slug: str, repository: Repository,
             issues: list[dict]) -> Path:
    """Run one session and return where its verdict file belongs. The directory
    and container names hold the run id and a number, never a slug."""
    number = next(intake.numbers)
    directory = Path(intake.state_dir) / RUNS_DIR / intake.run_id / str(number)
    _write_inputs(directory, org, slug, repository.repo, issues,
                  _open_issues(intake.edges.github, repository.repo))
    name = f"sentry-intake-{intake.run_id}-{number}"
    _run_container(intake, name, containers.intake_cmd(
        name, str(directory), intake.state_dir, intake.cfg.session_memory,
        intake.cfg.session_cpus, intake.entry.model_id, intake.entry.effort,
        mcp_server=MCP_SERVER))
    return directory / VERDICTS_FILE
