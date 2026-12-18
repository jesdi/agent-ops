# Onboarding console: operator provenance reads as a sentence — Design

## Decisions

- **Translate the operator source in the one renderer, `Source`** — every caller (form command
  fields, board field, hand-selected service, review rows) is fixed at once; the tradeoff is that
  the wire value `"you"` stays a magic string the console knows about, which the non-goals accept.
- **Keep `"you"` as the value callers pass** — the form's local `'you'` and the backend's `"you"`
  stay identical, so no caller changes for R1; only the rendered text changes.
- **The review takes a typed board's provenance from the request, not the inspection** — the
  request (`request.board` with `owner`/`number`) is the operator's own entry and exists even when
  `inspection.repositories` is empty or stale; a board the operator did not type
  (`request.board` null) keeps the inspection lookup unchanged.
- **The review's new-board guard stays on `proposal.board`** — R4 is unchanged behaviour; a
  request/proposal disagreement on "new" is not a case this issue raises.
- **Read the request from the review's frozen `snapshot`, not `current`** — the whole review
  already renders from the snapshot it was opened on; mixing in `current` would show a board
  line that disagrees with the proposal above it.
- **Vitest in `OnboardingPage.test.tsx` mirrors the e2e scenarios** — the box cannot run
  Playwright, so the local gate must exercise the same behaviour; CI runs the e2e suite.

## Data model

None. Presentation only; no table, field or API shape changes.

| Table | Field | Constraint | Why |
|---|---|---|---|
| — | — | — | No persisted data changes. |

## Identities

None.

## Seams

- **Onboarding pages rendered with mocked API** — existing:
  `frontend/src/pages/__tests__/OnboardingPage.test.tsx` (Vitest + MSW, `renderDetail()` and the
  new-onboarding render), driving `/onboarding/new` and `/onboarding/projects/<name>` (Edit
  details, Review proposal). Runs in `make gate`.
- **Playwright e2e with routed API** — existing: `frontend/e2e/onboarding-provenance.spec.ts`
  (reproduction, committed) and `frontend/e2e/onboarding-inspection.spec.ts`. Runs in CI only.
