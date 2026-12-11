# Board item lookup matches repository and number

## Why

Since #233 one project can have several member repositories that share one
board, so the board can hold two issues with the same number: `o/a#7` and
`o/b#7`. Two lookups still find a board item by **issue number alone**:

- `GitHubClient._item_id` (`dispatcher/github.py`) returns the first item
  whose `number` equals the issue. It ignores `Item.repository`, although
  `board.fetch_items` already reads `repository { nameWithOwner }` for every
  visible issue. `set_status` and `set_boost` take their item id from it, so
  `claim`, `release` and `cancel` (all through `set_status`) and `set_boost`
  edit the card of whichever member's #7 the board lists first.
- `board.join` (`dispatcher/board.py`), which `board.read` uses for the
  triage sweep, builds `{item.number: item}` over every item on the board,
  whatever its repository; the last item with that number wins. The sweep of
  `o/a` then scores, reads and repairs `o/b#7`'s card as if it were `o/a#7`.

The newer joins (`board.join_issue`, `board.cards`, `ranking`) already key on
`(lowercased repository, number)`; these two were left behind.

Reproduction: board with `jesdi/other#7` (item `OTHER7`) listed before
`jesdi/portfolio_eval#7` (item `OURS7`). Claiming `portfolio_eval#7` runs
`gh project item-edit --id OTHER7`: the other repository's card goes to In
progress while `portfolio_eval#7` gets the task and the pickup comment. The
committed tests `test_claim_moves_this_repositorys_card_when_another_member_shares_the_number`
(`tests/test_github.py`) and
`test_read_joins_only_this_repositorys_card_when_another_member_shares_the_number`
(`tests/test_board.py`) reproduce both lookups; they are marked
`xfail(strict=True)` so the tree stays green until the fix lands.

## For whom

The operator running a multi-repository project on the box: claims, releases,
cancels, boosts and triage must touch the card of the issue they act on.

## Goal

Every board item lookup for an issue of repository R matches a visible item
on repository R **and** the number, so equal numbers in two member
repositories never select each other's card.

## Non-goals

- Hidden items (the project token cannot see a private repository's issue:
  no number, no repository) keep joining by title, as today. Two member
  repositories' hidden items with the same title on one board stay
  ambiguous; failing closed there would break claims on the live box, which
  relies on the title join (issue "Known remaining edge").
- No change to the GraphQL query: it already fetches `repository { nameWithOwner }`.
- No change to `board.cards`, `board.join_issue` or ranking, which already
  key on repository.
- Porting branch `feat/project-claims` (commit 6dc6385): that commit is not
  in this repository's history any more; the fix is written against the
  current code.
