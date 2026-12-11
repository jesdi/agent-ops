# An operator wake extends a reported-round loop

## Why

An operator who answers a task parked at its review cap ("do fix round 3")
gets the task parked again the moment the session starts that round, and the
live session is ended before it does any work (seen on agent-ops#83,
2026-11-10, 11:53:46 UTC).

Root cause: `loops.reset(task, ResetCause.OPERATOR_WAKE)`
(`dispatcher/loops.py`, called from `main._wake`, `stage_launch.py` and the
`ResetRounds` action of `executor.py`) zeroes `review_rounds` and
`gate_rounds`, but those two loops are counted from `ReportedRound`
observations, and a session reports its round as an absolute number: the
resumed review session continues its conversation and says `"round": 3`.
In `loops.evaluate`, the stored counter is only used for the stale-report
guard (`observation.round <= stored`); the cap check is
`_threshold(observation.round, cap)`, so round 3 against a cap of 2 is
`EXHAUSTED` whatever the counter holds. `classify._round` hands that decision
to the lifecycle table, which parks the task with `HumanReason.LOOP_CAP`
("review loop exceeded its cap of 2 rounds") and ends the session. The reset
therefore does nothing for reported-round loops; the e2e and ci loops count
`stored + 1` and are not affected. A second, smaller effect of the same
zeroing: after the wake, a stale `stage.json` that still says round 2 is no
longer filtered as stale and is counted as a fresh `2/2` round.

## For whom

The operator, who wakes a capped task to grant it more review (or gate) fix
rounds, and the review/gate session that should then run them.

## Goal

An operator wake gives the review and gate loops a fresh allowance of their
configured cap, counted from the round the loop had reached before the wake,
so the round the operator asked for runs and the loop still parks once that
new allowance is spent.

## Non-goals

- Raising or configuring the cap per task, or reading a round count out of the
  operator's answer (the issue's "wake raises the cap by N" option): the
  relative-rounds option is taken because it keeps the reset meaning the same
  for every loop.
- The e2e and ci loops: they already count `stored + 1` and the wake already
  works for them.
- Rounds an implement session names: still never counted.
- A freshly spawned (not resumed) session that restarts its numbering at 1
  after rounds were counted: unchanged behaviour, separate issue if it bites.
- Changing the review prompt's round numbering.
