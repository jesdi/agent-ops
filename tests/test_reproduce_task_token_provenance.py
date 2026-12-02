"""Every token issued for a `reproduce` task is read-only (ticket 05), each one picked out
by where it was issued (a launch, or a refresh), never by the permissions it asked for."""
from dataclasses import replace as dc_replace
from datetime import timedelta

from dispatcher import task_tokens
from dispatcher.state import save
from dispatcher.status import Cause, FailReason, HumanReason, Kind, Status
from tests.dispatchfakes import record_session
from tests.test_reproduce_stage_entry_acceptance import SENTRY, box, stage


def track_issuance(b, monkeypatch):
    """[(via, key, tokens minted)] for each task token issued: `via` is "refresh" inside
    task_tokens.sync, else "launch"."""
    issued, via = [], ["launch"]
    issue, sync = task_tokens.issue, task_tokens.sync

    def tracked_issue(access, state_dir, key, repo, **kw):
        before = set(b.app.minted)
        result = issue(access, state_dir, key, repo, **kw)
        issued.append((via[0], key, set(b.app.minted) - before))
        return result

    def tracked_sync(*a, **kw):
        via[0] = "refresh"
        try:
            return sync(*a, **kw)
        finally:
            via[0] = "launch"

    monkeypatch.setattr(task_tokens, "issue", tracked_issue)
    monkeypatch.setattr(task_tokens, "sync", tracked_sync)
    return issued


def parked_and_woken(b, kind_status):
    b.sessions.alive_set.clear()
    save(b.cfg.state_dir, dc_replace(b.task(655), status=Status(
        Kind.WAKING, origin=kind_status, cause=Cause.RESUME)))
    b.now += timedelta(minutes=1)
    b.run()


def test_launch_refresh_resume_and_retry_tokens_of_a_reproduce_task_are_all_read_only(
        tmp_path, monkeypatch):
    b = box(tmp_path, monkeypatch, (655, SENTRY))
    issued = track_issuance(b, monkeypatch)
    b.app.life = 30
    b.run()                                        # launch
    b.now += timedelta(minutes=15)                 # under the 20 minutes of a refresh
    b.run()                                        # refresh
    record_session(b.cfg, "reproduce", 655)
    parked_and_woken(b, Status(Kind.PARKED_HUMAN, reason=HumanReason.OPERATOR))   # resume
    parked_and_woken(b, Status(Kind.FAILED, reason=FailReason.SESSION_CRASH))     # retry
    assert stage(b, 655) == "reproduce"
    assert [x["kind"] for x in b.sessions.of(655)] == ["spawn", "resume", "spawn"]
    tokens = {t for _, _, minted in issued for t in minted}
    assert [via for via, _, _ in issued] == ["launch", "refresh", "launch", "launch"]
    assert {key for _, key, _ in issued} == {"portfolio_eval-655"}
    assert all(b.app.reads_only(t) for t in tokens)
    assert {x["token"] for x in b.sessions.of(655)} <= tokens
