# Board item lookup matches repository and number — Spec

Issue #234. Root cause in `proposal.md`. The reproduction is the two tests
named there, committed first as `xfail(strict=True)`; the fix removes both
markers and they pass.

Terms: a **visible item** is a board item whose linked issue the project
token can read (`Item.number` is set, `Item.repository` is `owner/name`). A
**hidden item** has `Item.number is None` (private repository). A **member**
is a repository of the project (`Repository.repo`, `owner/name`). Repository
names compare **case-insensitively** (GitHub's `nameWithOwner` may differ in
case from the config), as `board.cards` already does.

## Requirements

1. **Item id by repository and number.** `GitHubClient._item_id(repository, issue)`
   returns the id of the visible item whose repository equals
   `repository.repo` (case-insensitively) and whose number equals `issue`. A
   visible item of another repository with the same number is never returned,
   whatever its position on the board.
2. **Every writer goes through it.** `claim`, `release`, `cancel` (via
   `set_status`) and `set_boost` edit only the item of Requirement 1: the
   `gh project item-edit --id` they run carries that item's id.
3. **Hidden fallback unchanged.** When no visible item matches Requirement 1,
   `_item_id` keeps today's title join: the issue title read with the stored
   repo auth, matched against hidden items only; exactly one match returns
   it, zero or several raise `LookupError` naming the issue, the project and
   the match count. A visible item of another repository whose number
   equals `issue` neither satisfies the lookup nor stops the fallback.
4. **Triage join by repository.** `board.read(repo, ...)` joins
   `Board.items` (issue number -> item) only from visible items whose
   repository equals `repo` (case-insensitively), plus hidden items joined
   by title against `repo`'s issue rows as today (a title two of `repo`'s
   issues share, or two hidden items share, joins nothing). A visible item of
   another member never appears in `Board.items`, so `untriaged`,
   `off_board`, `view`, `score` and `repair` never read or write it.
5. **Single-repository boards behave as before.** On a board whose visible
   items all belong to `repo`, `_item_id` and `board.read` return the same
   items as today.
6. **Test fixtures carry the repository.** Test helpers that build visible
   board items (`tests/test_github.py::_board`, `tests/test_board.py::_node`,
   and any other the gate shows) give each visible item the repository the
   test reads, so existing tests keep passing against the stricter match and
   still test what they tested.

## Scenarios

### Scenario: claim moves this repository's card, not another member's (reproduction)

- **Given** a board listing item `OTHER7` (visible, `jesdi/other#7`, Ready)
  before item `OURS7` (visible, `jesdi/portfolio_eval#7`, Ready)
- **When** `GitHubClient().claim(portfolio_eval, Candidate(7, ...))` runs
- **Then** every `gh project item-edit` it runs has `--id OURS7`, and none
  names `OTHER7`
- *(test `test_claim_moves_this_repositorys_card_when_another_member_shares_the_number`,
  its xfail marker removed)*

### Scenario: triage reads and repairs only this repository's card (reproduction)

- **Given** a board with `A7` (visible, `o/a#7`, In progress) before `B7`
  (visible, `o/b#7`, Done), and `o/a`'s issue #7 CLOSED as COMPLETED
- **When** `board.read("o/a", "o", 1)` runs and then `repair()`
- **Then** `items[7].id == "A7"`, `repair()` returns
  `["#7 closed: board status -> Done"]`, and its one mutation names `i=A7`
- *(test `test_read_joins_only_this_repositorys_card_when_another_member_shares_the_number`,
  its xfail marker removed)*

### Scenario: the other member's card listed second is not picked either

- **Given** `OURS7` (`jesdi/portfolio_eval#7`) listed before `OTHER7` (`jesdi/other#7`)
- **When** `_item_id(other_repository, 7)` runs for the repository `jesdi/other`
- **Then** it returns `OTHER7`

### Scenario: release, cancel and boost use the same lookup

- **Given** the board of the first scenario
- **When** `release(portfolio_eval, 7, "x")`, `cancel(portfolio_eval, 7)`
  and `set_boost(portfolio_eval, 7, 1)` run
- **Then** each `item-edit` they run has `--id OURS7`

### Scenario: repository case differs from the config

- **Given** a board item `OURS7` whose `nameWithOwner` is `Jesdi/Portfolio_Eval`, number 7,
  and the config repo `jesdi/portfolio_eval`
- **When** `_item_id(portfolio_eval, 7)` runs, and `board.read("jesdi/portfolio_eval", ...)` reads that board
- **Then** `_item_id` returns `OURS7` and `Board.items[7].id == "OURS7"`

### Scenario: hidden item still joins by title when only another member's #7 is visible

- **Given** a board with `OTHER7` (visible, `jesdi/other#7`) and hidden item
  `H1` titled "Private task", and `portfolio_eval#7`'s title is "Private task"
- **When** `_item_id(portfolio_eval, 7)` runs
- **Then** it returns `H1` (the issue title was read with the stored auth, `env` None)

### Scenario: no match raises

- **Given** a board with only `OTHER7` (visible, `jesdi/other#7`) and no
  hidden item titled like `portfolio_eval#7`
- **When** `_item_id(portfolio_eval, 7)` runs
- **Then** it raises `LookupError` naming issue #7 and the project; `claim`
  runs no `item-edit`

### Scenario: ambiguous hidden titles still raise (boundary kept)

- **Given** hidden items `H7` and `H9` both titled "Dup", no visible item for
  `portfolio_eval#7`, and the issue's title "Dup"
- **When** `_item_id(portfolio_eval, 7)` runs
- **Then** it raises `LookupError` (existing test
  `test_item_id_title_join_ambiguous_duplicate_titles_raises` keeps passing)

### Scenario: triage of a repository with no card while another member's #7 has one

- **Given** a board whose only item is `B7` (visible, `o/b#7`, Ready), and
  `o/a`'s issue #7 OPEN
- **When** `board.read("o/a", "o", 1)` runs
- **Then** `off_board() == [7]`, `untriaged() == []`, `view(7) is None`, and
  `score(7, 3, 1, "infra")` raises `ValueError` without a mutation

### Scenario: triage title join for hidden items unchanged

- **Given** hidden item `I1` titled "Private task", `o/a`'s issues #9
  "Private task" and #10 "Other"
- **When** `board.read("o/a", ...)` joins them
- **Then** `items[9].id == "I1"` and 10 is not in `items` (as
  `test_join_uses_the_title_when_the_token_cannot_see_the_issue` and
  `test_join_skips_a_title_two_issues_share` assert today)

### Scenario: single-repository board unchanged

- **Given** a board whose visible items are all `jesdi/portfolio_eval`
  (#7 `ITEM7`, #8 `ITEM8`)
- **When** `_item_id(portfolio_eval, 8)` runs and `board.read` reads it
- **Then** `_item_id` returns `ITEM8` with one narrow board query and no
  `item-list` call, and `Board.items` maps 7 and 8 to `ITEM7` and `ITEM8`
  (the existing `_item_id` and `board.read` tests pass once their fixtures
  carry the repository, Requirement 6)

## Out of scope

- Two members' hidden items with the same title stay ambiguous (title join,
  Requirement 3/4); no fail-closed change.
- No GraphQL query change; `board.cards`, `board.join_issue` and ranking
  already key on repository.
