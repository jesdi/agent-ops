"""Which model, at which effort, runs which stage of which task.

Pure policy: `parse_policy` turns the `models:` block of targets.yaml into
frozen dataclasses (raising at config-load time on anything malformed), and
`resolve` walks a track's stage list to the first entry the usage gate
admits. No I/O, and no import of dispatcher.state — callers pass `stage` as
a plain string. See docs/specs/2026-09-14-model-tracks-design.md."""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable, Collection, Mapping, Sequence

STAGES = ("spec", "plan", "implement", "review")
EFFORTS = ("low", "medium", "high", "xhigh", "max")  # anthropic's own vocabulary
PROVIDER_EFFORTS: Mapping[str, tuple[str, ...]] = {
    "anthropic": EFFORTS,
    "openai": ("minimal", "low", "medium", "high", "xhigh"),
}
DEFAULT_PROVIDER = "anthropic"
DEFAULT_MODEL = "claude-opus-5"
TRACK_LABEL_PREFIX = "track:"
_POLICY_STAGES = {"queued": "spec",
                  "address-review": "implement"}
_OLD_KEYS = ("default", "rules")
_TOP_KEYS = frozenset({"triage", "reproduce", "untracked", "tracks", "review_second",
                       "pinned"})


def split_model_id(model_id: str) -> tuple[str, str]:
    """`provider/model` -> (provider, model); a bare id is anthropic's. The
    same bare model under two providers spends two different usage windows,
    so the provider is part of the id, never inferred from the model name."""
    if "/" not in model_id:
        return DEFAULT_PROVIDER, model_id
    provider, _, bare = model_id.partition("/")
    if not provider or not bare or "/" in bare:
        raise ValueError(f"model id must be 'provider/model' or bare, got {model_id!r}")
    return provider, bare


def bare_model_id(model_id: str) -> str:
    return split_model_id(model_id)[1]


def policy_stage(stage: str) -> str:
    """Runtime stage -> the four-stage policy vocabulary. Queued and the
    approval gate run the spec model; address-review is implementation work.
    Anything else passes through (and, if it is not a policy stage, resolves
    to nothing)."""
    return _POLICY_STAGES.get(stage, stage)


# The two keys of `TaskState.picks` that are not simply a stage's own name.
IMPLEMENT_PICK = "implement"   # the pick of the implement session
FEEDBACK_PICK = "feedback"     # the one pick of every PR feedback round


def pick_key(stage: str) -> str:
    """Runtime stage -> its key in `TaskState.picks`: the policy stage, but
    PR feedback has its own. Address-review chooses from the implement list
    (policy_stage) and keeps that one choice under FEEDBACK_PICK, so it
    never inherits the implement session's pick."""
    return FEEDBACK_PICK if stage == "address-review" else policy_stage(stage)


def stage_pick(picks: Mapping[str, str], stage: str) -> str:
    """The entry that ran `stage` (runtime vocabulary), or "" when the stage
    has no pick yet."""
    return picks.get(pick_key(stage), "")


def pick_provider(picks: Mapping[str, str], stage: str) -> str:
    """The provider that ran `stage`, or "" when the stage has no pick yet."""
    pick = stage_pick(picks, stage)
    return parse_entry(pick, "pick").provider if pick else ""


def review_avoid(implement_providers: Sequence[str], stage: str) -> str:
    """The provider review moves to the back: the one provider that ran the
    task's implement session. Two or more (a resume on another provider), or
    none: nothing to avoid. The one rule the
    dispatcher and the console share."""
    one = len(implement_providers) == 1 and policy_stage(stage) == "review"
    return implement_providers[0] if one else ""


def override_refusal(picks: Mapping[str, str], stage: str, model_id: str) -> str:
    """Why `model_id` may not override `stage`, or "" when it may: the one
    message the console's 422 and the dispatcher's drop event both carry. A
    stage's provider is fixed once it has a pick: another provider would
    rebuild the context from scratch and `--continue` the wrong session. A
    stage with no pick takes any model."""
    fixed = pick_provider(picks, stage)
    if not fixed or split_model_id(model_id)[0] == fixed:
        return ""
    what = ("PR feedback" if pick_key(stage) == FEEDBACK_PICK
            else f"stage {policy_stage(stage)}")
    return f"{what} runs on {fixed}; pick a model from {fixed}"


def track_gone(policy: ModelPolicy, track: str, stage: str) -> str:
    """Why a launch of `stage` on `track` cannot run under `policy`, "" when it can.
    The one rule of which stages read a track: `reproduce` runs before a track is
    chosen, on the policy's own list (candidates), so no track strands it."""
    if stage == "reproduce":
        return ""
    if track not in policy.tracks:
        return f"track {track!r} is no longer configured (have {sorted(policy.tracks)})"
    return ""


def stranded(policy: ModelPolicy, track: str, picks: Mapping[str, str], stage: str,
             launchable: Collection[str]) -> str:
    """Why a task on `track` whose next stage is `stage` cannot go on under
    `policy`, "" when it can: its track is gone, or the stage is picked on a
    provider not in `launchable` (config.referenced_providers: no usage is
    read for any other, so the gate never admits it). The dispatcher parks
    on it when a launch is due and denied; the console refuses a save on it
    for each task's next launch (state.next_stage), which is stricter: it
    cannot see a stage signal that moves the task on, nor a model override
    that replaces the pick, and a refused save is the safe mistake."""
    gone = track_gone(policy, track, stage)
    if gone:
        return gone
    provider = pick_provider(picks, stage)
    if provider and provider not in launchable:
        return f"its {policy_stage(stage)} stage runs on {provider}, which no model entry names"
    return ""


def override_allowed(picks: Mapping[str, str], stage: str, model_id: str) -> bool:
    """True when `model_id` may override `stage` (see override_refusal)."""
    return not override_refusal(picks, stage, model_id)


@dataclass(frozen=True)
class Entry:
    """One element of a track's stage list: provider, bare model, effort
    ("" = the CLI's default). Written `provider/model[@effort]`."""
    provider: str
    model: str
    effort: str = ""

    def __post_init__(self) -> None:
        # The written form must parse back to this entry (parse_entry).
        if any(sep in part for part in (self.provider, self.model, self.effort)
               for sep in "/@"):
            raise ValueError(f"provider, model and effort must not contain '/' "
                             f"or '@', got {(self.provider, self.model, self.effort)!r}")

    @property
    def model_id(self) -> str:
        return f"{self.provider}/{self.model}"

    def __str__(self) -> str:
        return self.model_id + (f"@{self.effort}" if self.effort else "")


def parse_entry(value: object, context: str) -> Entry:
    """`provider/model[@effort]` -> Entry. Whitespace is rejected because the
    value lands unquoted in a shell command; a bad effort is rejected because
    the CLI would, against that entry's OWN provider's vocabulary — a
    provider absent from PROVIDER_EFFORTS is a config error too."""
    if not isinstance(value, str) or value == "" or any(c.isspace() for c in value):
        raise ValueError(f"models: {context} must be a non-empty entry "
                         f"'provider/model[@effort]' with no whitespace, got {value!r}")
    model_id, at, effort = value.partition("@")
    try:
        provider, model = split_model_id(model_id)
    except ValueError as e:
        raise ValueError(f"models: {context} {e}") from e
    efforts = PROVIDER_EFFORTS.get(provider)
    if efforts is None:
        raise ValueError(f"models: {context} provider {provider!r} has no "
                         f"configured efforts; expected one of {sorted(PROVIDER_EFFORTS)}")
    if at and effort not in efforts:
        raise ValueError(f"models: {context} {provider} effort must be one of "
                         f"{list(efforts)}, got {effort!r}")
    return Entry(provider, model, effort)


def _entries(raw: object, context: str) -> tuple[Entry, ...]:
    if isinstance(raw, str) or not isinstance(raw, list) or not raw:
        raise ValueError(f"models: {context} must be a non-empty list of "
                         f"entries, got {raw!r}")
    return tuple(parse_entry(v, f"{context}[{i}]") for i, v in enumerate(raw))


@dataclass(frozen=True)
class Track:
    name: str
    when: str
    stages: Mapping[str, tuple[Entry, ...]]  # every STAGES key present
    plan_review: bool = True  # False = gate-free track: the plan-review gate can be skipped


@dataclass(frozen=True)
class ModelPolicy:
    triage: tuple[Entry, ...]
    untracked: str          # the track a candidate with no track: label specs on
    tracks: Mapping[str, Track]
    review_second: Entry | None = None  # the Codex a Claude review/implement session may run
    pinned: tuple[str, ...] = ()  # tracks whose entries the priority mode never reorders

    reproduce: tuple[Entry, ...] = ()  # () = not written: reproduce runs the triage list

    def reproduce_entries(self) -> tuple[Entry, ...]:
        return self.reproduce or self.triage

    def stage_entries(self) -> list[Entry]:
        return [e for t in self.tracks.values() for s in STAGES for e in t.stages[s]]

    def entries(self) -> list[Entry]:
        return [*self.triage, *self.reproduce, *self.stage_entries()]

    def model_ids(self) -> list[str]:
        """Every model id this policy can launch, deduplicated, order kept."""
        return list(dict.fromkeys(e.model_id for e in self.entries()))

    def gate_entry(self) -> Entry:
        """What an idle box would spawn next: the untracked track's first
        spec entry. The console header and the stall/resume pings key on it."""
        return self.tracks[self.untracked].stages["spec"][0]


_STANDARD = Track("standard", "Any task.",
                  {s: (Entry(DEFAULT_PROVIDER, DEFAULT_MODEL),) for s in STAGES})
DEFAULT_POLICY = ModelPolicy(triage=_STANDARD.stages["spec"], untracked="standard",
                             tracks={"standard": _STANDARD})


def _track(name: str, raw: object) -> Track:
    if not name or ":" in name or any(c.isspace() for c in name):
        raise ValueError(f"models: track name {name!r} must be non-empty with no "
                         f"whitespace or ':' (it becomes the label track:<name>)")
    if not isinstance(raw, dict):
        raise ValueError(f"models: track {name!r} must be a mapping, got {raw!r}")
    unknown = set(raw) - set(STAGES) - {"when", "plan_review"}
    if unknown:
        raise ValueError(f"models: track {name!r} has unknown key(s) "
                         f"{sorted(unknown)}; expected when:, plan_review: plus {list(STAGES)}")
    missing = [s for s in STAGES if s not in raw]
    if missing:
        raise ValueError(f"models: track {name!r} names no {missing} list; "
                         f"every track names all of {list(STAGES)}")
    when = raw.get("when")
    if not isinstance(when, str) or not when.strip():
        raise ValueError(f"models: track {name!r} needs a non-empty when: sentence")
    plan_review = raw.get("plan_review", True)
    if not isinstance(plan_review, bool):
        raise ValueError(f"models: track {name!r} plan_review: must be true or "
                         f"false, got {plan_review!r}")
    return Track(name, when.strip(),
                 {s: _entries(raw[s], f"track {name!r} {s}:") for s in STAGES},
                 plan_review)


def _review_second(raw: object) -> Entry | None:
    """`models.review_second:` -> its entry, None when absent or null. Must
    name a non-anthropic provider with a configured effort vocabulary (a
    runtime); no @effort suffix, since codex exec's effort comes from the
    codex-home config, not this policy."""
    if raw is None:
        return None
    entry = parse_entry(raw, "review_second:")
    if entry.effort:
        raise ValueError(f"models: review_second: must be 'provider/model' "
                         f"with no @effort, got {raw!r}")
    if entry.provider == DEFAULT_PROVIDER:
        raise ValueError(f"models: review_second: provider must be a "
                         f"non-anthropic provider with configured efforts "
                         f"{sorted(p for p in PROVIDER_EFFORTS if p != DEFAULT_PROVIDER)}, "
                         f"got {raw!r}")
    return entry


def _triage(raw: dict) -> tuple[Entry, ...]:
    """`models.triage:` -> its entries, on any provider with a runtime."""
    if "triage" not in raw:
        raise ValueError("models: triage: list is required")
    return _entries(raw["triage"], "triage:")


def _pinned(raw: object, tracks: Mapping[str, Track]) -> tuple[str, ...]:
    """`models.pinned:` -> a list of distinct defined track names."""
    if raw is None:
        return ()
    if not isinstance(raw, list) or not all(isinstance(n, str) for n in raw):
        raise ValueError(f"models: pinned: must be a list of track names, got {raw!r}")
    for name in raw:
        if name not in tracks:
            raise ValueError(f"models: pinned: {name!r} is not a defined track "
                             f"{sorted(tracks)}")
        if raw.count(name) > 1:
            raise ValueError(f"models: pinned: {name!r} is named twice")
    return tuple(raw)


def parse_policy(raw: dict | None) -> ModelPolicy:
    """Validate a targets.yaml `models:` block; absent or empty is the
    default policy. Raises ValueError so a typo kills the pass loudly at
    config load instead of silently mis-routing."""
    return parse_block(raw) if raw else DEFAULT_POLICY


def _check_top_keys(raw: object) -> None:
    if not isinstance(raw, dict):
        raise ValueError(f"models: must be a mapping, got {raw!r}")
    if not raw:
        raise ValueError("models: must not be empty")
    old = [*filter(raw.__contains__, _OLD_KEYS)]
    if old:
        raise ValueError(f"models: {old} are gone; write tracks:, untracked: "
                         f"and triage: (see targets.example.yaml)")
    unknown = set(raw) - _TOP_KEYS
    if unknown:
        raise ValueError(f"models: unknown key(s) {sorted(unknown)}; expected "
                         f"{sorted(_TOP_KEYS)}")


def parse_block(raw: object) -> ModelPolicy:
    """Validate a `models:` block that must be there (the console's stored
    one): empty is an error, not the default policy."""
    _check_top_keys(raw)
    tracks_raw = raw.get("tracks")
    if not isinstance(tracks_raw, dict) or not tracks_raw:
        raise ValueError("models: tracks: must be a non-empty mapping of "
                         "track name to track")
    tracks = {str(n): _track(str(n), t) for n, t in tracks_raw.items()}
    untracked = raw.get("untracked")
    if untracked not in tracks:
        raise ValueError(f"models: untracked: must name a defined track "
                         f"{sorted(tracks)}, got {untracked!r}")
    return ModelPolicy(triage=_triage(raw), untracked=untracked, tracks=tracks,
                       review_second=_review_second(raw.get("review_second")),
                       pinned=_pinned(raw.get("pinned"), tracks),
                       reproduce=(_entries(raw["reproduce"], "reproduce:")
                                  if "reproduce" in raw else ()))


def tracks_text(policy: ModelPolicy) -> str:
    """The track list as the prompts show it: one line per track. The rules for
    choosing come first when a track is pinned, then pinned tracks in pinned
    order, marked, then the rest."""
    pinned = [policy.tracks[n] for n in policy.pinned]
    rest = [t for t in policy.tracks.values() if t.name not in policy.pinned]
    lines = []
    if pinned:
        lines.append(
            "Pick a pinned track only when the work clearly fits its "
            f"sentence. When it is not clear, pick {policy.untracked}. "
            "When more than one pinned track fits, pick the one listed first.")
    lines += [f"- `{t.name}` (pinned): {t.when}" for t in pinned]
    lines += [f"- `{t.name}`: {t.when}" for t in rest]
    return "\n".join(lines)


def track_from_labels(labels: Sequence[str], policy: ModelPolicy) -> str:
    """The first `track:<name>` label naming a configured track, else the
    untracked track. Only ever decides who writes the spec."""
    for label in labels:
        if label.startswith(TRACK_LABEL_PREFIX):
            name = label[len(TRACK_LABEL_PREFIX):]
            if name in policy.tracks:
                return name
    return policy.untracked


Admitted = Callable[[str], bool]   # model id -> does the usage gate admit it
# A stage list -> the order its entries are tried in (dispatcher.priority.order).
Order = Callable[[Sequence[Entry]], tuple[Entry, ...]]


def candidates(policy: ModelPolicy, track: str, stage: str,
               avoid_provider: str = "", *, order: Order) -> tuple[Entry, ...]:
    """The ordered entries a stage may launch: the written list as `order`
    arranges it (`tuple`: as written; a pinned track is always as written).
    Review prefers a provider other than the one that ran implement: its
    entries move to the back, order otherwise kept, so a track whose every
    entry shares one provider is unchanged (preference, not a rule).
    `reproduce` runs before a track is chosen: its list is the policy's own,
    whatever `track` says."""
    if stage == "reproduce":
        return order(policy.reproduce_entries())
    if track in policy.pinned:
        order = tuple   # a pinned track keeps its written order, whatever the mode
    entries = order(policy.tracks[track].stages.get(policy_stage(stage), ()))
    # Stable sort: only the avoided provider's entries move, to the back.
    # No entry's provider is "", so nothing moves when there is none to avoid.
    return tuple(sorted(entries, key=lambda e: e.provider == avoid_provider))


def resolve(policy: ModelPolicy, track: str, stage: str, admitted: Admitted,
            avoid_provider: str = "", *, order: Order) -> Entry | None:
    """First admitted entry, or None: the caller waits, never falls through
    to a model outside the list."""
    return next((e for e in candidates(policy, track, stage, avoid_provider, order=order)
                 if admitted(e.model_id)), None)


def triage_entry(policy: ModelPolicy, admitted: Admitted,
                 order: Order) -> Entry | None:
    return next((e for e in order(policy.triage) if admitted(e.model_id)), None)


# Stages whose skill reviews through Codex: review-diff's correctness pass
# (review) and implement-spec's reviewer and final reviewer (implement).
SECOND_MODEL_STAGES = frozenset({"review", "implement"})


def second_model(policy: ModelPolicy, stage: str, entry: Entry,
                 admitted: Admitted) -> Entry | None:
    """The `review_second` entry a Claude review or implement session may
    also run (`codex exec` in review-diff; implement-spec's cross-provider
    reviewers), or None: set, one of SECOND_MODEL_STAGES on an anthropic
    entry, and admitted by the gate itself. The caller passes the real gate,
    never a bypass: an operator bypass forces the stage's own pick, not a
    second subscription."""
    second = policy.review_second
    if (stage not in SECOND_MODEL_STAGES or entry.provider != DEFAULT_PROVIDER
            or second is None or not admitted(second.model_id)):
        return None
    return second
