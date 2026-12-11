# make fast skips Playwright e2e tests

## Why

`make fast` is the per-ticket candidate check: frontend lint and types plus only the tests a ticket names. Today `scripts/fast_gate.py` routes a selected `frontend/e2e/*.spec.ts` file to Playwright, after a full `pnpm build`. Browser e2e is slow and needs a browser, which defeats the purpose of a fast gate. The full `make gate` and CI remain the place where e2e runs.

## For whom

The implement sessions and operators who run `make fast` after each ticket.

## Goal

`make fast` never builds the frontend for, nor runs, Playwright. A selected e2e spec is skipped with a visible message, the way fixture and support files already are.

## Non-goals

- No change to `make gate`, `make test`, CI, or `pnpm test:e2e`.
- No new flag or env var to opt back into Playwright from `make fast`.
- No change to how pytest and vitest selections run.
