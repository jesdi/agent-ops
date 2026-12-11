# An operator wake extends a reported-round loop — Spec

Terms: a *reported-round loop* is a loop counted from the `round` a working
stage signal names (`ReportedRound`): today `review` and `gate`. The *wake round*
of such a loop is the round it had reached when the operator last woke the
task (0 when no wake happened since the stage started). (Not "base": the
glossary's **Base** is the branch a task works against.) The *cap* is the
configured `loop_caps` value for that loop (default review = 2, gate = 2).
All rules live in `dispatcher/loops.py` (CONTEXT.md, "Loop-policy ownership").

## Requirements

1. After an operator wake, a reported round R of a reported-round loop is
   checked against the cap as `R - wake round`: within limit when `R - wake round < cap`,
   last round when `R - wake round == cap`, exhausted (task parks for the operator,
   session ended) when `R - wake round > cap`. With no wake since the stage started
   (wake round 0) the outcome is exactly today's.
2. An operator wake (`ResetCause.OPERATOR_WAKE`) sets each reported-round
   loop's wake round to the round that loop had reached (its stored counter) and
   keeps that counter, so a report at or below it is still stale: counted
   nowhere, never parks.
3. A second wake moves the wake round to the round reached by then, giving another full
   cap.
4. `ResetCause.STAGE_STARTED` zeroes both the counter and the wake round of the
   review and gate loops: a new stage's round 1 is round 1 of the cap.
   `ResetCause.PR_CYCLE_STARTED` touches neither.
5. The e2e and ci loops behave exactly as today: an operator wake zeroes
   them and they count `stored + 1`.
6. A round reported by an implement session is never counted, wake round or not.
7. The round event text, and the last-round notification, name the reported
   round against the cap shifted by the wake round: `review round 3/4` for round 3 after a wake at round 2 with cap
   2. The park note keeps naming the configured cap: `review loop exceeded
   its cap of 2 rounds`.
8. The wake round is persisted on the task file. A task file written before this
   change (no wake-round field) loads with wake round 0 for every loop and behaves as
   today.
9. `CONTEXT.md`'s **Loop cap** entry says that an operator wake grants the
   reported-round loops a fresh cap counted from the round they reached.

## Scenarios

### Scenario: the reproduction — a wake lets round 3 run (req 1, 2)

`tests/test_operator_wake_rounds_acceptance.py`, committed failing before
this spec.

- **Given** a running review-stage task (#42) with review cap 2 whose session
  reported `{"loop": "review", "round": 2}` (stored review round 2)
- **When** the operator wakes it with "do fix round 3" (`main._wake`), the
  next pass relaunches the review session, and the session reports
  `{"loop": "review", "round": 3}`
- **Then** after the next pass the task is still `running`, no session was
  ended, and the stored review round is 3.
- Today: the task is `parked-human` with reason `loop-cap` and note
  "review loop exceeded its cap of 2 rounds".

### Scenario: the new allowance is the full cap, then the loop parks (req 1)

- **Given** a review-stage task with review cap 2, woken at stored review round 2
- **When** the session reports round 4
- **Then** the decision is last round (`4 - 2 == 2`) and the task keeps running
- **When** the session then reports round 5
- **Then** the decision is exhausted, the task parks `parked-human`/`loop-cap`
  with note "review loop exceeded its cap of 2 rounds", and its session is ended.

### Scenario: no wake, unchanged boundary (req 1, 8)

- **Given** a review-stage task with review cap 2, stored round 1, wake round 0
- **When** the session reports round 2, then round 3
- **Then** round 2 is last round and round 3 is exhausted, as today.

### Scenario: a stale report after the wake is not counted (req 2)

- **Given** a review-stage task woken at stored review round 2 whose
  `stage.json` still says `{"loop": "review", "round": 2}`
- **When** the dispatcher evaluates that report
- **Then** the decision is unchanged, the stored round stays 2, and no round
  event is written (today: counted as a fresh `review round 2/2`).
- **And** a report of round 1 (below the wake round) is likewise unchanged.

### Scenario: a wake after the cap park lets the parked round run (req 1, 2)

- **Given** a review-stage task with review cap 2 that parked `loop-cap` on
  reported round 3 (the exhausted round is stored: review round 3)
- **When** the operator wakes it and the resumed session reports round 3 again
- **Then** the report is stale (unchanged, task still `running`, no session
  ended); round 4 is then within limit, round 5 last round, round 6 exhausted.

### Scenario: a second wake grants another cap (req 3)

- **Given** a review-stage task with review cap 2, woken at round 2, that then
  reached round 4
- **When** the operator wakes it again and the session reports round 5, then 6, then 7
- **Then** round 5 is within limit, round 6 is last round, round 7 is exhausted.

### Scenario: the gate loop gets the same allowance (req 1, 2)

- **Given** a task with gate cap 2 and stored gate round 2
- **When** the operator wakes it and the session reports `{"loop": "gate", "round": 3}`
- **Then** the decision is within limit and the stored gate round is 3.

### Scenario: a new stage starts the count over (req 4)

- **Given** a task with stored review round 4 and review wake round 2
- **When** `loops.reset(task, ResetCause.STAGE_STARTED)` runs
- **Then** review and gate counters and wake rounds are 0, and a reported review
  round 1 is within limit, round 2 last round, round 3 exhausted (cap 2).

### Scenario: a PR cycle leaves the reported-round loops alone (req 4)

- **Given** a task with stored review round 3, review wake round 2, ci round 1
- **When** `loops.reset(task, ResetCause.PR_CYCLE_STARTED)` runs
- **Then** ci round is 0, review round stays 3 and review wake round stays 2.

### Scenario: e2e and ci still reset on a wake (req 5)

- **Given** a task with e2e round 2 and ci round 2, caps 2
- **When** the operator wakes it and a failed run is observed in the review stage
- **Then** the e2e decision is round 1, within limit; in address-review the
  failed run gives ci round 1, within limit.

### Scenario: an implement session's round is never counted (req 6)

- **Given** an implement-stage task woken at review round 2 (wake round 2)
- **When** its session reports `{"loop": "review", "round": 9}`
- **Then** the decision is unchanged and the stored round stays 2.

### Scenario: round event and park note text (req 7)

- **Given** review cap 2, wake round 2
- **When** round 3 is reported, and later round 5
- **Then** the round event description is `review round 3/4`, a report of
  round 4 sends the last-round notification `review round 4/4`, and the park
  note for round 5 is `review loop exceeded its cap of 2 rounds`.

### Scenario: an old task file loads with wake round 0 (req 8)

- **Given** a task file saved without any wake-round field and `review_rounds: 2`
- **When** it is loaded and the session reports review round 3 with cap 2
- **Then** the task loads, its wake round is 0 for every loop, and round 3 is exhausted.
- **And** saving and reloading a task with review wake round 2 keeps wake round 2.

### Scenario: the glossary says it (req 9)

- **Given** the change is merged
- **When** a reader opens `CONTEXT.md` at **Loop cap**
- **Then** it states that an operator wake grants the review and gate loops a
  fresh cap counted from the round they had reached.

## Out of scope

- Per-task cap extensions or a round count read from the operator's answer.
- The e2e and ci loops' counting (already correct).
- Rounds named by an implement session.
- A freshly spawned session that restarts its round numbering at 1.
- The review prompt's round wording.
