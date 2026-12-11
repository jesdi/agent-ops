# make fast skips Playwright e2e tests — Design

## Decisions

- Skip at selection time in `selected_tests`, next to the fixture skip: the e2e file is validated first (missing, absolute, `..`, `::` rejections stay as they are), then skipped with its own message. Tradeoff: the `playwright` runner key stays in `test_runner` so a `::` on an e2e file is still rejected as an invalid pytest node ID, instead of being treated as a fixture.
- Drop the `playwright` bucket from the selection dict and its branch (and the `pnpm build`) from `check`. Tradeoff: none; the code is deleted, not guarded, so nothing can run it by accident.
- Skip line: `fast gate: skipping Playwright e2e spec <path>; it runs in make gate/CI`. Same prefix as the fixture line so a reader greps one pattern.
- The "no tests selected" message needs no change: an e2e-only selection leaves every bucket empty.
- Red-team: no data model, no key widened. The one failure mode is silent loss of e2e coverage in a ticket loop; the skip line names each file and `make gate`/CI still run e2e.

## Data model

None.

## Identities

None.

## Seams

- `python scripts/fast_gate.py <selection...>` run against a stubbed `pnpm`/`uv` (the existing `gate` fixture in `tests/test_fast_gate.py`): existing.
