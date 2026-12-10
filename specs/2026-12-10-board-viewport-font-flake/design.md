# Board-viewport e2e: measure the header after the web font lands — Design

## Decisions

- **Settle once, right after the cards are attached, before any layout check** — every
  measurement in the test (page fit, row overflow, `headerTop`, `neighbourTop`) sees the same
  final layout; costs one font round trip earlier in the test, nothing else.
- **Wait for a usage progressbar by its name, not the first progressbar on the page** — the
  capacity meter's progressbar comes first in `BoardHeader` and renders with `/api/board`, so
  "first progressbar" would not wait for `/api/usage`; ties the test to the usage panel's
  accessible name (`<provider> <window> used`), which its unit tests already pin.
- **Keep the font hold from the reproduction commit** — every run exercises the late-font path
  that flaked in CI; the hold is released before measuring, so the test never depends on how
  fast Google answers.
- **`document.fonts.ready` as the font signal** — resolves on load or on failure, so an
  unreachable Google keeps the fallback layout throughout and the test still passes; it only
  covers font loads already started, which is why the usage panel (the last text to render in
  the header) must be visible first.
- **No polling, retries or tolerance on the final assertions** — a polled assertion would
  compare a settled position against an unsettled `headerTop` and hide the race.
- **No product change** — the fallback-to-Plex reflow is ordinary `font-display: swap`.

Red-team: the change has no data model, no persistence, no concurrency outside the page's own
load order; nothing to attack beyond the two load races above, both handled by the settle step.

## Data model

None.

| Table | Field | Constraint | Why |
|---|---|---|---|
| — | — | — | No data model change. |

## Identities

None.

## Seams

- `frontend/e2e/board-viewport.spec.ts`, test "desktop board fits the viewport; columns scroll on
  their own" (existing), run with
  `pnpm exec playwright test e2e/board-viewport.spec.ts --project=chromium` from `frontend/`
  after `pnpm build`, against the fake API of `playwright.config.ts`. Ticket 01.
