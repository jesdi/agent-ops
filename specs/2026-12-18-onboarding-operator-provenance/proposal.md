# Onboarding console: operator provenance reads as a sentence

## Why

The onboarding console shows, under each detected or entered value, where that value came from
(its provenance). Two places get it wrong when the operator supplied the value themselves
(issue #267, present on main):

1. **A bare "you".** The backend's wire value for an operator-supplied source is the string
   `"you"` (`dispatcher/repository_inspection.py`: `_command_value`, `selected_services`,
   `board_value`), and the form sets the same string locally for a value typed before the
   backend sees it (`OnboardingForm.tsx`: `CommandField`, the `selectionSource` of
   `RepositoryFacts`, the `source` of `BoardField`). The single renderer,
   `Source` in `frontend/src/components/onboarding/InspectionFields.tsx`, prints its `source`
   prop verbatim, so the operator sees a lone line reading `you` under the field hint. Root
   cause: `Source` has no wording for the operator source; it treats `"you"` like any other
   source text.
2. **"Not inspected yet" under a typed board.** The proposal review
   (`OnboardingDetail.tsx`, `ProposalReview`) derives the board's source only from
   `snapshot.inspection.repositories[*].board.source`. It never looks at the request, which
   records whether the operator typed the board (`request.board` = `{owner, number}`). When
   there are no inspection reports (`inspection.repositories` empty — e.g. a record whose
   request predates the `inspect` flag, or before the inspect step created its reports), the
   lookup yields nothing and `Source` falls back to `Not inspected yet`; when there are
   reports, it yields `"you"` and hits cause 1. Root cause: the review takes the board's
   provenance from the inspection only, although the operator's own entry is known from the
   request.

Reproduction: `frontend/e2e/onboarding-provenance.spec.ts` (committed first on this branch,
failing on main).

## For whom

The operator onboarding a project through the console (`/onboarding/new` and the proposal
review on `/onboarding/projects/<name>`).

## Goal

Every value the operator supplied shows "Entered by you" as its source, in the form and in the
proposal review, and never a bare `you` or `Not inspected yet`.

## Non-goals

- Changing the backend's wire value `"you"` or any API shape; the fix is presentation only.
- Rewording detected sources (`rule: …`, `draft: …`) or the empty fallbacks
  (`Nothing found`, `Draft skipped`, `Not inspected yet` when nothing was supplied).
- Deriving command provenance in the review from the request when inspection reports are
  missing (the issue names only the board there).
- Any change to the new-board line (`New board: …, owned by …`).
