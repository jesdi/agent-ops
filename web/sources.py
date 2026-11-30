"""The I/O edge. Every filesystem/subprocess/network read or write the web
service performs lives here, so routes and read_model stay pure and tests
fake exactly one seam."""
from __future__ import annotations

import hashlib
import json
import subprocess
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Collection, Literal

from dispatcher import (claims, containers, exams, eventlog, execution_overrides, failures,
                        messages as msgq,
                        onboard, onboarding_sessions, priority, queue_ops, sentry_intake, state, task_artifacts, triage)
from dispatcher.usage import ProviderUsage
from dispatcher.usage_providers import ADAPTERS, fetch_provider
from dispatcher.config import Config, Repository, referenced_providers
from dispatcher.exam_runner import PrExam, PromptTooLong
from dispatcher.exam_threads import Ask, Prompt
from dispatcher.runtimes import runtime_for
from dispatcher.intents import write_intent
from dispatcher.queue_ops import QueuePlan
from dispatcher.sessions import session_name
from dispatcher.state import TaskState
from web import box_status

RANK_TTL_SECONDS = 15.0
DESCRIPTION_TTL_SECONDS = 300.0
DESCRIPTION_RETRY_SECONDS = 30.0  # cold failure: retry sooner than the TTL
TRIAGE_TTL_SECONDS = 5.0
DISPATCHER_KICK = ("systemctl", "--user", "start", "--no-block",
                   "agent-ops-dispatcher.service")


def _matching_quarantine_skipped(verdict: object, started_at: str) -> list | None:
    """Return skipped entries only from a well-shaped verdict for this pass."""
    if not isinstance(verdict, dict):
        return None
    skipped = verdict.get("skipped")
    if verdict.get("pass_started") != started_at or not isinstance(skipped, list):
        return None
    return skipped


def _is_quarantine_pair(entry: object) -> bool:
    return (isinstance(entry, list) and len(entry) == 2
            and isinstance(entry[0], str) and type(entry[1]) is int)


def _quarantine_pairs(skipped: list) -> frozenset[tuple[str, int]]:
    return frozenset((entry[0], entry[1]) for entry in skipped
                     if _is_quarantine_pair(entry))


def _iso(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat()


def _marker_since(path: Path) -> str | None:
    """The `since` the marker was written with; None when unreadable or absent
    from it. A missing file propagates: the marker is gone, not dark."""
    try:
        since = json.loads(path.read_text()).get("since")
    except FileNotFoundError:
        raise
    except (OSError, ValueError, AttributeError):  # unreadable, bad JSON, not an object
        return None
    return since if isinstance(since, str) else None


ArtifactStatus = Literal["published", "local", "expired", "unavailable"]


@dataclass(frozen=True)
class ArtifactResource:
    item: task_artifacts.StoredArtifact
    status: ArtifactStatus


@dataclass(frozen=True)
class ArtifactListing:
    items: list[ArtifactResource]
    expires_at: str
    expired: bool


def _quarantine_key(p: Path) -> tuple[str, int | None]:
    """(repository, issue) from the filename; issue None if it does not parse."""
    return state.parse_task_key(p.stem) or (p.stem.rsplit("-", 1)[0], None)


def _blocks_nothing(d, keyed_issue: int | None) -> bool:
    """Gone by its read, or unreadable with a name that keys no issue."""
    return d is failures.GONE or (not isinstance(d, dict) and keyed_issue is None)


def _quarantine_entry(p: Path) -> dict | None:
    """One quarantine_entries row, or None for a record that blocks nothing."""
    repository, keyed_issue = _quarantine_key(p)
    d = failures.read_quarantine(p)
    if _blocks_nothing(d, keyed_issue):
        return None
    readable = isinstance(d, dict)
    # Blank defaults keep FailuresView's model valid for a readable record
    # that is missing a field, and for an unreadable one.
    entry = {**failures.QUARANTINE_DEFAULTS, **(d if readable else {}),
             "repository": repository, "readable": readable}
    if keyed_issue is not None:
        entry["task_issue"] = keyed_issue
    return entry


@dataclass(frozen=True)
class StartedTurn:
    """A reserved exam chat turn, ready to run: the model command, the prompt for its stdin,
    the parser of its JSON lines and how long it may take."""
    id: str
    argv: list[str]
    prompt: str
    text_of: Callable[[dict], str]
    timeout: int


class Sources:
    def __init__(self, state_dir: str, sessions, github,
                 clock: Callable[[], float] = time.time,
                 systemctl: tuple[str, ...] = DISPATCHER_KICK,
                 pr_exam: PrExam | None = None):
        # The state dir only: the config (models included) has one owner,
        # web.app, which can change it while the console runs.
        self._state_dir = state_dir
        self._sessions = sessions
        self._github = github
        self._clock = clock
        self._systemctl = systemctl
        self._pr_exam = pr_exam or PrExam()
        self._rank_cache: dict[str, dict] = {}
        self._desc_cache: dict[tuple[str, int], dict] = {}
        self._triage_running: tuple[float, bool, int] | None = None

    @property
    def state_dir(self) -> Path:
        return Path(self._state_dir)

    # -- reads -----------------------------------------------------------

    def onboarding_records(self) -> list[onboard.Record]:
        return onboard.list_records(self.state_dir)

    def onboarding_record(self, project: str) -> onboard.Record | None:
        return onboard.load_record(self.state_dir, project)

    def onboarding_pending(self) -> list[dict]:
        return onboard.pending_intents(self.state_dir)

    def submit_onboarding(self, action: str, project: str, payload: dict, actor: str) -> str:
        path = onboard.write_intent(self.state_dir, action, project, payload, actor,
                                    int(self._clock() * 1000))
        try:
            subprocess.run(("systemctl", "--user", "start", "--no-block",
                            "agent-ops-onboard.service"), capture_output=True, timeout=5, check=True)
        except (OSError, subprocess.SubprocessError) as exc:
            print(f"onboarding kick failed (timer will retry): {exc}")
        return path.name

    def request_exam(self, repo: str, pr: int) -> dict:
        doc = exams.request(self.state_dir, repo, pr)
        self._kick_dispatcher()
        return doc

    def submit_exam(self, repo: str, pr: int, attempt: int, head_sha: str, answers: dict) -> None:
        exams.submit(self.state_dir, repo, pr, attempt, head_sha, answers)
        self._kick_dispatcher()

    def bypass_exam(self, repo: str, pr: int, attempt: int, head_sha: str, question: str, on: bool) -> None:
        exams.bypass(self.state_dir, repo, pr, attempt, head_sha, question, on)

    def start_turn(self, cfg: Config, now: datetime, repo: str, pr: int, ask: Ask) -> StartedTurn:
        """Reserve an exam chat turn with its prompt and the model the usage gate admits; Refused
        (exams.Refused) when the attempt may not take it, no model is admitted, or the skill
        will not build its prompt. Nothing is stored unless it is reserved."""
        prompt = exams.prepare_turn(self.state_dir, repo, pr, ask)
        chosen = exams.entry(cfg, self.usage(referenced_providers(cfg)), now)
        if chosen is None:
            raise exams.Refused(exams.Refusal.USAGE, "unavailable: usage limit")
        text = self._context(prompt)
        turn_id = exams.start_turn(self.state_dir, repo, pr, ask)
        argv = containers.turn_cmd(f"turn-{turn_id}", str(self.state_dir), cfg.session_memory, cfg.session_cpus,
                                   chosen.model_id, chosen.effort)
        return StartedTurn(turn_id, argv, text, runtime_for(chosen.model_id).stream_text, exams.TIMEOUT)

    def _context(self, prompt: Prompt) -> str:
        try:
            return self._pr_exam.context(prompt.exam, prompt.diff, prompt.body, prompt.turn)
        except PromptTooLong:
            raise exams.Refused(exams.Refusal.TOO_LONG, "PR too large for chat") from None
        except (ValueError, OSError, subprocess.SubprocessError) as exc:
            raise exams.Refused(exams.Refusal.UNAVAILABLE, f"the chat prompt could not be built: {exc}") from None

    def end_turn(self, repo: str, pr: int, attempt: int, turn_id: str, text: str, error: str | None) -> bool:
        """Store a turn's reply; False when it was dropped (exams.end_turn)."""
        return exams.end_turn(self.state_dir, repo, pr, attempt, turn_id, text, error)

    def exams(self) -> list[dict]:
        return exams.listing(self.state_dir)

    def service_timers(self) -> list[dict]:
        return box_status.systemd_timers()

    def service_runs(self) -> dict[str, list[dict]]:
        return box_status.service_runs()

    def start_unit(self, unit: str) -> None:
        subprocess.run(("systemctl", "--user", "start", "--no-block", unit),
                       capture_output=True, timeout=5, check=True)

    def stop_unit(self, unit: str) -> None:
        subprocess.run(("systemctl", "--user", "stop", unit),
                       capture_output=True, timeout=30, check=True)

    def disable_timer(self, unit: str) -> None:
        subprocess.run(("systemctl", "--user", "disable", "--now", unit),
                       capture_output=True, timeout=30, check=True)

    def enable_timer(self, unit: str) -> None:
        subprocess.run(("systemctl", "--user", "enable", "--now", unit),
                       capture_output=True, timeout=30, check=True)

    def kick_recorder(self) -> None:
        """Start a services recorder pass; the console never fails on it."""
        subprocess.run(("systemctl", "--user", "start", "--no-block", "agent-ops-services-record.service"),
                       capture_output=True, timeout=5)

    def exam_view(self, repo: str, pr: int) -> dict | None:
        return exams.view(self.state_dir, repo, pr)

    def tasks(self) -> list[TaskState]:
        return state.load_all(self._state_dir)

    def task(self, repository: str, issue: int) -> TaskState | None:
        active = next((task for task in self.tasks()
                       if (task.repository, task.issue) == (repository, issue)), None)
        return active or state.load_archived(self.state_dir, repository, issue)

    def execution_override(self, repository: str, issue: int):
        return execution_overrides.load(self.state_dir, repository, issue)

    def set_execution_override(self, repository: str, issue: int, *, model: str,
                               bypass_usage: bool) -> None:
        execution_overrides.save(
            self.state_dir, repository, issue,
            execution_overrides.ExecutionOverride(model, bypass_usage))
        self._kick_dispatcher()

    def artifacts(self, repository: str, issue: int) -> ArtifactListing:
        index = task_artifacts.read(self.state_dir, repository, issue)
        resources = [ArtifactResource(item, self._artifact_status(repository, issue, item, index.expired))
                     for item in index.items]
        return ArtifactListing(resources, index.expires_at, index.expired)

    def _artifact_status(self, repository: str, issue: int, item: task_artifacts.StoredArtifact,
                         expired: bool) -> ArtifactStatus:
        if item.publication:
            return "published"
        if expired:
            return "expired"
        if task_artifacts.content_path(self.state_dir, repository, issue, item.id):
            return "local"
        return "unavailable"

    def artifact_content(self, repository: str, issue: int, artifact_id: str) -> bytes | None:
        path = task_artifacts.content_path(self.state_dir, repository, issue, artifact_id)
        if path is None:
            return None
        try:
            return path.read_bytes()
        except FileNotFoundError:
            return None

    def rank_rows(self, repositories: list[Repository]) -> tuple[list[dict], str, bool]:
        """One project's rank rows (github rank_rows: `repositories` are its
        members), cached per project."""
        now = self._clock()
        key = repositories[0].project.name
        cached = self._rank_cache.get(key)
        if cached and now - cached["fetched_at"] < RANK_TTL_SECONDS:
            return cached["rows"], cached["as_of"], cached["stale"]
        try:
            rows = self._github.rank_rows(repositories)
        except Exception:
            current = self._rank_cache.get(key)
            if current is not cached and current is not None:
                return current["rows"], current["as_of"], current["stale"]
            # Re-probe gh once per TTL, not per request: the failure is cached
            # as a stale entry (never a blank queue if a cache ever existed).
            entry = {"rows": cached["rows"] if cached else [],
                     "as_of": cached["as_of"] if cached else _iso(now),
                     "fetched_at": self._clock(), "stale": True}
            self._rank_cache[key] = entry
            return entry["rows"], entry["as_of"], True
        self._rank_cache[key] = {
            "rows": rows, "fetched_at": now, "as_of": _iso(now), "stale": False}
        return rows, _iso(now), False

    def issue_description(self, repo: str, number: int) -> dict:
        """gh-backed issue body with a TTL cache. A fetch failure serves the
        last cached value if one exists (stale beats blank, cf. rank_rows);
        cold-cache failure returns an explicit error payload, never raises.
        Either way the failure is cached, so gh is re-probed once per window
        (the TTL, or DESCRIPTION_RETRY_SECONDS after a cold failure)."""
        now = self._clock()
        key = (repo, number)
        cached = self._desc_cache.get(key)
        if cached and now - cached["at"] < cached["ttl"]:
            return cached["data"]
        try:
            d = self._github.issue_view(repo, number)
            data = {"title": str(d.get("title") or ""),
                    "body": str(d.get("body") or ""),
                    "url": str(d.get("url") or ""),
                    "fetched_at": _iso(now), "error": ""}
            ttl = DESCRIPTION_TTL_SECONDS
            cache_at = now
        except Exception as exc:
            current = self._desc_cache.get(key)
            if current is not cached and current is not None:
                return current["data"]
            if cached and not cached["data"]["error"]:
                data, ttl = cached["data"], DESCRIPTION_TTL_SECONDS
            else:
                data = {"title": "", "body": "", "url": "",
                        "fetched_at": _iso(now), "error": str(exc) or type(exc).__name__}
                ttl = DESCRIPTION_RETRY_SECONDS
            cache_at = self._clock()
        self._desc_cache[key] = {"data": data, "at": cache_at, "ttl": ttl}
        return data

    def usage(self, routed: Collection[str]) -> dict[str, ProviderUsage]:
        """Every `routed` provider (config.referenced_providers of the config
        in force), plus any other provider whose adapter reads (Codex run by
        hand while no track lists openai). The dispatcher admits on the
        routed set alone; an unrouted provider that reads unavailable (no
        login) is noise here, so it is left out."""
        routed = set(routed)
        usages = {p: fetch_provider(p, self._state_dir, now=self._clock)
                  for p in sorted(routed | ADAPTERS.keys())}
        return {p: u for p, u in usages.items()
                if p in routed or u.source != "unavailable"}

    def auth_dark_since(self) -> str | None:
        """When the dispatcher's `auth-dark` marker says the login went dark,
        None when it is absent. Read-only: only the dispatcher writes or
        deletes it. A marker that parses to no `since`, or cannot be read,
        still reports dark, with its mtime; one deleted mid-read reads as
        absent."""
        path = self.state_dir / "auth-dark"
        try:
            since = _marker_since(path)
            return since if since is not None else _iso(path.stat().st_mtime)
        except FileNotFoundError:
            return None
        except OSError:  # unreadable: still dark, by mtime, unless it vanished
            try:
                return _iso(path.stat().st_mtime)
            except FileNotFoundError:
                return None
            except OSError:  # metadata unreadable too: dark, since now
                return _iso(time.time())

    def quarantine_entries(self) -> list[dict]:
        """Every quarantine record, for /api/failures, the retry route's "is
        this issue quarantined?" check and the board's claim forecast.

        Keyed the way failures.check_quarantine keys them: by FILENAME
        (`{repository}-{issue}.json`), which is the only thing a lookup can match,
        so a body whose task_issue disagrees with its name cannot shift the
        key that /api/task/{issue}/retry validates against. Names that do not
        fit the scheme fall back to the body's task_issue.

        Read through failures.read_quarantine, the dispatcher's own reader.
        An unreadable record still blocks its issue, so it is listed with
        `readable: False` and blank fields (blocker_issue 0: no blocker
        lookup) — unless its name does not parse, then nothing keys it and
        it blocks nothing. A record gone by its read is not listed.
        This route may never 500.
        """
        root = self.state_dir / "quarantine"
        paths = sorted(root.glob("*.json")) if root.exists() else []
        return [e for e in map(_quarantine_entry, paths) if e is not None]

    def quarantine_verdict(self, heartbeat: dict | None) -> frozenset[tuple[str, int]]:
        """Read the dispatcher's quarantine snapshot only for its matching pass."""
        if not isinstance(heartbeat, dict):
            return frozenset()
        started_at = heartbeat.get("started_at")
        if not isinstance(started_at, str):
            return frozenset()
        try:
            verdict = json.loads(failures.quarantine_verdict_path(self.state_dir).read_text())
        except (OSError, ValueError):
            return frozenset()
        skipped = _matching_quarantine_skipped(verdict, started_at)
        if skipped is None:
            return frozenset()
        return _quarantine_pairs(skipped)

    def fingerprint_entries(self) -> list[dict]:
        root = self.state_dir / "failures"
        entries = []
        for p in sorted(root.iterdir()) if root.exists() else []:
            try:
                d = json.loads(p.read_text())
            except (json.JSONDecodeError, OSError):
                continue
            entries.append({"fingerprint": p.name, **d})
        return entries

    def issue_open(self, repo: str, number: int) -> bool | None:
        try:
            return self._github.issue_state(repo, number) == "OPEN"
        except Exception:
            return None  # unknown, surfaced as such — never a guess

    def pass_heartbeat(self) -> dict | None:
        try:
            d = json.loads((self.state_dir / "pass.json").read_text())
        except (OSError, ValueError):
            # OSError: file missing or unreadable.
            # ValueError (incl. JSONDecodeError): torn write mid-UTF-8 or
            # invalid JSON — pass.json is rewritten every dispatcher pass,
            # so a partial read is realistic (cf. _read_snapshot same idiom).
            return None
        return d if isinstance(d, dict) else None

    def onboarding_running(self) -> int:
        return onboarding_sessions.running(self.state_dir)

    def triage_state(self) -> tuple[bool, int]:
        """(claims_paused, units the triage sweep and the Sentry intake hold)
        from at most ONE session-layer probe of each per TRIAGE_TTL_SECONDS
        window (the request files are read on every call).

        Mirrors dispatcher/main.py's _run_pass, which evaluates triage.running()
        once per pass: running() is a real subprocess with timeout=30, and asking
        for the two signals separately would run it twice per board request.

        Degrades to (False, 0) on any error: both are the non-blocking values. A
        read failure must not make the console claim claims are paused, nor
        reduce the effective capacity it shows. A raising probe is cached as not
        running for the window, so a wedged server costs one slow probe per TTL,
        not one per request.
        """
        running, held = self._probe_sweeps()
        try:
            paused = claims.requests_pending(self.state_dir) or running
        except Exception:
            paused = running
        return paused, held

    def _probe_sweeps(self) -> tuple[bool, int]:
        """(triage sweep running, units both sweeps hold), cached for
        TRIAGE_TTL_SECONDS; see triage_state."""
        cached = self._triage_running
        if cached is not None and self._clock() - cached[0] < TRIAGE_TTL_SECONDS:
            return cached[1:]
        try:
            running = triage.running()
        except Exception:
            running = False
        try:
            held = claims.sweeps_held(self.state_dir, running)
        except Exception:
            held = int(running)
        # stamped after the probe: a slow (30 s) probe must not expire its own window
        self._triage_running = (self._clock(), running, held)
        return running, held

    def claims_paused_by(self) -> str:
        """What claims wait for, in words; "" when nothing pauses them. Reuses
        triage_state's cached probe. Degrades to "" like it."""
        try:
            running, _ = self._probe_sweeps()
            causes = []
            if running or triage.load_request(self.state_dir) is not None:
                causes.append("triage sweep")
            if sentry_intake.pending(self.state_dir):
                causes.append("Sentry intake")
        except Exception:
            return ""
        return f"{' and '.join(causes)} pending" if causes else ""

    def intake_running(self) -> int:
        """The Sentry intake's unit from its lock alone, for the snapshot,
        which asks herdr nothing."""
        return int(sentry_intake.locked(self.state_dir))

    def events_tail(self, limit: int) -> list[dict]:
        # Degrade to [] rather than 500: an unreadable event log costs
        # duration/timeline data but must never break /api/board or
        # /api/task/{issue}. A torn append (UnicodeDecodeError -> ValueError)
        # is realistic because the dispatcher appends under normal operation.
        try:
            return eventlog.read_tail(self._state_dir, limit=limit)
        except (OSError, ValueError):
            return []

    def last_claims(self) -> dict[str, str]:
        # Same degrade as events_tail: an unreadable log only loses the
        # forecast's tie-break, never /api/board.
        try:
            return claims.last_claims(self._state_dir)
        except (OSError, ValueError):
            return {}

    def stage_signal(self, worktree: str) -> state.StageSignal | None:
        return state.read_stage_signal(worktree)

    def pane_tail(self, repository: str, issue: int) -> str:
        try:
            if self._sessions.is_alive(repository, issue):
                return self._sessions.capture_tail(repository, issue)
        except Exception:
            # capture runs the session CLI with timeout=30, which RAISES on a wedged
            # server. A missing tail degrades the task view; it must never
            # 500 it (cf. issue_open degrading to None).
            return ""
        return self._read_snapshot(repository, issue)

    def pane_history(self, repository: str, issue: int, lines: int = 2000) -> str:
        try:
            if self._sessions.is_alive(repository, issue):
                return self._sessions.capture_history(repository, issue, lines)
        except Exception:
            # Same degrade contract as pane_tail: a wedged session server
            # (capture_history runs with timeout=30 and RAISES) must never
            # 500 the history view.
            return ""
        return self._read_snapshot(repository, issue)

    def _read_snapshot(self, repository: str, issue: int) -> str:
        """Dead session: serve the scrollback Sessions.end() persisted, keyed
        by the session name (task-<repository>-<issue>.txt). Falls back to
        the legacy task-<issue>.txt for a snapshot written before this
        deploy — Sessions.end() only ever writes the modern name, so a
        legacy file only exists from before the (repository, issue) rekey.
        Missing/unreadable file (pre-feature parks) degrades to ''."""
        for name in (f"{session_name(repository, issue)}.txt",
                    f"task-{issue}.txt"):
            try:
                return (self.state_dir / "snapshots" / name).read_text()
            except (OSError, ValueError):
                # OSError: file missing or unreadable.
                # ValueError: includes UnicodeDecodeError when snapshot is
                # corrupt/truncated mid-UTF-8.
                continue
        return ""

    def session_alive(self, repository: str, issue: int) -> bool:
        return self._sessions.is_alive(repository, issue)

    def pending_intents(self) -> list[dict]:
        root = self.state_dir / "intents"
        out = []
        for p in sorted(root.glob("*.json")) if root.exists() else []:
            try:
                d = json.loads(p.read_text())
            except (json.JSONDecodeError, OSError):
                continue
            out.append({"action": d.get("action", ""),
                        "repository": d.get("repository", d.get("target", "")),
                        "issue": d.get("issue", 0),
                        "actor": d.get("actor", ""),
                        "created_at": d.get("created_at", ""),
                        "id": p.name,
                        "text": str((d.get("payload") or {}).get("text", "")),
                        "payload": d.get("payload") or {}})
        return out

    def state_fingerprint(self) -> str:
        root = self.state_dir
        # The mode moves the board's next-launch models and the usage panel.
        mode = root / priority.FILE

        def digest(paths) -> str:
            h = hashlib.sha256()
            for p in sorted(paths):
                try:
                    st = p.stat()
                except OSError:
                    continue
                h.update(f"{p.name}:{st.st_mtime_ns}:{st.st_size};".encode())
            return h.hexdigest()[:16]

        board = digest(
            list(root.glob("task-*.json")) + list(root.glob("waiting-*"))
            + list(root.glob(f"{state.WAKE_BLOCKED_PREFIX}*"))
            + list((root / execution_overrides.DIR).glob("*.json"))
            + list((root / "messages").glob("*.jsonl"))
            + list((root / "artifacts").glob("*/index.json"))
            + [root / "pass.json", mode])
        usage = digest(sorted((root / "usage").glob("*.json"))
                       + [root / "budget-stalled", root / "auth-dark", mode])
        failures = digest(
            (list((root / "failures").iterdir())
             if (root / "failures").exists() else [])
            + (list((root / "quarantine").iterdir())
               if (root / "quarantine").exists() else []))
        exams = digest((root / "exams").glob("*/*/*/state.json"))
        events = root / "events.jsonl"
        history = str(events.stat().st_size) if events.exists() else "0"
        # Note: "board" and "queue" share the same digest (an intentional
        # pre-existing alias). Adding pass.json to the board list means a
        # completed dispatcher pass also invalidates the "queue" SSE key.
        # This is harmless — the 15 s rank_rows TTL absorbs the extra ping —
        # but it was not deliberate coupling; recorded here for future readers.
        return json.dumps({"board": board, "queue": board,
                           "usage": usage, "failures": failures,
                           "history": history, "exams": exams}, sort_keys=True)

    def messages(self, repository: str, issue: int) -> list:
        return msgq.all_messages(self._state_dir, repository, issue)

    def undelivered_counts(self) -> dict[tuple[str, int], int]:
        return msgq.undelivered_counts(self._state_dir)

    def wake_blocked_issues(self) -> set[tuple[str, int]]:
        """(repository, issue) pairs currently denied a wake for want of a free
        slot/capacity, parsed from wake-blocked-<repository>-<issue> markers.
        A legacy issue-only marker names no repository and is skipped; the
        dispatcher migrates or drops those at pass start."""
        out: set[tuple[str, int]] = set()
        for p in self.state_dir.glob(f"{state.WAKE_BLOCKED_PREFIX}*"):
            key = state.parse_task_key(p.name.removeprefix(state.WAKE_BLOCKED_PREFIX))
            if key is not None:
                out.add(key)
        return out

    # -- writes ----------------------------------------------------------

    def _kick_dispatcher(self) -> None:
        try:  # best-effort kick; the 5-minute timer is the floor
            subprocess.run(self._systemctl, capture_output=True, timeout=5)
        except (OSError, subprocess.SubprocessError) as e:
            print(f"dispatcher kick failed (non-fatal): {e}")

    def submit_intent(self, action: str, repository: str, issue: int,
                      payload: dict, actor: str) -> str:
        path = write_intent(self._state_dir, action, repository, issue,
                            payload, actor, int(self._clock() * 1000))
        self._kick_dispatcher()
        return path.name

    def apply_queue_plan(self, repository: Repository, issue: int,
                         plan: QueuePlan) -> None:
        queue_ops.apply_plan(self._github, repository, issue, plan)

    def append_event(self, event: str, *, repository: str = "", issue: int = 0,
                     actor: str = "", detail: str = "") -> None:
        eventlog.append_event(self._state_dir, event, repository=repository,
                              issue=issue, actor=actor, detail=detail)
