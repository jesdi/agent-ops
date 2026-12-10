# Board-viewport e2e: measure the header after the web font lands — Spec

The only file this change touches is `frontend/e2e/board-viewport.spec.ts`.
The reproduction is already committed on this branch (commit "test: reproduce
the board-viewport header flake with a late web font (#279)"): the test now
routes `https://fonts.gstatic.com/**` and holds every font response until
`releaseFont()` is called; it calls `releaseFont()` right after reading
`headerTop` and `neighbourTop`, then awaits `document.fonts.ready`. It fails
deterministically with the CI numbers (expected 409.96875, received 340.8125).
The fix moves where the test waits; no product code changes.

## Requirements

1. The test keeps the late-font hold: the font response from
   `fonts.gstatic.com` is held until the cards (`ghost-239` in Queued) are
   attached, so every run exercises a font that lands after the board data.
2. Right after the cards are attached, and before any layout check or the
   reads of `headerTop` and `neighbourTop`, the test waits until the usage
   panel is rendered (a usage `progressbar`, named `<provider> <window> used`,
   is visible; the capacity meter's `progressbar` comes first in the header and
   renders with the board, so it does not count), releases the font, and
   awaits `document.fonts.ready`. Nothing that changes layout is still pending
   when it measures.
3. The final assertions stay exact and unpolled: header `y` equals
   `headerTop`, neighbour `y` equals `neighbourTop`, and `window.scrollY` is 0
   after the Queued body scrolls to its end. No `toPass`, `expect.poll` or
   tolerance is added.
4. The rest of the test is unchanged: no page scroll, the row overflows
   sideways with its scrollbar on screen, Queued overflows and scrolls on its
   own, `ghost-239` moves into the viewport and the header stays in it. The
   test still skips on the phone project.
5. The test passes 20 out of 20 runs on the `chromium` project
   (`pnpm exec playwright test e2e/board-viewport.spec.ts --project=chromium
   --repeat-each=20` from `frontend/`, after `pnpm build`), and the repository
   gate (`make gate`) stays green.

## Scenarios

### Scenario: the web font lands after the cards (the reproduction)

- **Given** the long board from `routeLongBoard` (40 ghosts in Queued) at
  the Desktop Chrome viewport of 1280×720, and the IBM Plex Sans response
  from `fonts.gstatic.com` held
- **When** `ghost-239` is attached, a usage progressbar (not the capacity
  meter's) is visible, the font is released and `document.fonts.ready` resolves, the
  test reads the Queued header `y` (`headerTop`) and the first In progress
  card `y` (`neighbourTop`), then scrolls the Queued body to its end
- **Then** the Queued header `y` still equals `headerTop` exactly (340.8125
  on CI's fonts, the Plex layout, not the fallback's 409.96875), the
  neighbour `y` equals `neighbourTop`, and `window.scrollY` is 0
- **Before the fix** the test reads `headerTop` while the font is held
  (409.96875) and fails once Plex applies (340.8125), every run

### Scenario: the font never arrives

- **Given** the same board, and the font request fails instead of being held
  (Google unreachable from the runner)
- **When** the test runs as in the first scenario
- **Then** `document.fonts.ready` resolves once the load has failed, the page
  stays in the fallback font throughout, `headerTop` is read in that layout,
  and the header and neighbour positions after the scroll equal it exactly

### Scenario: the usage answer lands after the cards

- **Given** the same board, with `/api/usage` answering after `/api/board`
  (the board header is about 20 px tall without the usage panel, about
  140 px with it)
- **When** the test reaches the point where it reads `headerTop`
- **Then** it has first waited for a usage progressbar, so
  `headerTop` is read with the panel in place and the position after the
  scroll equals it

### Scenario: repeated runs on CI's shape

- **Given** a fresh `pnpm build` and the fake API from `playwright.config.ts`
- **When** the spec runs with `--project=chromium --repeat-each=20`
- **Then** 20 of 20 runs pass, and the `pixel-7` project still skips the test

### Scenario: the column still scrolls on its own

- **Given** the settled board of the first scenario
- **When** the test checks the layout before scrolling
- **Then** `document.documentElement.scrollHeight` is at most 720 and
  `scrollWidth` at most 1280, `board-row` overflows sideways with its bottom
  edge on screen, `scroll-queued` overflows vertically, and `ghost-239` is
  out of the viewport until the Queued body scrolls to its end

## Out of scope

- Self-hosting the font, or any change to `index.html`, `UsagePanel`,
  `BoardHeader` or other product code.
- The other e2e specs that read `boundingBox()`.
- Retrying or polling the final assertions.
