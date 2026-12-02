"""The task lifecycle (ADR 0014, specs/2026-11-10-task-lifecycle-state-machine).

A task is at a `stage` (pipeline position) with a `status` (what it does
there, dispatcher.status); `decide` is the one table over the two.
"""
from __future__ import annotations

from dataclasses import dataclass, field, replace
from enum import Enum
from typing import Callable, Mapping, NamedTuple

from dispatcher.artifacts import REVIEW_PAGE, CheckResult, PlanRevision
from dispatcher.loops import Decision, ResetCause, Retry
from dispatcher.reproduction import NOT_REPRODUCED, REPRODUCED, Reproduction
from dispatcher.loops import Outcome as Rounds
from dispatcher.state import Stage, StageSignal, TaskState, operator_request
from dispatcher.status import Cause, FailReason, HumanReason, Kind, Status, occupies

__all__ = ["Cause", "FailReason", "HumanReason", "Kind", "Status", "occupies",
           "operator_request"]


class At(NamedTuple):
    """Where a task is in its lifecycle."""
    stage: Stage
    status: Status


def _at(task: TaskState | At) -> At:
    """`task` as (stage, status)."""
    return task if isinstance(task, At) else At(task.stage, task.status)


# ---- Events ---------------------------------------------------------------

class EventType(str, Enum):
    """What can happen to a task (requirement 6)."""
    SESSION_SIGNAL = "session-signal"
    SESSION_DIED = "session-died"
    SESSION_IDLE = "session-idle"
    SESSION_WAITING = "session-waiting"
    LAUNCH_FAILED = "launch-failed"
    TASK_CRASHED = "task-crashed"
    GRACE_EXPIRED = "grace-expired"
    TRACK_UNCONFIGURED = "track-unconfigured"
    OP_RESUME = "op-resume"
    OP_REPLY = "op-reply"
    OP_ANSWERS = "op-answers"
    OP_KILL = "op-kill"
    OP_CANCEL = "op-cancel"
    OP_PARK = "op-park"
    OP_LOGIN_CODE = "op-login-code"
    RESUME_ADMITTED = "resume-admitted"
    CANDIDATE_RANKED = "candidate-ranked"
    FLUSH_DUE = "flush-due"
    CI_FINISHED = "ci-finished"
    ACCESS_REACHED = "access-reached"
    PR_FEEDBACK = "pr-feedback"
    PR_CHECK_FAILED = "pr-check-failed"
    PR_CONFLICT = "pr-conflict"
    PR_MERGED = "pr-merged"
    PR_CLOSED = "pr-closed"


class Pane(str, Enum):
    """What herdr and the pane say right before a poke is typed."""
    CLEAR = "clear"      # a stopped session at its composer
    UNKNOWN = "unknown"  # herdr or the pane cannot be read: hold
    WORKING = "working"  # the session started a turn after the idle read
    PROMPT = "prompt"    # a permission, trust or login prompt


# Each event family carries its own facts, every one of them required: a fact
# the executor did not gather is a TypeError where the facts are built, never a
# default a rule then reads (decide reads no file, clock or session).

@dataclass(frozen=True)
class Gate:
    """The plan review gate, as a report reads it."""
    at: bool                 # the plan session runs at the gate
    rounds_used: bool        # the gate's unattended rounds are used up
    respawn_pending: bool    # a gate respawn prepaid the next round
    armed: bool              # the request is armed for the plan on disk
    approved: bool           # the operator approved the plan on disk


@dataclass(frozen=True)
class Admission:
    """Can `stage` launch now? Asked before decide, for each launch the rules
    of an event may start: admitted, denied for now (it waits), or stranded
    by the config (`stranded`: the question its park asks)."""
    stage: Stage
    admitted: bool
    stranded: str


@dataclass(frozen=True)
class Report:
    """session-signal: the stage signal and what the worktree says about it."""
    signal: StageSignal
    round: Decision | None           # a working report's round the policy counts
    gate: Gate
    retries: frozenset[Retry]        # the budgets with a retry left
    asks: bool                       # a park for answers marks the task as asking
    bad_track: str                   # why a done report's track is refused
    skips_gate: bool
    tickets: CheckResult | None      # None: not read for this report
    revision: PlanRevision | None
    spec: CheckResult | None
    answers: tuple[str, str] | None  # the answers page: (path, fingerprint)
    launches: tuple[Admission, ...]  # the launches the report's rule may start
    login: str                       # the pane is at a login prompt: its URL
    moved_on: bool                   # herdr sees the poked session working again
    reproduction: Reproduction | None = None   # a reproduce `done`, checked


@dataclass(frozen=True)
class Silence:
    """session-idle: a silent or stopped session."""
    round: Decision | None
    note: str                 # why it parks stalled; "" while it is poked
    pane: Pane | None         # the look before a poke; None: not looked at (the note parks)
    login: str


@dataclass(frozen=True)
class Wait:
    """session-waiting: a background wait in force."""
    round: Decision | None
    note: str                         # the cap is reached: why it parks
    record: tuple[float, int] | None  # a background report to record: (reported, seq)
    login: str
    moved_on: bool                    # herdr sees the poked session working again


@dataclass(frozen=True)
class Death:
    """session-died."""
    at_gate: bool
    rounds_used: bool
    launches: tuple[Admission, ...]  # the gate's respawn, while rounds remain


@dataclass(frozen=True)
class Stranded:
    """track-unconfigured: the config strands the task."""
    note: str                 # the question the park asks
    login: str


@dataclass(frozen=True)
class LaunchFailure:
    """launch-failed."""
    stage: Stage              # the stage whose launch raised


@dataclass(frozen=True)
class Woken:
    """resume-admitted."""
    blocked: str              # why the launch cannot start now; "" when it can
    reproduce: bool = False   # a claim held back before its first launch enters reproduce
    # A reproduce task wakes with its outcome reported or saved: finish it. And one
    # whose issue already carries an outcome label with nothing saved: park it.
    finish: Reproduction | None = None
    published: bool = False


@dataclass(frozen=True)
class Ranked:
    """candidate-ranked."""
    this_pass: bool           # the task ended in this pass
    labels: tuple[str, ...] = ()   # the labels the card is ranked with
    checkout_gone: bool = True     # the task's worktree and local branch are both gone


@dataclass(frozen=True)
class ResumeChoice:
    """op-resume."""
    model: str                # the model override
    bypass_usage: bool        # launch past the usage gate
    text: str = ""            # what the woken session reads; "" for the default


@dataclass(frozen=True)
class LoginCode:
    """op-login-code."""
    code: str = field(repr=False)  # never logged
    left_login_prompt: bool   # the pane shows no login prompt any more


@dataclass(frozen=True)
class Attempt:
    """ci-finished, pr-check-failed, pr-conflict."""
    round: Decision | None    # the round a failure spends; None: a success spends none


@dataclass(frozen=True)
class Feedback:
    """pr-feedback."""
    note: str                 # what the pr_feedback notice says of it


Detail = (Report | Silence | Wait | Death | Stranded | LaunchFailure | Woken | Ranked
          | ResumeChoice | LoginCode | Attempt | Feedback)
_DETAIL: dict[EventType, type] = {
    EventType.SESSION_SIGNAL: Report, EventType.SESSION_IDLE: Silence,
    EventType.SESSION_WAITING: Wait, EventType.SESSION_DIED: Death,
    EventType.TRACK_UNCONFIGURED: Stranded, EventType.LAUNCH_FAILED: LaunchFailure,
    EventType.RESUME_ADMITTED: Woken, EventType.CANDIDATE_RANKED: Ranked,
    EventType.OP_RESUME: ResumeChoice, EventType.OP_LOGIN_CODE: LoginCode,
    EventType.CI_FINISHED: Attempt, EventType.PR_CHECK_FAILED: Attempt,
    EventType.PR_CONFLICT: Attempt, EventType.PR_FEEDBACK: Feedback}
# The facts a live session's park reads: the login prompt its pane shows.
_LOGIN_FACTS = (Report, Silence, Wait, Stranded)


@dataclass(frozen=True)
class Event:
    """An event and the facts the executor gathered for it: exactly the
    detail type of its family (_DETAIL), or None for a type that has none."""
    type: EventType
    detail: Detail | None = None

    def __post_init__(self) -> None:
        want = _DETAIL.get(self.type)
        if not (isinstance(self.detail, want) if want else self.detail is None):
            got = type(self.detail).__name__
            raise ValueError(f"{self.type.value} carries {want.__name__ if want else 'no facts'}"
                             f", not {got}")


OPERATOR_INTENTS = {"park": EventType.OP_PARK, "kill": EventType.OP_KILL,
                    "cancel": EventType.OP_CANCEL, "reply": EventType.OP_REPLY,
                    "answers": EventType.OP_ANSWERS, "resume": EventType.OP_RESUME}


def operator_event(action: str, payload: Mapping) -> Event:
    """The table's event for an operator intent; a resume carries its choice."""
    kind = OPERATOR_INTENTS[action]
    if kind is not EventType.OP_RESUME:
        return Event(kind)
    return Event(kind, ResumeChoice(str(payload.get("model") or ""),
                                    payload.get("bypass_usage") is True,
                                    str(payload.get("text") or "")))


def login_at(event: Event) -> str:
    """The login prompt a live session's park found in its pane, else ""."""
    return event.detail.login if isinstance(event.detail, _LOGIN_FACTS) else ""


# ---- Outcomes and actions ---------------------------------------------------

@dataclass(frozen=True)
class Transition:
    status: Status
    stage: Stage
    actions: tuple[Action, ...] = ()


@dataclass(frozen=True)
class Ignore:
    reason: str


@dataclass(frozen=True)
class Reject:
    reason: str


@dataclass(frozen=True)
class AcquireSlot:
    """The task starts occupying: it takes a slot and a capacity unit."""


@dataclass(frozen=True)
class ReleaseSlot:
    """The task stops occupying: slot = NO_SLOT."""


@dataclass(frozen=True)
class EndSession:
    pass


@dataclass(frozen=True)
class ContinueSession:
    """Resume the stage's recorded session with the queued messages."""


@dataclass(frozen=True)
class RespawnStage:
    """Start `stage` afresh in the same worktree, never --continue.
    `tickets`: the checked ticket set an implement start records."""
    stage: Stage
    tickets: int = 0


@dataclass(frozen=True)
class SaveOutcome:
    """Save the reproduce outcome the event carries, before anything is published."""


@dataclass(frozen=True)
class PublishOutcome:
    """The saved outcome's comment and label on the issue, each step once."""


@dataclass(frozen=True)
class ResetWorktree:
    """The worktree back on the fetched base, the session's changes gone."""


@dataclass(frozen=True)
class WriteToken:
    """The write token of `stage`'s launch, asked after the steps before it."""
    stage: Stage


@dataclass(frozen=True)
class SpawnAddressReview:
    pass


@dataclass(frozen=True)
class WakeBlocked:
    """The admitted wake has no capacity or slot (edge-triggered)."""
    reason: str


@dataclass(frozen=True)
class SetResumeOverride:
    model: str
    bypass_usage: bool
    text: str = ""


@dataclass(frozen=True)
class ResetRounds:
    """loops.reset(task, cause): an operator wake, or a PR cycle that starts
    (feedback gives the ci rounds back; a red check or a conflict, which
    spends one, does not)."""
    cause: ResetCause = ResetCause.OPERATOR_WAKE


@dataclass(frozen=True)
class ReleaseCard:
    """Kill: the board card goes back to Ready."""


@dataclass(frozen=True)
class CancelIssue:
    """Cancel: the card moves to Wont do, the issue closes as not planned."""


@dataclass(frozen=True)
class FinishMerged:
    """Close the issue, board Done, collect artifacts, remove the worktree
    and the branch, stamp done_at."""


@dataclass(frozen=True)
class FinishNotReproduced:
    """Close the issue as not planned, board Wont do, collect artifacts, remove the
    worktree and the branch."""


@dataclass(frozen=True)
class SweepTombstone:
    """Delete the ended task's file for a fresh claim of its issue."""


@dataclass(frozen=True)
class Flush:
    """Retire a finished task past its retention window."""


@dataclass(frozen=True)
class TypeLoginCode:
    code: str = field(repr=False)  # never logged


@dataclass(frozen=True)
class Notify:
    """Sent after the commit, never for a transition that did not commit."""
    template: str
    note: str = ""


@dataclass(frozen=True)
class RetryStage:
    """Resume the session in place with why its signal was rejected,
    spending one retry of `retry` (loops.Retry)."""
    stage: Stage
    reason: str
    retry: Retry


@dataclass(frozen=True)
class PublishSpec:
    """Commit and push the task's spec folder; `review` also links it on the
    issue as a plan that waits for review."""
    review: bool = True


@dataclass(frozen=True)
class ApplyRound:
    """Write a loop round's counter (loops.Decision.apply_to)."""
    decision: Decision


POKE_TEXT = ("Check your background terminals. If the work finished, continue the stage. "
             "If it is still running, wait for it. If you need the operator, set the stage "
             "status to blocked with a note.")


@dataclass(frozen=True)
class Poke:
    """Type `text` into a stopped session's pane."""
    text: str = POKE_TEXT


@dataclass(frozen=True)
class EndPokeStretch:
    """The live session moved on: the next poke starts a new clock."""


@dataclass(frozen=True)
class RecordBackgroundWait:
    """Record the background report seen with herdr's counter at `seq`."""
    reported: float
    seq: int


@dataclass(frozen=True)
class ReportCrash:
    """A session died mid-stage: release the card, file the failure report."""


@dataclass(frozen=True)
class ReportTaskCrash:
    """A task's turn raised: release the card, file the failure report."""


@dataclass(frozen=True)
class MarkAsked:
    """A spec or plan session parked for answers (TaskState.asked)."""


@dataclass(frozen=True)
class EnterGate:
    """Record a review round at the plan gate (loops.gate_fields)."""


@dataclass(frozen=True)
class LinkPR:
    """Record the PR the review signal links."""


@dataclass(frozen=True)
class ClearTurnMarkers:
    """Drop the session's waiting and background markers and its poke
    stretch: the pane stays, its turn is over."""


Action = (AcquireSlot | ReleaseSlot | EndSession | ContinueSession | RespawnStage
          | SaveOutcome | PublishOutcome | ResetWorktree | WriteToken | SpawnAddressReview | WakeBlocked | SetResumeOverride | ResetRounds | ReleaseCard
          | CancelIssue | FinishMerged | FinishNotReproduced | SweepTombstone | Flush | TypeLoginCode | Notify
          | RetryStage | PublishSpec | ApplyRound | Poke | EndPokeStretch
          | RecordBackgroundWait | ReportCrash | ReportTaskCrash | MarkAsked | EnterGate
          | LinkPR | ClearTurnMarkers)


# ---- The table --------------------------------------------------------------

class Facts(NamedTuple):
    """What guards and builders read: the task's place and the event."""
    stage: Stage
    status: Status
    event: Event


Guard = Callable[[Facts], bool]


def always(f: Facts) -> bool:
    return True


def pr_closed(f: Facts) -> bool:
    return f.status.reason is FailReason.PR_CLOSED


def unknown_at_queued(f: Facts) -> bool:
    """A migrated failure with no known stage."""
    return f.status.reason is FailReason.UNKNOWN and f.stage is Stage.QUEUED


def ended_this_pass(f: Facts) -> bool:
    return f.event.detail.this_pass


def launch_blocked(f: Facts) -> bool:
    return bool(f.event.detail.blocked)


def enters_reproduce(f: Facts) -> bool:
    return f.event.detail.reproduce


def next_stage(f: Facts) -> bool:
    """Review waits to launch after implement; spec after reproduce launches
    afresh like any respawn (`respawns`)."""
    return f.status.cause is Cause.NEXT_STAGE and f.stage is Stage.REVIEW


def respawns(f: Facts) -> bool:
    """The launch starts its stage afresh: after a failure, a claim, or the
    stage that follows implement."""
    origin = f.status.origin
    return origin is None or origin.kind is Kind.FAILED


def finishes_reproduced(f: Facts) -> bool:
    finish = f.event.detail.finish
    return finish is not None and finish.outcome == REPRODUCED


def finishes_not_reproduced(f: Facts) -> bool:
    return f.event.detail.finish is not None and not finishes_reproduced(f)


OUTCOME_LABELS = (REPRODUCED, NOT_REPRODUCED)
OLD_CHECKOUT = "the old worktree or branch is still there"


def _rearmed(f: Facts) -> bool:
    """A done reproduce task whose issue is a Sentry issue, ranked with `auto` and
    neither outcome label: the operator re-armed it."""
    labels = f.event.detail.labels
    return (f.stage is Stage.REPRODUCE and "sentry-source" in labels and "auto" in labels
            and not set(labels) & set(OUTCOME_LABELS))


def rearm_ready(f: Facts) -> bool:
    return _rearmed(f) and f.event.detail.checkout_gone


def rearm_blocked(f: Facts) -> bool:
    return _rearmed(f) and not f.event.detail.checkout_gone


def published_unsaved(f: Facts) -> bool:
    return f.event.detail.published


def loop_exhausted(f: Facts) -> bool:
    d = f.event.detail.round
    return d is not None and d.outcome is Rounds.EXHAUSTED


def counted(f: Facts) -> bool:
    return f.event.detail.round is not None


def left_login_prompt(f: Facts) -> bool:
    return f.event.detail.left_login_prompt


def _capped(f: Facts) -> Status:
    return Status(Kind.PARKED_HUMAN, reason=HumanReason.LOOP_CAP,
                  note=f.event.detail.round.cap_note)


def _ask_capped(f: Facts) -> Notify:
    return Notify("parked_question", f.event.detail.round.cap_note)


def _round(f: Facts) -> ApplyRound:
    return ApplyRound(f.event.detail.round)


def _wake(cause: Cause) -> Callable[[Facts], Status]:
    return lambda f: Status(Kind.WAKING, origin=f.status, cause=cause)


def _review_park(f: Facts) -> Status:
    """The gate's page parked for review: the same request, no live session."""
    return Status(Kind.PARKED_REVIEW, path=f.status.path,
                  fingerprint=f.status.fingerprint, note=f.status.note)


def _wake_through_review(f: Facts) -> Status:
    """The gate session ends: the task passes through parked(review)."""
    return Status(Kind.WAKING, origin=_review_park(f), cause=Cause.REPLY)


class Attention(NamedTuple):
    """A kind of PR attention: the PR poll's name for it, which the
    address-review prompt gives as its reason, and the cause its wake carries."""
    kind: str
    cause: Cause


PR_ATTENTION = {EventType.PR_FEEDBACK: Attention("feedback", Cause.ATTENTION_FEEDBACK),
                EventType.PR_CHECK_FAILED: Attention("check-failed", Cause.ATTENTION_CHECK_FAILED),
                EventType.PR_CONFLICT: Attention("conflict", Cause.ATTENTION_CONFLICT)}


def _wake_for_pr(f: Facts) -> Status:
    return Status(Kind.WAKING, origin=f.status, cause=PR_ATTENTION[f.event.type].cause)


def _feedback_told(f: Facts) -> Notify:
    return Notify("pr_feedback", f.event.detail.note)


def _attention_told(f: Facts) -> Notify:
    return Notify("pr_attention", f.event.detail.round.detail)


def _stay(f: Facts) -> Status:
    return f.status


def _human(reason: HumanReason, note: str = "") -> Callable[[Facts], Status]:
    return lambda f: Status(Kind.PARKED_HUMAN, reason=reason, note=note)


def _failed(reason: FailReason) -> Callable[[Facts], Status]:
    return lambda f: Status(Kind.FAILED, reason=reason)


def _respawn_here(f: Facts) -> RespawnStage:
    return RespawnStage(f.stage)


def _wake_blocked(f: Facts) -> WakeBlocked:
    return WakeBlocked(f.event.detail.blocked)


def _resume_override(f: Facts) -> SetResumeOverride:
    choice = f.event.detail
    return SetResumeOverride(choice.model, choice.bypass_usage, choice.text)


def _published_question(f: Facts) -> Notify:
    return Notify("parked_question", PUBLISHED_UNSAVED_NOTE)


def _login_code(f: Facts) -> TypeLoginCode:
    return TypeLoginCode(f.event.detail.code)


# ---- The stage sub-function: a running session's report, death and silence ---

PLAN_NO_APPROVAL = ('status "done" is accepted only after the operator has '
                    'approved the plan at the review gate; write the review '
                    'page and report status "awaiting-review" with the '
                    'page path as "artifact", then wait for the reply')
SPEC_NO_REVIEW = ('the spec stage has no review gate and status '
                  '"awaiting-review" is not valid in it; once stage 1 is '
                  'committed and pushed, report status "done" with the '
                  'spec.md path as "artifact" and a "track"')
STOPPED_NOTE = "(session stopped mid-stage waiting for input)"
GATE_STOPPED = "plan session stopped at the review gate"
PLAN_READY = "plan ready for review"
_WAITS_FOR_LAUNCH = Ignore("the launch waits for admission")


def _admission(f: Facts, stage: Stage) -> Admission:
    """The admission of `stage`'s launch, which the executor asked before
    decide; one it did not ask is an error, never a launch."""
    got = next((a for a in f.event.detail.launches if a.stage is stage), None)
    if got is None:
        raise ValueError(f"{f.event.type.value}: no admission asked for {stage.value}")
    return got


def _launching(f: Facts, stage: Stage, go: Transition,
               denied: Transition | Ignore = _WAITS_FOR_LAUNCH) -> Transition | Ignore:
    """`go` when `stage` launches now; `denied` while it waits; a park for
    the operator when the config strands it."""
    a = _admission(f, stage)
    if a.stranded:
        return Transition(Status(Kind.PARKED_HUMAN, reason=HumanReason.CONFIG, note=a.stranded),
                          f.stage, (EndSession(), Notify("parked_question", a.stranded)))
    return go if a.admitted else denied


def _report(f: Facts) -> Report:
    """The facts of a session-signal (the rows of on_signal)."""
    return f.event.detail


def _asking(f: Facts, reason: HumanReason, note: str, *before: Action) -> Transition:
    """The session ends and the operator is asked."""
    return Transition(Status(Kind.PARKED_HUMAN, reason=reason, note=note), f.stage,
                      (*before, EndSession(), Notify("parked_question", note)))


def _review_parked(f: Facts, path: str, fingerprint: str, note: str,
                   template: str) -> Transition:
    """The plan waits for review with no session: its slot goes back."""
    return Transition(Status(Kind.PARKED_REVIEW, path=path, fingerprint=fingerprint,
                             note=note), f.stage,
                      (PublishSpec(review=False), EndSession(), Notify(template)))


def _failed_artifact(f: Facts, reason: str) -> Transition:
    return Transition(Status(Kind.FAILED, reason=FailReason.ARTIFACT), f.stage,
                      (ClearTurnMarkers(), Notify("artifact_failed", reason)))


def _rounds(f: Facts) -> tuple[Action, ...]:
    d = f.event.detail.round
    return (ApplyRound(d),) if d else ()


def _exhausted(f: Facts) -> Transition | None:
    """A loop round past its cap parks before anything else the event does."""
    d = f.event.detail.round
    if d is None or d.outcome is not Rounds.EXHAUSTED:
        return None
    return _asking(f, HumanReason.LOOP_CAP, d.cap_note, ApplyRound(d))


def _stalled(f: Facts, reason: HumanReason, note: str) -> Transition:
    return _exhausted(f) or _asking(f, reason, note, *_rounds(f))


def _working(f: Facts, *then: Action) -> Transition | Ignore:
    """A working session: its round counted, a request at the gate disarmed
    (the plan is being reworked), then `then`."""
    exhausted = _exhausted(f)
    if exhausted:
        return exhausted
    status = Status(Kind.RUNNING) if f.status.kind is Kind.HELD_PLAN_APPROVAL else f.status
    actions = (*_rounds(f), *then)
    if not actions and status == f.status:
        return Ignore("the session works")
    return Transition(status, f.stage, actions)


def _bounce(f: Facts, retry: Retry, reason: str) -> Transition | Ignore:
    """A rejected signal: the session is resumed with the reason while its
    retry lasts, then the task parks."""
    if retry not in _report(f).retries:
        return _asking(f, HumanReason.BAD_SIGNAL, reason)
    told = (Notify("plan_retry", reason),) if f.stage is Stage.PLAN else ()
    retried = Transition(Status(Kind.RUNNING), f.stage,
                         (RetryStage(f.stage, reason, retry), *told))
    # A denied retry: the plan on offer is rejected all the same.
    held = f.status.kind is Kind.HELD_PLAN_APPROVAL
    return _launching(f, f.stage, retried, _disarmed(f) if held else _WAITS_FOR_LAUNCH)


def _disarmed(f: Facts) -> Transition:
    return Transition(Status(Kind.RUNNING), f.stage)


def _check_failed(f: Facts, result: CheckResult) -> Transition | Ignore | None:
    """A ticket set (or plan revision) that fails its check: retried in the
    session once, then the task fails. None when it passes."""
    if result.ok:
        return None
    if Retry.PLAN_TICKETS in _report(f).retries:
        return _bounce(f, Retry.PLAN_TICKETS, result.reason)
    return _failed_artifact(f, result.reason)


def _plan_check(s: Report) -> CheckResult:
    """The ticket check, and that the plan reads as one revision."""
    tickets = s.tickets or CheckResult(False, "no ticket check")
    problem = s.revision.problem if s.revision else "no plan revision"
    return CheckResult(False, problem) if tickets.ok and problem else tickets


def _implement(f: Facts, *before: Action) -> Transition | Ignore:
    """One implement session works the checked ticket set."""
    n = _report(f).tickets.count
    return _launching(f, Stage.IMPLEMENT, Transition(
        Status(Kind.RUNNING), Stage.IMPLEMENT,
        (*before, RespawnStage(Stage.IMPLEMENT, tickets=n),
         Notify("implement_started", f"{n} ticket(s)"))))


def _review_round(f: Facts) -> Transition:
    """The plan is held at the gate for the operator, the session kept."""
    s = _report(f)
    held = Status(Kind.HELD_PLAN_APPROVAL, path=s.revision.path,
                  fingerprint=s.revision.fingerprint)
    return Transition(held, Stage.PLAN, (EnterGate(), PublishSpec(),
                                         Notify("awaiting_plan_review", s.signal.note)))


def _plan_ready(f: Facts) -> Transition | Ignore:
    """The plan stage's ready report: nothing reaches the operator, and no
    implement session starts, before the ticket check."""
    s = _report(f)
    failed = _check_failed(f, _plan_check(s))
    if failed:
        return failed
    if s.skips_gate:
        return _implement(f, PublishSpec(review=False))
    return _review_round(f)


def _gate_ready(f: Facts) -> Transition | Ignore:
    """A ready report at the gate: an armed plan waits for the operator (or
    its grace time, GRACE_EXPIRED); anything else is a new review round while
    unattended rounds are left."""
    s = _report(f)
    if s.gate.armed:
        return Ignore("the armed plan waits for the operator")
    failed = _check_failed(f, _plan_check(s))
    if failed:
        return failed
    if s.gate.rounds_used and not s.gate.respawn_pending:
        return _review_parked(f, s.revision.path, s.revision.fingerprint, PLAN_READY,
                              "plan_parked")
    return _review_round(f)


def _ready(f: Facts) -> Transition | Ignore:
    """awaiting-review, by the stage it arrives in."""
    if _report(f).gate.at:
        return _gate_ready(f)
    if f.stage is Stage.PLAN:
        return _plan_ready(f)
    if f.stage is Stage.SPEC:
        return _bounce(f, Retry.SPEC_SIGNAL, SPEC_NO_REVIEW)
    return Ignore("the stage has no review gate")


def _approved(f: Facts) -> Transition | Ignore:
    """The operator's approval, reported by the plan session at the gate."""
    s = _report(f)
    if s.bad_track:
        return _bounce(f, Retry.PLAN_SIGNAL, s.bad_track)
    return _check_failed(f, s.tickets or CheckResult(False, "no ticket check")) \
        or _implement(f)


def _plan_done(f: Facts) -> Transition | Ignore:
    """Only a `done` on the plan revision the operator approved (the
    dispatcher's record of the drained approve, never a worktree file) is
    the approval; any other is bounced, wherever the session runs."""
    if _report(f).gate.approved:
        return _approved(f)
    return _bounce(f, Retry.PLAN_SIGNAL, PLAN_NO_APPROVAL)


def _spec_done(f: Facts) -> Transition | Ignore:
    s = _report(f)
    if s.bad_track:
        return _bounce(f, Retry.SPEC_SIGNAL, s.bad_track)
    if not s.spec.ok:
        return _failed_artifact(f, s.spec.reason)
    return _launching(f, Stage.PLAN,
                      Transition(Status(Kind.RUNNING), Stage.PLAN, (RespawnStage(Stage.PLAN),)))


PUBLISHED_UNSAVED_NOTE = ("the issue already carries a reproduce outcome label and no "
                          "outcome of this attempt is saved; reproduce does not run again")
# What finishing a reproduced outcome does, in this order: the session ends, the outcome
# is saved, published, the worktree reset, and only then the write token and spec.
FINISH_NOT_REPRODUCED = (SaveOutcome(), EndSession(), PublishOutcome(), FinishNotReproduced())
FINISH_REPRODUCED = (EndSession(), SaveOutcome(), PublishOutcome(), ResetWorktree(),
                     WriteToken(Stage.SPEC), RespawnStage(Stage.SPEC))


def _reproduce_done(f: Facts) -> Transition | Ignore:
    """A reproduce session's `done`: an invalid report is retried once; a
    `reproduced` outcome goes on to spec once spec is admitted; `not-reproduced`
    finishes the task as done."""
    found = _report(f).reproduction
    if found is None or not found.ok:
        return _bounce(f, Retry.REPRODUCE_SIGNAL,
                       found.reason if found else "no reproduce report was read")
    if found.outcome != REPRODUCED:
        return Transition(Status(Kind.DONE), f.stage, FINISH_NOT_REPRODUCED)
    return _launching(f, Stage.SPEC,
                      Transition(Status(Kind.RUNNING), Stage.SPEC, FINISH_REPRODUCED))


def _implement_done(f: Facts) -> Transition | Ignore:
    """Review follows implement; a denied launch waits as waking(next-stage)."""
    return _launching(f, Stage.REVIEW,
                      Transition(Status(Kind.RUNNING), Stage.REVIEW,
                                 (RespawnStage(Stage.REVIEW),
                                  Notify("review_started", _report(f).signal.note))),
                      Transition(Status(Kind.WAKING, cause=Cause.NEXT_STAGE), Stage.REVIEW))


def _pr_opened(template: str) -> Callable[[Facts], Transition]:
    def opened(f: Facts) -> Transition:
        return Transition(Status(Kind.PARKED_PR), Stage.PR_OPEN,
                          (LinkPR(), EndSession(), Notify(template, _report(f).signal.note)))
    return opened


_DONE: dict[Stage, Callable[[Facts], Transition | Ignore]] = {
    Stage.REPRODUCE: _reproduce_done, Stage.SPEC: _spec_done, Stage.PLAN: _plan_done, Stage.IMPLEMENT: _implement_done,
    Stage.REVIEW: _pr_opened("pr_opened"), Stage.ADDRESS_REVIEW: _pr_opened("pr_updated")}


def _done(f: Facts) -> Transition | Ignore:
    rule = _DONE.get(f.stage)
    return rule(f) if rule else Ignore("no stage follows")


def _awaiting_ci(f: Facts) -> Transition:
    run_id = _report(f).signal.run_id
    if run_id <= 0:
        return _failed_artifact(f, "awaiting-ci without run_id")
    return Transition(Status(Kind.PARKED_CI, run_id=run_id), f.stage, (EndSession(),))


def _blocked(f: Facts) -> Transition:
    return _asking(f, HumanReason.DECISION, _report(f).signal.note)


def _awaiting_answers(f: Facts) -> Transition:
    """A questionnaire, prototype or wizard: the page the operator answers."""
    s = _report(f)
    asked = (MarkAsked(),) if s.asks else ()
    note = s.signal.note
    if s.answers is None:
        note = (note + "\n\n[malformed awaiting-answers: no usable artifact path]").strip()
        return _asking(f, HumanReason.DECISION, note, *asked)
    path, fingerprint = s.answers
    return Transition(Status(Kind.PARKED_ANSWERS, path=path, fingerprint=fingerprint,
                             note=note), f.stage,
                      (*asked, EndSession(), Notify("parked_question", note)))


def _stretch_over(f: Facts) -> tuple[Action, ...]:
    """A poked session herdr sees working again: the next poke starts a new
    clock (RecordBackgroundWait ends the stretch too)."""
    return (EndPokeStretch(),) if f.event.detail.moved_on else ()


def _still_working(f: Facts) -> Transition | Ignore:
    return _working(f, *_stretch_over(f))


_SIGNALS: dict[str, Callable[[Facts], Transition | Ignore]] = {
    "awaiting-ci": _awaiting_ci, "blocked": _blocked, "awaiting-answers": _awaiting_answers,
    "working": _still_working, "awaiting-review": _ready, "done": _done}


def on_signal(f: Facts) -> Transition | Ignore:
    """running + session-signal (requirement 15): today's rules by status."""
    signal = _report(f).signal
    rule = _SIGNALS.get(signal.status)
    return rule(f) if rule else Ignore(f"unknown signal status {signal.status!r}")


_POKE = {Pane.CLEAR: (Poke(),), Pane.UNKNOWN: (),
         Pane.WORKING: (EndPokeStretch(),)}


def on_idle(f: Facts) -> Transition | Ignore:
    """A silent session parks stalled (the note says why); a stopped one is
    poked, unless the look before the poke finds it at a prompt."""
    s: Silence = f.event.detail
    if s.note:
        return _stalled(f, HumanReason.STALLED, s.note)
    if s.pane is Pane.PROMPT:
        return _stalled(f, HumanReason.DECISION, STOPPED_NOTE)
    return _working(f, *_POKE[s.pane])


def on_waiting(f: Facts) -> Transition | Ignore:
    """A background wait holds the task running; past its cap it parks."""
    w: Wait = f.event.detail
    if w.note:
        return _stalled(f, HumanReason.STALLED, w.note)
    recorded = (RecordBackgroundWait(*w.record),) if w.record else ()
    actions = (*_rounds(f), *recorded, *_stretch_over(f))
    if not actions:
        return Ignore("the background wait holds")
    return _exhausted(f) or Transition(f.status, f.stage, actions)


def on_died(f: Facts) -> Transition | Ignore:
    """A dead session crashes its stage; at the gate the plan session is
    respawned while unattended rounds remain."""
    if f.event.detail.at_gate:
        return _gate_died(f)
    return Transition(Status(Kind.FAILED, reason=FailReason.SESSION_CRASH), f.stage,
                      (ReportCrash(), EndSession(), Notify("session_crashed")))


def _gate_died(f: Facts) -> Transition | Ignore:
    d: Death = f.event.detail
    if not d.rounds_used:
        return _launching(f, Stage.PLAN, Transition(Status(Kind.RUNNING), Stage.PLAN,
                                                    (RespawnStage(Stage.PLAN),)))
    if not f.status.path:
        # A rework session offers no checked plan: the prescribed page waits
        # for review armed for no revision, so nothing on it can be approved.
        return Transition(Status(Kind.PARKED_REVIEW, path=REVIEW_PAGE, note=GATE_STOPPED),
                          f.stage, (EndSession(), Notify("plan_session_stopped")))
    return _review_parked(f, f.status.path, f.status.fingerprint, GATE_STOPPED,
                          "plan_session_stopped")


def on_launch_failed(f: Facts) -> Transition:
    """The hand-over is accepted; only the launch failed: the task fails at
    the stage that could not start, which Resume starts."""
    return Transition(Status(Kind.FAILED, reason=FailReason.TASK_CRASH),
                      f.event.detail.stage, (ReportTaskCrash(),))


def _grace_park(f: Facts) -> Status:
    return Status(Kind.PARKED_REVIEW, path=f.status.path,
                  fingerprint=f.status.fingerprint, note=PLAN_READY)


def _config_park(f: Facts) -> Status:
    return Status(Kind.PARKED_HUMAN, reason=HumanReason.CONFIG, note=f.event.detail.note)


def _config_question(f: Facts) -> Notify:
    return Notify("parked_question", f.event.detail.note)


@dataclass(frozen=True)
class Via:
    """A row whose answer a rule function gives from the facts (the stage
    sub-function); `kinds` are the statuses it can enter."""
    rule: Callable[[Facts], Transition | Ignore]
    kinds: tuple[Kind, ...]

    @property
    def value(self) -> str:
        return self.rule.__name__


Outcome = Kind | Ignore | Reject | Via


@dataclass(frozen=True)
class Row:
    """(from status kind, event type, named guard, to, stage move, actions).
    `to` is the status kind a Transition enters, `build` its detail. `move`
    (from stage, to stage) applies only at its from stage. `actions` are
    fixed; `derive` makes more from the facts, emitted after them. An Ignore
    or a Reject row has no build, move or actions. The first row whose guard
    passes decides."""
    source: Kind
    event: EventType
    to: Outcome
    guard: Guard = always
    build: Callable[[Facts], Status] | None = None
    move: tuple[Stage, Stage] | None = None
    actions: tuple[Action, ...] = ()
    derive: tuple[Callable[[Facts], Action], ...] = ()

    def __post_init__(self) -> None:
        if not isinstance(self.to, Kind) and any((self.build, self.move, self.actions,
                                                   self.derive)):
            raise ValueError(f"{self.source.value} + {self.event.value}: a row that "
                             f"decides nothing takes no build, move or actions")

    def decides(self, stage: Stage, kind: Kind, event_type: EventType,
                facts: Callable[[], Facts]) -> bool:
        """Is this the row for the pair at `stage`? A guarded row reads the
        facts, built only then."""
        return (self.source is kind and self.event is event_type
                and (self.move is None or self.move[0] is stage)
                and (self.guard is always or self.guard(facts())))

    @property
    def unconditional(self) -> bool:
        """Does the row decide its pair whatever the facts and the stage?"""
        return self.guard is always and self.move is None


def _rows(kinds, events, to: Outcome, **kw) -> list[Row]:
    return [Row(k, e, to, **kw) for k in kinds for e in events]


@dataclass(frozen=True)
class _Rest:
    """`to` for every kind no row above decides unconditionally for `event`."""
    event: EventType
    to: Ignore | Reject


def _rest(events, to: Ignore | Reject) -> list[_Rest]:
    return [_Rest(e, to) for e in events]


def _complete(entries: list[Row | _Rest]) -> tuple[Row, ...]:
    """The rows, each _Rest expanded against the rows before it."""
    rows: list[Row] = []
    for entry in entries:
        rows += _remaining(rows, entry) if isinstance(entry, _Rest) else [entry]
    return tuple(rows)


def _remaining(rows: list[Row], rest: _Rest) -> list[Row]:
    decided = {r.source for r in rows if r.event is rest.event and r.unconditional}
    return [Row(k, rest.event, rest.to) for k in Kind if k not in decided]


K, E = Kind, EventType
_ENDS = (K.FAILED, K.CANCELED, K.DONE)
_LIVE = tuple(k for k in K if k not in _ENDS)
_WAITS = (K.PARKED_HUMAN, K.PARKED_ANSWERS, K.PARKED_REVIEW, K.PARKED_ACCESS)
_REQUEST_WAITS = (K.PARKED_ANSWERS, K.PARKED_REVIEW)
_RESUMABLE_PARKS = _WAITS + (K.PARKED_CI,)
_PR_POKES = tuple(PR_ATTENTION)
_ENDED_REJECT = Reject("the task has ended")

_SESSIONS = (K.RUNNING, K.HELD_PLAN_APPROVAL)   # a session runs that a pass drives
_DRIVEN = (*_SESSIONS, K.WAKING)
_NO_SESSION = Ignore("no session runs")
_SIGNALLED = (K.RUNNING, K.HELD_PLAN_APPROVAL, K.HELD_LOGIN, K.PARKED_HUMAN,
              K.PARKED_ANSWERS, K.PARKED_CI, K.PARKED_REVIEW, K.PARKED_PR, K.WAKING,
              K.FAILED)
_PARKS = (K.RUNNING, K.HELD_PLAN_APPROVAL, K.HELD_LOGIN, K.PARKED_HUMAN, K.PARKED_REVIEW)

TABLE: tuple[Row, ...] = _complete([
    # Session events (requirements 15, 20). classify picks one per pass.
    *_rows(_SESSIONS, [E.SESSION_SIGNAL], Via(on_signal, _SIGNALLED)),
    *_rest([E.SESSION_SIGNAL], _NO_SESSION),
    *_rows(_SESSIONS, [E.SESSION_IDLE], Via(on_idle, _PARKS)),
    *_rest([E.SESSION_IDLE], _NO_SESSION),
    *_rows(_SESSIONS, [E.SESSION_WAITING], Via(on_waiting, _PARKS)),
    *_rest([E.SESSION_WAITING], _NO_SESSION),
    *_rows(_SESSIONS, [E.SESSION_DIED],
           Via(on_died, (K.FAILED, K.RUNNING, K.PARKED_REVIEW, K.PARKED_HUMAN))),
    *_rest([E.SESSION_DIED], _NO_SESSION),
    Row(K.HELD_PLAN_APPROVAL, E.GRACE_EXPIRED, K.PARKED_REVIEW, build=_grace_park,
        actions=(PublishSpec(review=False), EndSession(), Notify("plan_parked"))),
    *_rest([E.GRACE_EXPIRED], Ignore("not held at the plan gate")),
    *_rows(_DRIVEN, [E.TRACK_UNCONFIGURED], K.PARKED_HUMAN, build=_config_park,
           actions=(EndSession(),), derive=(_config_question,)),
    *_rest([E.TRACK_UNCONFIGURED], Ignore("not driven")),
    *_rows(_DRIVEN, [E.LAUNCH_FAILED], Via(on_launch_failed, (K.FAILED,))),
    *_rest([E.LAUNCH_FAILED], Ignore("no launch was due")),
    *_rows(_LIVE, [E.TASK_CRASHED], K.FAILED, build=_failed(FailReason.TASK_CRASH),
           actions=(ReportTaskCrash(),)),
    *_rest([E.TASK_CRASHED], Ignore("the task has ended")),

    # op-reply: the message is queued before decide; a wake delivers it.
    *_rows(_WAITS, [E.OP_REPLY], K.WAKING, build=_wake(Cause.REPLY), actions=(ResetRounds(),)),
    Row(K.HELD_PLAN_APPROVAL, E.OP_REPLY, K.WAKING, build=_wake_through_review,
        actions=(EndSession(), ResetRounds())),
    Row(K.FAILED, E.OP_REPLY, Reject("reopen the PR on GitHub or re-queue the issue"),
        guard=pr_closed),
    Row(K.FAILED, E.OP_REPLY, Ignore("the message waits for a resume")),
    *_rows((K.CANCELED, K.DONE), [E.OP_REPLY], Ignore("the task has ended")),
    *_rest([E.OP_REPLY], Ignore("the session reads the message on its next resume")),

    # op-answers
    *_rows(_REQUEST_WAITS, [E.OP_ANSWERS], K.WAKING, build=_wake(Cause.REPLY),
           actions=(ResetRounds(),)),
    Row(K.HELD_PLAN_APPROVAL, E.OP_ANSWERS, K.WAKING, build=_wake_through_review,
        actions=(EndSession(), ResetRounds())),
    Row(K.WAKING, E.OP_ANSWERS, Reject("session busy")),
    *_rest([E.OP_ANSWERS], Reject("no open request")),

    # op-resume
    *_rows(_RESUMABLE_PARKS, [E.OP_RESUME], K.WAKING, build=_wake(Cause.RESUME),
           actions=(ResetRounds(),), derive=(_resume_override,)),
    Row(K.FAILED, E.OP_RESUME, Reject("reopen the PR on GitHub or re-queue the issue"),
        guard=pr_closed),
    Row(K.FAILED, E.OP_RESUME, Reject("re-queue the issue instead"), guard=unknown_at_queued),
    Row(K.FAILED, E.OP_RESUME, K.WAKING, build=_wake(Cause.RESUME), actions=(ResetRounds(),),
        derive=(_resume_override,)),
    Row(K.WAKING, E.OP_RESUME, K.WAKING, build=_stay, derive=(_resume_override,)),
    *_rows((K.CANCELED, K.DONE), [E.OP_RESUME], _ENDED_REJECT),
    *_rest([E.OP_RESUME], Reject("the task is not parked")),

    # op-kill, op-cancel, op-park
    *_rows(_LIVE, [E.OP_KILL], K.FAILED, build=_failed(FailReason.KILLED),
           actions=(EndSession(), ReleaseCard())),
    *_rest([E.OP_KILL], _ENDED_REJECT),
    *_rows(_LIVE + (K.FAILED,), [E.OP_CANCEL], K.CANCELED,
           actions=(EndSession(), CancelIssue())),
    Row(K.CANCELED, E.OP_CANCEL, Ignore("already canceled")),
    *_rest([E.OP_CANCEL], _ENDED_REJECT),
    Row(K.RUNNING, E.OP_PARK, K.PARKED_HUMAN,
        build=_human(HumanReason.OPERATOR, "parked by operator"),
        actions=(EndSession(),)),
    Row(K.HELD_PLAN_APPROVAL, E.OP_PARK, K.PARKED_REVIEW, build=_review_park,
        actions=(EndSession(),)),
    *_rest([E.OP_PARK], Reject("only a running task or one at the plan gate can be parked")),

    # op-login-code: the pane is re-verified by the executor (left_login_prompt).
    Row(K.HELD_LOGIN, E.OP_LOGIN_CODE, Reject("no longer at a login prompt — code not typed"),
        guard=left_login_prompt),
    Row(K.HELD_LOGIN, E.OP_LOGIN_CODE, K.RUNNING, derive=(_login_code,)),
    *_rest([E.OP_LOGIN_CODE], Reject("the task is not held at a login prompt")),

    # resume-admitted: the launch mode (requirement 11).
    Row(K.WAKING, E.RESUME_ADMITTED, K.WAKING, guard=launch_blocked, build=_stay,
        derive=(_wake_blocked,)),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, guard=finishes_reproduced,
        move=(Stage.REPRODUCE, Stage.SPEC), actions=FINISH_REPRODUCED),
    Row(K.WAKING, E.RESUME_ADMITTED, K.DONE, guard=finishes_not_reproduced,
        actions=FINISH_NOT_REPRODUCED),
    Row(K.WAKING, E.RESUME_ADMITTED, K.PARKED_HUMAN, guard=published_unsaved,
        build=_human(HumanReason.OPERATOR, PUBLISHED_UNSAVED_NOTE),
        derive=(_published_question,)),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, move=(Stage.PR_OPEN, Stage.ADDRESS_REVIEW),
        actions=(SpawnAddressReview(),)),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, guard=enters_reproduce,
        move=(Stage.QUEUED, Stage.REPRODUCE), actions=(RespawnStage(Stage.REPRODUCE),)),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, move=(Stage.QUEUED, Stage.SPEC),
        actions=(RespawnStage(Stage.SPEC),)),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, guard=next_stage,
        actions=(RespawnStage(Stage.REVIEW), Notify("review_started"))),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, guard=respawns, derive=(_respawn_here,)),
    Row(K.WAKING, E.RESUME_ADMITTED, K.RUNNING, actions=(ContinueSession(),)),
    *_rest([E.RESUME_ADMITTED], Ignore("not waking")),

    # candidate-ranked (requirement 12)
    *_rows((K.FAILED, K.CANCELED, K.DONE), [E.CANDIDATE_RANKED], Ignore("ended in this pass"),
           guard=ended_this_pass),
    Row(K.FAILED, E.CANDIDATE_RANKED, K.FAILED, guard=pr_closed, build=_stay,
        actions=(SweepTombstone(),)),
    Row(K.FAILED, E.CANDIDATE_RANKED, K.FAILED, guard=unknown_at_queued, build=_stay,
        actions=(SweepTombstone(),)),
    # as op-resume, with no override to set
    Row(K.FAILED, E.CANDIDATE_RANKED, K.WAKING, build=_wake(Cause.RANKED),
        actions=(ResetRounds(),)),
    Row(K.CANCELED, E.CANDIDATE_RANKED, K.CANCELED, actions=(SweepTombstone(),)),
    # A re-armed `reproduce` task is checked before the general refusal.
    Row(K.DONE, E.CANDIDATE_RANKED, Ignore(OLD_CHECKOUT), guard=rearm_blocked),
    Row(K.DONE, E.CANDIDATE_RANKED, K.DONE, guard=rearm_ready, build=_stay,
        actions=(SweepTombstone(),)),
    Row(K.DONE, E.CANDIDATE_RANKED, Reject("the task is done")),
    *_rest([E.CANDIDATE_RANKED], Ignore("the issue has a live task")),

    # flush-due: the executor raises it past the retention window.
    *[Row(k, E.FLUSH_DUE, k, build=_stay, actions=(Flush(),)) for k in _ENDS],
    *_rest([E.FLUSH_DUE], Ignore("not finished")),

    # ci-finished: a failed run spends a round (loops) the row counts.
    Row(K.PARKED_CI, E.CI_FINISHED, K.PARKED_HUMAN, guard=loop_exhausted,
        build=_capped, derive=(_round, _ask_capped)),
    Row(K.PARKED_CI, E.CI_FINISHED, K.WAKING, guard=counted, build=_wake(Cause.CI),
        derive=(_round,)),
    Row(K.PARKED_CI, E.CI_FINISHED, K.WAKING, build=_wake(Cause.CI)),
    *_rest([E.CI_FINISHED], Ignore("not waiting for CI")),

    Row(K.PARKED_ACCESS, E.ACCESS_REACHED, K.WAKING, build=_wake(Cause.ACCESS)),
    *_rest([E.ACCESS_REACHED], Ignore("not waiting for access")),

    # PR events (requirement 13)
    Row(K.PARKED_PR, E.PR_FEEDBACK, K.WAKING, build=_wake_for_pr, derive=(_feedback_told,),
        actions=(ResetRounds(ResetCause.PR_CYCLE_STARTED),)),
    # a red check or a conflict spends a ci round (loops) the row counts.
    *_rows([K.PARKED_PR], (E.PR_CHECK_FAILED, E.PR_CONFLICT), K.PARKED_HUMAN,
           guard=loop_exhausted, build=_capped, derive=(_round, _ask_capped)),
    *_rows([K.PARKED_PR], (E.PR_CHECK_FAILED, E.PR_CONFLICT), K.WAKING, guard=counted,
           build=_wake_for_pr, derive=(_round, _attention_told)),
    *_rest(_PR_POKES, Ignore("the PR is acted on only while parked on it")),
    *_rows(_LIVE, [E.PR_MERGED], K.DONE, actions=(FinishMerged(), EndSession(),
                                                 Notify("task_done"))),
    *_rows(_LIVE, [E.PR_CLOSED], K.FAILED, build=_failed(FailReason.PR_CLOSED),
           actions=(EndSession(), Notify("pr_closed"))),
    *_rest((E.PR_MERGED, E.PR_CLOSED), Ignore("the task has ended")),
])


def decide(task: TaskState | At, event: Event) -> Transition | Ignore | Reject:
    """The table's answer to `event` for `task`. Pure: no file, clock,
    network or session."""
    at = _at(task)
    facts = Facts(at.stage, at.status, event)
    got = _answer(_match(at.stage, at.status.kind, event.type, lambda: facts), facts)
    if not isinstance(got, Transition):
        return got
    got = _held_for_login(facts, got)
    return replace(got, actions=_with_slot(at.status, got.status, got.actions))


def _answer(row: Row, f: Facts) -> Transition | Ignore | Reject:
    if isinstance(row.to, Via):
        return row.to.rule(f)
    if not isinstance(row.to, Kind):
        return row.to
    status = row.build(f) if row.build else Status(row.to)
    return Transition(status, row.move[1] if row.move else f.stage,
                      row.actions + tuple(d(f) for d in row.derive))


_LOGIN_HOLDS = (Kind.PARKED_HUMAN, Kind.PARKED_ANSWERS)


def _held_for_login(f: Facts, t: Transition) -> Transition:
    """A park of a live session at a login prompt holds it there instead:
    the pane is where the code is typed. Its round is still counted."""
    login = login_at(f.event)
    if not login or t.status.kind not in _LOGIN_HOLDS:
        return t
    kept = tuple(a for a in t.actions if isinstance(a, ApplyRound))
    return Transition(Status(Kind.HELD_LOGIN, note=t.status.note), t.stage,
                      (*kept, ClearTurnMarkers(), Notify("needs_relogin", t.status.note)))


def _match(stage: Stage, kind: Kind, event_type: EventType,
           facts: Callable[[], Facts]) -> Row:
    return next(r for r in TABLE if r.decides(stage, kind, event_type, facts))


def _with_slot(before: Status, after: Status,
               actions: tuple[Action, ...]) -> tuple[Action, ...]:
    """A slot is taken before the launch that needs it, and given back after
    the session ends."""
    if occupies(after) and not occupies(before):
        return (AcquireSlot(), *actions)
    if occupies(before) and not occupies(after):
        return (*actions, ReleaseSlot())
    return actions


class Edge(NamedTuple):
    source: str
    event: str
    guard: str
    to: str


PIPELINE = (Stage.QUEUED, Stage.REPRODUCE, Stage.SPEC, Stage.PLAN, Stage.IMPLEMENT, Stage.REVIEW,
            Stage.PR_OPEN, Stage.ADDRESS_REVIEW)


# The plain facts of each event type a guard reads: nothing blocked, ended,
# exhausted or left behind.
_PLAIN = {EventType.RESUME_ADMITTED: Woken(blocked=""),
          EventType.CANDIDATE_RANKED: Ranked(this_pass=False),
          EventType.OP_RESUME: ResumeChoice(model="", bypass_usage=False),
          EventType.OP_LOGIN_CODE: LoginCode(code="", left_login_prompt=False),
          **{e: Attempt(round=None) for e in (EventType.CI_FINISHED,
                                                   EventType.PR_CHECK_FAILED,
                                                   EventType.PR_CONFLICT)}}


def next_transitions(task: TaskState | At) -> list[Edge]:
    """The transitions `task` can take now: per event type, the row that
    decides it (with the event's plain facts), when that row is a transition."""
    at = _at(task)
    rows = (_match(at.stage, at.status.kind, e,
                   lambda e=e: Facts(at.stage, at.status, Event(e, _PLAIN.get(e))))
            for e in EventType)
    return [e for r in rows for e in _edges(r)]


def graph() -> dict:
    """Every transition row as an edge between status kinds, and every stage
    move as an edge between stages."""
    rows = [r for r in TABLE if isinstance(r.to, (Kind, Via))]
    return {"status": {"nodes": [k.value for k in Kind], "edges": _status_edges(rows)},
            "stage": {"nodes": [s.value for s in PIPELINE], "edges": _stage_edges(rows)}}


def _status_edges(rows: list[Row]) -> list[Edge]:
    return [e for r in rows for e in _edges(r)]


def _stage_edges(rows: list[Row]) -> list[Edge]:
    return [Edge(r.move[0].value, r.event.value, r.guard.__name__, r.move[1].value)
            for r in rows if r.move]


def _edges(r: Row) -> list[Edge]:
    """A transition row's edge; one per status a rule row can enter."""
    if isinstance(r.to, Via):
        return [Edge(r.source.value, r.event.value, r.to.value, k.value) for k in r.to.kinds]
    if isinstance(r.to, Kind):
        return [Edge(r.source.value, r.event.value, r.guard.__name__, r.to.value)]
    return []
