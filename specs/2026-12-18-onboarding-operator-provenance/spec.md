# Onboarding console: operator provenance reads as a sentence — Spec

Fixes issue #267. The wording "Entered by you" is the issue's own example ("for example
\"Entered by you\""), adopted as the text; the committed reproduction test asserts it. The backend keeps sending `"you"` as the source of an operator-supplied value; the
console translates it at render time in the one shared renderer (`Source`,
`frontend/src/components/onboarding/InspectionFields.tsx`), so every caller — command fields,
the board field, service selection, and the proposal review — is fixed in one place.

## Requirements

1. **Operator source wording.** Wherever the onboarding console renders a provenance line whose
   source is the operator (`"you"`, whether set by the form locally or sent by the backend), it
   reads exactly `Entered by you`. No provenance line anywhere in the onboarding console reads
   a bare `you`. Covered surfaces: the Setup / Gate / Verification command fields of the form,
   the GitHub board field of the form, a hand-selected Compose service in the form, and the
   command rows of the proposal review.
2. **Typed board in proposal review.** In the proposal review, when the request's board is an
   existing board the operator typed (`request.board` has `owner` and `number`), the board's
   provenance line reads `Entered by you` — whether or not `inspection.repositories` holds any
   reports, and whatever board source those reports carry.
3. **Detected and empty sources unchanged.** A detected source still renders its text verbatim
   (e.g. `rule: .backlog/project-meta.json`, `draft: Makefile target gate`). When no source is
   known, the fallbacks stay as today: `Draft skipped` (inspection skipped), `Nothing found`
   (inspection complete), `Not inspected yet` (otherwise). In the review, a board the operator
   did not type (`request.board` null) keeps taking its source from the inspection reports.
4. **New board unchanged.** When the board is a new board (`{new: true}`), the review shows no
   provenance line for it and the form keeps its `New board: …, owned by …` line.
5. **Tests follow the wording.** The existing assertions that expect the bare text `you`
   (`frontend/e2e/onboarding-inspection.spec.ts`, the review's `you` check;
   `frontend/src/pages/__tests__/OnboardingPage.test.tsx`, the hand-selected service check)
   expect `Entered by you` instead, and the repository gate (`make gate`) passes, including
   the e2e suite in CI.

## Scenarios

### Scenario: reproduction — a typed gate command shows a bare "you" (R1)

- **Given** the operator is on `/onboarding/new` with no inspection
- **When** they type `make gate` into the Gate command field
- **Then** the line under that field reads `Entered by you`
- **And** no element in the page has the exact text `you`
- (On main this fails: the line reads `you`. Test: `frontend/e2e/onboarding-provenance.spec.ts`,
  first test.)

### Scenario: reproduction — a typed board shows "Not inspected yet" in review (R2)

- **Given** an onboarding `analytics` awaiting confirmation whose request board is
  `{owner: "example", number: 4}`, whose proposal board is the same, and whose
  `inspection.repositories` is empty
- **When** the operator opens `/onboarding/projects/analytics` and presses Review proposal
- **Then** under the board `example/4` the provenance line reads `Entered by you`
- **And** `Not inspected yet` does not appear under the board
- (On main this fails: the line reads `Not inspected yet`. Test:
  `frontend/e2e/onboarding-provenance.spec.ts`, second test.)

### Scenario: typed board with inspection reports in review (R1, R2)

- **Given** the same onboarding, but `inspection.repositories` holds one complete report whose
  `board` is `{value: {owner: "example", number: 4}, source: "you"}`
- **When** the operator opens the proposal review
- **Then** the board's provenance line reads `Entered by you`, not `you`

### Scenario: typed board wins over a stale detected board source in review (R2)

- **Given** an onboarding whose request board is `{owner: "example", number: 4}` and whose
  `inspection.repositories` holds one complete report whose `board` source is
  `rule: .backlog/project-meta.json` (a report from before the operator typed the board)
- **When** the operator opens the proposal review
- **Then** the board's provenance line reads `Entered by you`, not
  `rule: .backlog/project-meta.json`

### Scenario: typed board in the form (R1)

- **Given** the operator is on `/onboarding/new`
- **When** they type `example/4` into the GitHub board field
- **Then** the line under the board field reads `Entered by you`

### Scenario: hand-selected service (R1)

- **Given** an inspected onboarding whose report lists the Compose service `postgres`, not
  selected
- **When** the operator opens Edit details and checks `postgres`
- **Then** its provenance line reads `Entered by you`

### Scenario: backend-sent operator source on a review command row (R1)

- **Given** an onboarding in review whose inspection report has
  `fields.gate_cmd = {value: "make gate-ci", source: "you"}`
- **When** the operator opens the proposal review
- **Then** under the Gate row `make gate-ci` the provenance line reads `Entered by you`
- (This is the existing `onboarding-inspection.spec.ts` flow with its assertion updated, R5.)

### Scenario: detected sources keep their text (R3)

- **Given** an inspected onboarding whose report has `gate_cmd` source
  `draft: Makefile target gate` and board source `rule: .backlog/project-meta.json`, and whose
  request board is `null`
- **When** the operator opens Edit details, then the proposal review
- **Then** the Gate field shows `draft: Makefile target gate`
- **And** the review's board line shows `rule: .backlog/project-meta.json`

### Scenario: fallbacks unchanged when nothing was supplied (R3)

- **Given** an onboarding with no inspection reports, request board `null`, and no command
  typed
- **When** the operator opens the proposal review
- **Then** the board line and each command row read `Not inspected yet`
- **And** with every report `skipped` they read `Draft skipped`; with every report `complete`
  and nothing found they read `Nothing found` (the existing unit tests for these keep passing)

### Scenario: new board shows no provenance (R4)

- **Given** an onboarding whose request and proposal board is a new board titled
  `analytics Backlog`
- **When** the operator opens the proposal review
- **Then** it shows `New board: analytics Backlog` with no `Entered by you`,
  `Not inspected yet` or other provenance line under it
- **And** on `/onboarding/new` with Create a new board checked for project `analytics`, the form
  shows `New board: analytics Backlog, owned by the first repository’s owner.` and no
  provenance line under the board field

### Scenario: gate green (R5)

- **Given** the fix and the updated assertions
- **When** `make gate` runs, and CI runs the Playwright suite
- **Then** both pass, including `onboarding-provenance.spec.ts` and
  `onboarding-inspection.spec.ts` on the chromium and pixel-7 projects

## Out of scope

- The backend wire value `"you"` and every API shape stay as they are.
- Rewording `rule: …` / `draft: …` sources and the empty fallbacks.
- Review command rows when inspection reports are missing (only the board is in the issue).
- The new-board line.

## Notes for the plan

- This box runs no browser: Playwright cannot run locally (missing headless shell); the e2e
  tests run in CI (`.github/workflows/ci.yml`). Cover the same behaviour with Vitest in
  `OnboardingPage.test.tsx` so the gate exercises it locally.
