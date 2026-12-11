# Board item lookup matches repository and number — Design

## Decisions

- **`_item_id` matches a visible item on repository and number** (repository compared
  lowercased, as `board.cards` does) — one extra comparison per item; no new query, since
  `_ITEMS_QUERY` already reads `repository { nameWithOwner }`.
- **The hidden-item title fallback stays as it is**, and a visible item of another repository
  never short-circuits it — two members' hidden items with one title stay ambiguous (issue
  "Known remaining edge"; failing closed would break claims on the live box).
- **`board.read` drops other repositories' visible items before `board.join`**; `join` keeps its
  signature and its repository-agnostic contract — `read` is `join`'s only production caller, and
  the existing `join` unit tests (title join, shared title) keep testing the same thing.
- **Test fixtures carry the repository** (`tests/test_github.py::_board`,
  `tests/test_board.py::_node`) rather than the match tolerating an empty repository on a visible
  item — a visible item always has `nameWithOwner`, so tolerating `""` would only hide a fixture gap.
- **Two independent tickets, one per lookup** — they touch different files and seams, so they can
  run in parallel; neither needs a prefactor.

## Data model

No persisted state changes. The board item (`board.Item`) already carries `number` and
`repository`; nothing is added to it or to the GraphQL query.

| Table | Field | Constraint | Why |
|---|---|---|---|
| None | — | — | In-memory lookups only. |

## Identities

The board item key widens from issue number to (lowercased repository, number).

- `GitHubClient._item_id` visible-item match (feeds `set_status`, `set_boost`, so `claim`,
  `release`, `cancel`) — covered by 01.
- `board.join` → `Board.items` as built by `board.read` (feeds `untriaged`, `off_board`, `view`,
  `score`, `repair`) — covered by 02.
- `board.cards`, `board.join_issue`, ranking (`rank_rows`) — out of scope: already keyed on
  (lowercased repository, number).
- Hidden-item title join in both lookups — out of scope: no repository to key on (non-goal).
- Dry-run log lines (`set_status #7 -> ...`) — out of scope: text only, never a lookup key.

## Seams

- `dispatcher.github.GitHubClient` — `_item_id(repository, issue)`, `claim`, `release`, `cancel`,
  `set_boost`, driven with `dispatcher.github._run` faked (existing seam of `tests/test_github.py`).
- `dispatcher.board.read(repo, owner, number, run=...)` and the returned `Board`'s `items`,
  `untriaged`, `off_board`, `view`, `score`, `repair`, driven with a fake `run`
  (existing seam of `tests/test_board.py::_read`).
