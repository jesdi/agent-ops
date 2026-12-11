# An operator wake extends a reported-round loop — Design

## Decisions

- **Count reported rounds relative to a per-loop wake round** (the issue's
  "relative rounds" option) — one more int per reported-round loop on the task
  file; the cap stays a single configured value and a reset keeps meaning
  "a fresh allowance" for every loop.
- **An operator wake sets the wake round to the stored counter and keeps the
  counter** — the stale-report guard (`round <= stored`) stays the single
  dedupe rule, so a `stage.json` left over from before the wake is not counted
  twice; cost: a session that restarts its numbering at 1 after a wake runs
  its first `stored` rounds uncounted (the fresh-session non-goal; still
  bounded, at `stored + cap`).
- **The wake round is set at the wake, not at the first report after it** —
  the wake is the one place `loops.reset(OPERATOR_WAKE)` already runs
  (`stage_launch._wake`, the executor's `ResetRounds`); setting it on the
  first report would need a "woken, not yet reported" flag.
- **Wake rounds exist for review and gate only** — e2e and ci count
  `stored + 1`, so zeroing them already gives a fresh allowance; giving them
  a wake round would be dead state.
- **`Decision` carries the wake round; `round` stays the absolute counter** —
  `apply_to` keeps storing what the session reported (the dedupe guard needs
  the absolute value); `description` shows `round/(cap + wake round)`;
  `cap_note` keeps the configured cap (spec req 7).
- **The last-round notification text comes from the decision, not a second
  format string** — `executor._round_told` today formats
  `"{loop} round {n}/{cap}"` itself; it reads the decision's shifted text so
  event and notification cannot disagree.
- **Field names `review_wake_round` / `gate_wake_round`** — not `*_base`
  (the glossary's **Base** and `TaskState.base` are the task's branch) and
  not `*_rounds` (that suffix is the counters' and their ownership rule).
- **Old task files load with wake round 0** (ADR 0004: a new field needs a
  default safe for a file written before it) — 0 reproduces today's
  arithmetic exactly; no migration.

Red-team (data model: two new ints on the task file) — top findings and how
the design answers them:

1. Wake twice with no report between: the wake round is set to the stored
   counter both times, so the second wake is a no-op on it (idempotent).
2. `stage.json` still holding the pre-wake round: stale by the kept counter
   (spec scenario "a stale report after the wake").
3. A wake while the task is in implement leaves a non-zero wake round that
   would carry into review: the stage start (`STAGE_STARTED`) zeroes it
   before review counts anything.
4. A wake after an exhausted park: the exhausted round was applied to the
   counter (`lifecycle._exhausted` → `ApplyRound`), so the wake round is that
   round and the resumed session's repeat of it is stale, not a second park.
5. Invariant `0 <= wake_round <= rounds` is upheld by `loops.py` being the
   only writer (CONTEXT.md, Loop-policy ownership); a hand-edited file that
   breaks it only shifts the allowance, never crashes the pass.

## Data model

Task file (`dispatcher/state.py`, `TaskState`, JSON via `save`/`load`); no
database.

| Table | Field | Constraint | Why |
|---|---|---|---|
| task file | `review_wake_round` | int, default 0; `0 <= review_wake_round <= review_rounds`, written only by `loops.reset` | The review round reached at the last operator wake; 0 = no wake since the stage started, and the load default for old files (ADR 0004). |
| task file | `gate_wake_round` | int, default 0; `0 <= gate_wake_round <= gate_rounds`, written only by `loops.reset` | Same for the gate loop. |

Reset scopes after the change (`loops._RESET_FIELDS` plus the wake round):

| Cause | review/gate counter | review/gate wake round | e2e/ci counter |
|---|---|---|---|
| `STAGE_STARTED` | 0 | 0 | e2e 0, ci kept |
| `OPERATOR_WAKE` | kept | := counter | 0 |
| `PR_CYCLE_STARTED` | kept | kept | ci 0, e2e kept |

## Identities

None.

## Seams

- `dispatcher.loops.reset(task, cause)` and `dispatcher.loops.evaluate(task,
  ReportedRound(...), caps)`, with `Decision.description` / `cap_note` —
  existing; the policy scenarios.
- `dispatcher.state.save` / `load` — existing; the persistence and old-file
  scenarios.
- `dispatcher.main.run_pass` with `stage_launch._wake` (as
  `tests/test_operator_wake_rounds_acceptance.py` drives it) — existing; the
  reproduction, the post-park wake and the last-round notification.
- `tests/test_json_sites.py` pins the task file's bytes: its fixture gains the
  two fields.
