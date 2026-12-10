# Board-viewport e2e: measure the header after the web font lands

## Why

`frontend/e2e/board-viewport.spec.ts` ("desktop board fits the viewport;
columns scroll on their own") failed on main's CI (run 42299649571, merge of
#278) with `expect(header.y).toBe(headerTop)`: expected 409.96875, received
340.8125. A failure on main skips deploy-pin, so the flake blocks deploys until
someone reruns the job.

Root cause, confirmed by measurement: the console loads IBM Plex Sans from
Google Fonts (`frontend/index.html`, `display=swap`). The test reads
`headerTop` as soon as the cards are attached; when the font has not arrived
yet, the page is laid out in the fallback font. The fallback is wider, so the
board header's usage panel (`UsagePanel`, `flex-1 basis-[340px]`, provider
groups `basis-[300px]` in a wrapping row) is too narrow for its two provider
groups side by side and stacks them, which makes the header 69 px taller. When
the font swaps in mid-test the groups sit side by side again, everything below
moves up 69 px, and the later read differs. Holding the font request
reproduces the exact CI numbers: header at 409.96875 in the fallback font,
340.8125 once Plex applies. Whether the font lands before or after the first
read depends on how fast Google answers in CI, hence the flake. The test has
the same race with `/api/usage`: until the usage panel renders, the header is
about 120 px shorter (measured 20 px, then 140 px tall).

The issue's guess ("read before layout has settled after scrolling") is close:
the layout is unsettled, but because of the font and the usage panel, not the
scroll. Polling the final assertion with `toPass` would hide the bug instead of
fixing it: it would compare a settled position to an unsettled `headerTop`.

## For whom

The operator, whose deploys stall on a red main; and every session whose PR
CI runs this spec.

## Goal

The board-viewport test reads the header and neighbour positions only on a
settled page (usage panel rendered, web font applied), and passes every time,
including when the web font arrives after the cards.

## Non-goals

- Self-hosting the font or dropping Google Fonts from the console.
- Changing the board header, usage panel or any product code: the fallback to
  Plex reflow on a slow font is the browser's ordinary `font-display: swap`.
- Auditing the other e2e specs that read `boundingBox()`. They compare
  elements at one moment, not one element across time, so a late font does not
  break them the same way.
- Polling or retrying the final assertions (`toPass`, `expect.poll`).
