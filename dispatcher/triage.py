"""Nightly backlog triage: request/cursor state, repo enumeration, and the
sweep runner. The systemd timer enqueues a request; each dispatcher pass
launches the sweep in a herdr tab labelled `triage` (in the `agent-ops`
workspace) via `Tab.ensure`; the tab's liveness is the capacity signal."""
from __future__ import annotations

import json
import subprocess
from datetime import datetime, timedelta, timezone
from pathlib import Path

from dispatcher import (board, containers, github_app, priority, runners,
                        task_tokens, triage_apply, triage_prefetch)
from dispatcher.config import Config, policy_for, routed_providers
from dispatcher.models import Entry, triage_entry, tracks_text
from dispatcher.prompts import render_triage_prompt
from dispatcher.state import write_json_atomic
from dispatcher.usage import admits, verdict_note
from dispatcher.usage_providers import fetch_all

REQUEST_FILE = "triage-request.json"
REQUEST = runners.Request(REQUEST_FILE)
CURSORS_FILE = "triage_cursors.json"
TRIAGE_DIR = "triage"
TAB_LABEL = "triage"


def _cursor_now() -> str:
    """Now as a GitHub *search* timestamp: whole seconds, `Z` suffix.

    Cursors are interpolated into `--search "updated:>{cursor}"`. GitHub's
    search date grammar accepts `YYYY-MM-DD` or `YYYY-MM-DDTHH:MM:SS±HH:MM`
    only — fractional seconds are not in it, and an unparseable date
    qualifier is not an error: GitHub degrades it to free text, so the query
    matches ~nothing and every repo silently reports "nothing new". Same
    second-granularity lesson as main._cursor_now(), different consumer.

    Stepped back one second for the same reason main does: the qualifier is a
    strict `updated:>`, so an issue touched during the second the sweep
    started would otherwise fall outside tomorrow's window too and never be
    triaged. A one-second overlap can at worst re-triage an issue touched in
    that exact second — a redundant look beats a silent miss."""
    return ((datetime.now(timezone.utc).replace(microsecond=0)
             - timedelta(seconds=1)).strftime("%Y-%m-%dT%H:%M:%SZ"))


def _normalize_cursor(value: str) -> str | None:
    """Coerce a stored cursor into the search-safe shape, or None if it is
    not a timestamp at all. Cursors written before the shape was fixed carry
    microseconds; rewriting them on load is what keeps those repos from
    querying with a qualifier GitHub silently ignores. An uninterpretable
    cursor is dropped rather than passed through — the repo then re-seeds
    (triaging nothing once) instead of degrading to free-text search
    forever."""
    try:
        dt = datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (dt.astimezone(timezone.utc).replace(microsecond=0)
            .strftime("%Y-%m-%dT%H:%M:%SZ"))


def running() -> bool:
    """True while the sweep runs: its tab is busy. Claims pause and a unit is
    held for it, so unknown busyness fails closed to running."""
    return runners.busy(TAB_LABEL)


def enqueue(state_dir: str | Path) -> bool:
    if running() or REQUEST.pending(state_dir):
        return False
    REQUEST.write(state_dir)
    return True


def load_cursors(state_dir: str | Path) -> dict[str, str]:
    try:
        raw = json.loads((Path(state_dir) / CURSORS_FILE).read_text())
        normalized = {k: _normalize_cursor(str(v)) for k, v in raw.items()}
    except (FileNotFoundError, json.JSONDecodeError, AttributeError):
        return {}
    return {k: v for k, v in normalized.items() if v is not None}


def save_cursors(state_dir: str | Path, cursors: dict[str, str]) -> None:
    p = Path(state_dir) / CURSORS_FILE
    write_json_atomic(p, cursors, indent=2, sort_keys=True)


def triage_repos(cfg: Config) -> list[str]:
    repos = [t.repo for t in cfg.repositories]
    if cfg.infra_repo and cfg.infra_repo not in repos:
        repos.append(cfg.infra_repo)
    return repos


class SweepError(Exception):
    pass


def _clone_for(cfg: Config, repo: str) -> str:
    for t in cfg.repositories:
        if t.repo == repo:
            return t.clone_path
    return str(Path.home() / "agent-ops")


def _session_name(repo: str) -> str:
    return "triage-" + repo.replace("/", "-")


def _policy_for_repo(cfg: Config, repo: str):
    repository = next((t for t in cfg.repositories if t.repo == repo), None)
    return policy_for(cfg, repository)


def _run_session(cfg: Config, repo: str, blob: dict, started_date: str,
                 entry: Entry, run=subprocess.run,
                 app: github_app.Client | None = None) -> dict:
    """`app` None (no App wired) fails the repo: triage never falls back to
    the host's gh config."""
    if app is None:
        raise SweepError("no GitHub App wired: triage has no token for this repository")
    with task_tokens.triage(github_app.Access(app), cfg.state_dir, repo) as token_dir:
        return _session(cfg, repo, blob, started_date, entry, run, token_dir)


def _session(cfg: Config, repo: str, blob: dict, started_date: str,
             entry: Entry, run, token_dir: str) -> dict:
    triage_dir = Path(cfg.state_dir) / TRIAGE_DIR
    triage_dir.mkdir(parents=True, exist_ok=True)
    stem = f"{repo.replace('/', '-')}-{started_date}"
    fname = f"{stem}.json"
    decisions_path = triage_dir / fname
    decisions_path.unlink(missing_ok=True)
    prompt = render_triage_prompt({
        "repo": repo,
        "decisions_path": f"/triage/{fname}",
        "context_json": json.dumps(triage_prefetch.bound(blob), indent=2),
        "tracks": tracks_text(_policy_for_repo(cfg, repo)),
    })
    # The prompt goes through the /triage mount, never through argv — see
    # containers.triage_cmd for the 128 KiB MAX_ARG_STRLEN reason.
    prompt_name = f"{stem}-prompt.md"
    (triage_dir / prompt_name).write_text(prompt)
    name = _session_name(repo)
    cmd = containers.triage_cmd(name, _clone_for(cfg, repo),
                                str(triage_dir), cfg.session_memory,
                                cfg.session_cpus, entry.model_id,
                                f"/triage/{prompt_name}", effort=entry.effort,
                                gh_config=token_dir)
    try:
        proc = runners.run_container(run, name, cmd)
    except subprocess.TimeoutExpired:
        raise SweepError(f"session timed out after "
                         f"{runners.SESSION_TIMEOUT_SECONDS // 60} min")
    return _read_decisions(decisions_path, proc)


def _read_decisions(decisions_path: Path, proc) -> dict:
    """What the session `proc` wrote; SweepError when that isn't usable."""
    if not decisions_path.exists():
        stderr_tail = (proc.stderr or "")[-300:].strip()
        raise SweepError(
            f"session wrote no decisions file "
            f"(rc={proc.returncode}"
            + (f", stderr: {stderr_tail}" if stderr_tail else "")
            + ")"
        )
    try:
        return json.loads(decisions_path.read_text())
    except json.JSONDecodeError as e:
        raise SweepError(f"decisions file is not valid JSON: {e}") from e


def _summary(repo: str, result: triage_apply.ApplyResult) -> list[str]:
    lines = [f"{repo}: {result.labeled} labeled, {result.scored} scored, "
             f"{result.comments} "
             f"comment(s), {len(result.closes)} close(s) suggested, "
             f"{len(result.rejected)} rejected"]
    lines += [f"  {c}" for c in result.closes]
    lines += [f"  rejected: {r}" for r in result.rejected]
    return lines


def _board(cfg: Config, repo: str, lines: list[str], run):
    """The repo's board, with stale cards repaired and what the sweep cannot
    reach reported. None for a repo outside the config, and when the board
    cannot be read: labels are still worth triaging without it."""
    repository = next((t for t in cfg.repositories if t.repo == repo), None)
    if repository is None:
        return None
    try:
        brd = board.read(repo, repository.project.board.owner,
                         repository.project.board.number, run=run)
    except Exception as e:  # noqa: BLE001 — degrade to label-only triage
        lines.append(f"{repo}: board unavailable, labels only — {e}")
        return None
    lines.extend(f"{repo}: {line}" for line in brd.repair())
    missing = brd.off_board()
    if missing:
        lines.append(f"{repo}: not on the board, cannot be scored: "
                     + ", ".join(f"#{n}" for n in missing))
    return brd


def _triage_repo(cfg: Config, deps, repo: str, cursor: str, started: str,
                 entry: Entry, lines: list[str], run) -> bool:
    """Triage what changed in `repo` since `cursor` and add its report lines.
    False holds the cursor."""
    brd = _board(cfg, repo, lines, run)
    blob = triage_prefetch.prefetch(repo, cursor, run=run)
    if brd is not None:
        triage_prefetch.add_board(blob, brd, run=run)
    if not blob["issues"]:
        lines.append(f"{repo}: nothing new")
        return True
    decisions = _run_session(cfg, repo, blob, started[:10], entry, run=run,
                             app=deps.app)
    inventory = frozenset(l["name"] for l in blob["labels"])
    result = triage_apply.apply(repo, decisions, inventory, run=run, board=brd)
    lines.extend(_summary(repo, result))
    # apply() no longer raises on a failed write, so a repo whose every
    # write GitHub refused (expired token, rate limit) would otherwise
    # advance its cursor and never see this window again. Nothing
    # written + at least one gh failure = retry tomorrow. Partial
    # success still advances: re-running would duplicate what landed.
    if result.write_failures and result.nothing_written():
        lines.append("  cursor held — every write failed; "
                     "this window is retried tomorrow")
        return False
    return True


def run_sweep(cfg: Config, deps, run=subprocess.run) -> None:
    REQUEST.clear(cfg.state_dir)
    task_tokens.prune_triage(cfg.state_dir)
    started = _cursor_now()  # the value every advanced cursor is set to
    usages = fetch_all(cfg)
    now = datetime.now(timezone.utc)
    admitted = lambda m: admits(usages, m, now, cfg.pace).admitted  # noqa: E731
    order = priority.order(priority.load(cfg.state_dir, routed_providers(cfg)),
                           usages, now, cfg.pace)
    entry = triage_entry(cfg.models, admitted, order)
    if entry is None:
        first = admits(usages, order(cfg.models.triage)[0].model_id, now, cfg.pace)
        deps.notifier.send("triage_report", lines=[
            f"skipped — usage gate ({verdict_note(first, now)})"])
        return
    cursors = load_cursors(cfg.state_dir)
    lines: list[str] = []
    for repo in triage_repos(cfg):
        cursor = cursors.get(repo)
        if cursor is None:
            cursors[repo] = started
            lines.append(f"{repo}: cursor seeded, nothing triaged")
            continue
        try:
            if _triage_repo(cfg, deps, repo, cursor, started, entry, lines, run):
                cursors[repo] = started
        except Exception as e:  # noqa: BLE001 — isolate repos from each other
            lines.append(f"{repo}: FAILED — {e}")
    save_cursors(cfg.state_dir, cursors)
    deps.notifier.send("triage_report", lines=lines,
                       triage_dir=str(Path(cfg.state_dir) / TRIAGE_DIR))


def guarded_sweep(cfg: Config, deps) -> None:
    try:
        run_sweep(cfg, deps)
    except Exception as e:  # noqa: BLE001 — notify, then let systemd see it
        deps.notifier.send("triage_report", lines=[f"sweep crashed: {e}"])
        raise


LAUNCH_ENV_VARS = ("TELEGRAM_BOT_TOKEN", "TELEGRAM_CHAT_ID",
                   "AGENT_OPS_STATE_DIR", "GH_PROJECT_TOKEN",
                   "OP_SERVICE_ACCOUNT_TOKEN",  # the runner mints triage tokens via op
                   "AGENT_OPS_COMMAND_WRAPPER")  # its podman sessions start through it


def _launch_env() -> dict[str, str]:
    """The dispatcher's own credentials, forwarded into the sweep's tab as
    `--env` pairs (herdr's `tab create --env`).

    Sessions.launch only ever starts podman, whose credentials arrive
    through mounted volumes; the sweep runner is a dispatcher *Python*
    process and needs the Telegram credentials the pass got from `op run`,
    and the project-scope token its board reads and writes run with.
    A pane's shell inherits the herdr *server's* environment, and that
    server is the agent-ops-herdr user unit — no `op run`, no Telegram
    credentials — so without forwarding the only symptom is a silent sweep.

    A variable that is unset is simply not forwarded — the runner's own
    fallbacks (containers._state_dir, Notifier's missing-credential warning)
    then apply, exactly as they would in-process."""
    return runners.forwarded(LAUNCH_ENV_VARS)


def tick(cfg: Config, deps, config_path: str, free: int) -> bool:
    """Once per dispatcher pass: expire or launch a pending request, on the
    `free` capacity units left. The request file survives until the runner
    consumes it, so claims stay paused across the launch gap; the herdr tab's
    liveness is the running signal (no separate marker to leak on a crash).
    True when this call launched: the pass counts that unit without asking
    herdr again."""
    if not REQUEST.pending(cfg.state_dir) or running():
        return False
    if REQUEST.expired(cfg.state_dir):
        REQUEST.clear(cfg.state_dir)
        deps.notifier.send("triage_report",
                           lines=["skipped — no capacity within 2 h"])
        return False
    if free <= 0:
        return False  # wait for a natural release; never preempt
    return _launch(cfg, deps, config_path)


def _launch(cfg: Config, deps, config_path: str) -> bool:
    """Start the sweep runner in its tab. A failed launch drops the request
    and reports it."""
    failure = runners.launch(TAB_LABEL, "--triage-run", config_path, _launch_env())
    if failure:
        REQUEST.clear(cfg.state_dir)
        deps.notifier.send("triage_report", lines=[f"launch failed: {failure}"])
    return not failure
