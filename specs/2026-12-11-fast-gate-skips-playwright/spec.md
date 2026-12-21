# make fast skips Playwright e2e tests — Spec

## Requirements

1. `scripts/fast_gate.py` never invokes `pnpm exec playwright` for any selection.
2. `scripts/fast_gate.py` never invokes `pnpm build`: the build exists only to serve Playwright.
3. A selected `frontend/e2e/*.spec.ts` file is not an error: it is skipped and the gate prints a `fast gate: skipping ...` line naming the file and saying Playwright runs in `make gate`/CI, in the same style as the existing fixture skip line.
4. A selection holding only e2e specs behaves like an empty selection: lint and typecheck run, and the gate reports that no tests were selected (exit 0).
5. Selection validation is unchanged: a missing e2e file, an absolute path or a `..` path still fails with the existing error; a node ID (`::`) on an e2e file is still rejected as an invalid pytest node ID.
6. Pytest and vitest selections run exactly as before, in the same order, when mixed with e2e specs.
7. The README paragraph describing `make fast` states that Playwright e2e specs are skipped and run only by `make gate` and CI.

## Scenarios

### Scenario: e2e spec alone is skipped
- **Given** `frontend/e2e/a.spec.ts` exists and is the only selection
- **When** the fast gate runs
- **Then** exit code is 0, the only checks run are `pnpm lint` and `pnpm typecheck`, no `pnpm build` and no `playwright` call is made, stdout contains `skipping` and `frontend/e2e/a.spec.ts`, and stdout contains "no tests selected"

### Scenario: mixed selection runs pytest and vitest, skips e2e
- **Given** `tests/test_alpha.py`, `frontend/src/a.test.ts` and `frontend/e2e/a.spec.ts` exist and are all selected
- **When** the fast gate runs
- **Then** the calls are, in order: lint, typecheck, `pytest -q tests/test_alpha.py`, vitest with `["src/a.test.ts"]`; nothing else is called and stdout names the skipped e2e file

### Scenario: several e2e specs are all skipped
- **Given** `frontend/e2e/a.spec.ts` and `frontend/e2e/b.spec.ts` are selected with `tests/test_a.py`
- **When** the fast gate runs
- **Then** only pytest for `tests/test_a.py` runs after lint and typecheck, and both e2e files are named as skipped

### Scenario: invalid e2e selections still fail
- **Given** `frontend/e2e/missing.spec.ts` does not exist
- **When** the fast gate runs with it selected
- **Then** exit code is non-zero with the existing "missing file" error and no check runs
- **And** selecting `frontend/e2e/a.spec.ts::node` for an existing file exits non-zero with the invalid node ID error

### Scenario: failures of the remaining checks still fail the gate
- **Given** a mixed selection of pytest, vitest and e2e files
- **When** `pnpm lint`, `pnpm typecheck`, pytest or vitest fails
- **Then** the gate exits non-zero at that call (the `pnpm build` and `playwright` failure cases no longer exist)

### Scenario: README documents the skip
- **Given** the README paragraph describing `make fast`
- **When** a reader looks up what `make fast` does with Playwright e2e specs
- **Then** the paragraph says e2e specs are skipped and run only by `make gate` and CI

## Out of scope

`make gate`, CI, `pnpm test:e2e` and any opt-in to run Playwright from `make fast`. The tests in `tests/test_fast_gate.py` that expect `pnpm build` and `playwright` calls are replaced by the scenarios above.
