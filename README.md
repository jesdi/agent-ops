# agent-ops

**Your backlog gets worked while you sleep. You review from your phone.**

agent-ops turns a small dedicated VPS into an autonomous engineering box: a
dispatcher drains your GitHub-hosted backlog by running sandboxed Claude Code
sessions around the clock, spending your subscription's tokens *deliberately*
instead of letting them expire, and reporting back over Telegram and a mobile
web console. Your PC stays off.

## Why

If you develop with Claude Code on a subscription plan, you have two standing
inefficiencies:

- **Your nights are idle.** The agent only works while you're at the keyboard,
  so 12+ hours a day of potential throughput is simply lost.
- **Your token windows go to waste.** Usage you don't spend before the window
  resets is gone. Unused capacity at the end of a window is a sunk cost.

agent-ops closes both gaps:

- **Asynchronous overnight work.** File tasks into the backlog during the day;
  the box specs, plans, and implements them through the night, each stage in a
  fresh sandboxed session, ending in a CI-gated PR waiting for your morning
  review.
- **Pace-aware spawning.** Before every spawn the dispatcher reads each
  provider's usage windows — the 5-hour session, the week, and any
  per-model week such as Fable's — and admits a model only while every
  window it draws on has headroom. The session window keeps its ceiling
  (relaxed when the reset is close). The weekly windows follow a spending
  schedule that counts weekend hours at half weight, so the box holds back
  on Saturday and Sunday and spends the saved share Monday to Friday. A
  provider whose usage can't be read fails safe and spawns nothing. Which model runs is a **track**: triage picks one for the spec stage, the spec session picks one for the rest, and each track lists models per stage, so the box takes the one with headroom whose weekly quota most needs spending before its reset and keeps it for the whole stage (in implement: for one ticket; a ticket can name a pinned track of its own). A session-bound provider's entries go first, and a priority mode set in the console (`auto` or a provider) replaces this order (see CONTEXT.md).
- **24-hour access from your phone, PC off.** The box is reachable over
  Tailscale only. The web console and Telegram bot are always on — you can
  check progress, answer an agent's question, or approve a plan from anywhere.
- **A board that answers "what needs me?" at a glance.** The board is two
  zones. **Needs you** comes first — Needs review, PR review, Parked, Failed,
  Stalled on budget — and everything in the pipeline zone (Queued, In
  progress, Awaiting CI, Resuming, Done, Wont do) is the box's problem.
  Queued shows the ranked, not-yet-claimed issues as ghost cards behind the
  claimed ones. Empty columns collapse into a strip of zero-count chips, so
  "no failures" is visible rather than missing. On a phone the board shows
  one column at a time through tabs. Capacity and a usage panel sit above
  the board so you always know how hard the box is working: every provider's
  windows with their headroom, and one gate saying whether the box would
  spawn its default model right now.

## How it works

The guiding rule: **GitHub is the state store; the box is the compute.** There
is no CI→VPS RPC. The deployment repository selects the application revision
and configuration that the box pulls.

```mermaid
flowchart LR
    subgraph github["GitHub — state store"]
        board["Backlog<br/>(issues + project board)"]
        repos["Project repos<br/>(branches, PRs, CI)"]
        main["agent-ops main"]
    end

    subgraph box["The box — compute (VPS, Tailscale-only)"]
        dispatcher["Dispatcher"]
        session["Sessions<br/>(podman + herdr, one per task)"]
        console["Web console"]
        telegram["Telegram bot"]
        updater["Updater timer"]
    end

    phone(["Your phone"])

    dispatcher -- "poll & rank" --> board
    dispatcher -- "spawn / park / resume" --> session
    session -- "branches, PRs" --> repos
    updater -- "git pull --ff-only (~1 min)" --> main
    phone <--> console
    phone <--> telegram
    console --> dispatcher
    telegram --> dispatcher
```

```mermaid
flowchart LR
    queued["Queued"] --> gate{"Usage (pace) &<br/>capacity gate"}
    gate --> spec["Spec stage<br/>(proposal, spec)"]
    gate -. "Sentry bug, not yet reproduced" .-> reproduce["Reproduce stage<br/>(read-only)"]
    reproduce -- reproduced --> spec
    reproduce -- "not-reproduced: closed, Wont do" --> wont(["Done, not planned"])
    wont -. "reopen, remove label, Ready + auto" .-> gate
    spec --> plan["Plan stage<br/>(design, tickets)"]
    plan --> review{"Plan review gate<br/>(from your phone)"}
    plan -- "gate skip" --> implement
    review -- feedback --> plan
    review -- approved --> implement["Implement<br/>(one session, every ticket)"]
    implement -- every ticket merged --> codereview["Review stage<br/>(review, ADRs, only spec.md stays,<br/>rebase, gates, PR)"]
    codereview --> pr["PR open"]
    pr -- "CI green, you merge" --> done(["Merged"])

    spec -. "needs input" .-> parked["Parked<br/>(slot freed)"]
    plan -. "needs input" .-> parked
    implement -. "needs input" .-> parked
    codereview -. "needs input / cap hit" .-> parked
    parked -. "your reply / CI event" .-> queued
```

- **Dispatcher** (`dispatcher/`) — polls the backlog, ranks it, selects the
  next task within usage headroom and capacity limits, provisions a git worktree, and
  launches a Claude Code session for it. Capacity is box-wide: work already in
  flight runs first, then each free unit goes to the repository with the fewest
  active tasks.
- **Staged pipeline** — each task moves through **spec → plan → implement (one session works every ticket) → review** (a claimed bug filed from Sentry that is not yet labelled `reproduced` or `not-reproduced` starts in a read-only **reproduce** stage instead of spec),
  each stage a fresh session whose only input is the previous stage's committed
  artifact. The plan stage pauses at one human review gate, where you read
  the spec and the plan, before implementation spends real tokens on them. The dispatcher skips that gate
  only for a task on a track with `plan_review: false` whose spec and plan
  sessions asked no questionnaire and whose plan has no open question. An
  `untracked:` default that names such a track makes every unlabelled task
  gate-free.
- **Bounded loops** — review fixes, end-to-end fixes and CI fixes on an open
  PR each have a configured cap; hitting it parks the task and pings you, it
  never fails the task. The implement session's own fix loops are bounded by
  the `implement-spec` skill, not by the dispatcher.
- **Skills per stage** — spec: `to-openspec` stage 1 (`proposal.md`,
  `spec.md`), with `to-questionnaire` and `prototype` when a decision is
  open. Plan: checks stage 1, then `to-openspec` stage 2 (`design.md`,
  tickets). Implement: `implement-spec`. Review: `review-diff`, then the
  session moves the why and the decisions into the PR description, ADRs
  (`docs/adr/`) and `CONTEXT.md`, and removes `proposal.md` and `design.md`.
  Main keeps only `spec.md` of a change: `specs/` is a change log, the code
  and `CONTEXT.md` are the present state.
  The review page (`review-page` skill) is the gate surface: the questionnaire
  in spec, the plan review in plan. The operator's answers land in
  `.agent/review-answers.json`, the one record that the plan, implement and
  review sessions read. A fresh box needs `to-questionnaire` installed.
- **Sessions** run in rootless Podman containers (the `agent-ops-session`
  image: Node + Claude Code CLI, git, gh, Python/pipenv, pnpm), one per task,
  each in a tab of the box's [herdr](https://herdr.dev) server — the agent-aware multiplexer that gives the dispatcher the agent's real lifecycle (`working` / `idle` / `blocked`) instead of screen-activity heuristics, plus TTY persistence and reply injection. Sessions are
  disposable; state lives in artifacts and the persistent claude-home.
- **Park / resume** — when a session needs human input or is waiting on a CI
  run, the dispatcher stops the container, frees the slot, and resumes via
  `claude --continue <message>` when the wake event fires (a reply from you or
  CI completion). Woken tasks jump to the head of the queue — a paused agent
  never blocks a slot, and your answer never waits in line.
- **Deployment separation** — application code lives here; the operator's
  infrastructure repository owns systemd units, provisioning, session images,
  credentials integration, and the selected application revision.

### Nightly backlog triage

An `agent-ops-triage.timer` fires at 04:00 Europe/Madrid and enqueues a triage
request; the dispatcher runs it in a real capacity slot (skipping the night if
no slot frees within 2 h). Per repo, a **read-only** session reads two sets of
issues and records decisions to a file: the issues touched since that repo's
cursor, and the open issues nobody has scored yet (however old). Deterministic
Python is the only GitHub write path:

- `dispatcher/triage_apply.py` applies labels and author questions. Closes are
  never executed — only suggested in the single Telegram report that closes
  the sweep.
- `dispatcher/board.py` prioritizes. For an unscored issue it writes Impact,
  Effort, Score (impact ÷ effort) and Area, and sets `Status: Ready` — so an
  issue the sweep also labels `auto` becomes claimable the same night, with no
  person in between. A score a person set is shown to the session but never
  overwritten. It also repairs stale cards (a closed issue still showing an
  open status becomes Done or Wont do), without a session.

Scoring needs the project's board to have the fields Impact, Effort, Score
and Area, and Status with a Ready option, and the sweep to have
`GH_PROJECT_TOKEN`. Field and option ids are read by name from the live board,
once per project per process; a name the board lacks fails that repo's write
with an error naming the project, field and option. A repo gets labels only
on a night the board cannot be read. An open issue that is not
on the board cannot be scored; the report names it (enable the board's
"Auto-add to project" workflow).

Board reads use a narrow GraphQL query (about 1 rate-limit point per 100
items). Never reintroduce `gh project item-list` on a hot path: it costs on
the order of 100 of the 5000 points GitHub allows per user per hour.

**Prerequisite — once per triaged repo, before its first sweep.** Triage
records `auto` (routine enough to automate) or `human-required` (needs heavy
human interaction) on the issues it judges, and a label that does not exist in
the repo's inventory is rejected rather than created — the sweep never mutates
label taxonomy. Create them up front, or the first sweep's report is a wall of
`unknown label(s) ['auto']` rejections and nothing gets labeled:

```bash
gh label create auto --repo OWNER/REPO \
  --description "Routine enough for an agent to take unattended" --force
gh label create human-required --repo OWNER/REPO \
  --description "Needs heavy human interaction; not agent-ready" --force
```

### Sentry intake

The intake judges the for-review issues of every project with a `sentry:` block
in a headless Claude session, files or archives them, and sends one Telegram
report per project. `agent-ops-sentry.timer` runs `--sentry`, which queues
`<state_dir>/sentry-request.json`. A dispatcher pass then opens a herdr tab
`sentry` that runs `--sentry-run`, once a capacity unit is free and the usage
gate admits an Anthropic model. A queued request pauses new claims, a running
intake holds one unit, and a request not started within 2 h is dropped and
reported. The console's Services page pauses, resumes, schedules and runs it
(Run now on a pending or running intake queues nothing, and says so only in the
service's log).

What a deployment (agent-ops-infra) provides:

- **Session image:** Node >= 22.15 and `@sentry/mcp-server` 0.51.0, installed so
  that `sentry-mcp` is on `PATH`. Nothing is downloaded at run time.
- **Secrets**, as `.cred` files like the App's: `SENTRY_READ_TOKEN` (`org:read
  project:read event:read`) and `SENTRY_WRITE_TOKEN` (`event:write`, never given
  to the session), from two Sentry internal integrations, plus the GitHub App
  and Telegram secrets. The App must reach every mapped repository.
- **Models:** only the Anthropic entries of the global `models.triage`.
- **Units:** `agent-ops-sentry.service` (oneshot: the dispatcher with
  `--sentry`, configured like `agent-ops-triage.service`) and
  `agent-ops-sentry.timer`. The runner takes no credential from the unit or the
  tab: it decrypts the `.cred` files above (`GITHUB_APP_ID`,
  `GITHUB_APP_PRIVATE_KEY`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` and both
  Sentry tokens) itself. An entry in `secrets.tpl` alone is not known to be
  enough.
- **`services.yaml`:** a `sentry` entry, paused at first:

  ```yaml
  sentry:
    name: Sentry intake
    description: Judges the new Sentry issues.
    schedule: {daily: "05:00", tz: Europe/Madrid}
    paused: true
  ```

**Rollout.** Deploying either side alone fails: this release rejects a
`services.yaml` without `sentry`, and the previous release rejects one with it.
If the app goes first, the heartbeat's schedule (`_pass_schedule`) also falls
back to a 5-minute interval without saying so. `sync-services.sh` is not in this
repository, so check first whether it skips a mismatched config; otherwise
deploy both together with the timers stopped.

**Before the job is unpaused**, run these live checks on a throwaway Sentry
issue with the real tokens and image: list it, add a note (as the integration),
mark reviewed, archive it, and read it through the MCP under `dontAsk`. Check
that the MCP's feedback tool is refused. The API region of a non-US organization
is unverified too.

Each session's files stay in `<state_dir>/sentry-runs/`; the intake's records
are in `<state_dir>/sentry/`.

**Digest:** after queueing, `--sentry` sends one Telegram digest a UTC day of the issues
closed as not planned with `not-reproduced` that no earlier digest listed (repository,
number, title, link, Sentry permalink from the issue's marker). A quiet day sends
nothing; a failed read or send marks nothing delivered, so the next run retries.
Over 4,096 characters it goes as numbered messages. State: `<state_dir>/sentry/digest.json`.

## Two ways to drive it from your phone

**Web console** (`web/` + `frontend/`) — the board view above, plus per-task
pages with the stage timeline, the spec awaiting your approval, a persistent Artifacts section, and a read-only console (pane tail plus scrollable history, snapshot-backed once the session ends). To interact with a session, attach from a terminal: `herdr --remote box` on the desktop (herdr installed locally, same version as the box, `box` an SSH alias over the tailnet), or [Moshi](https://getmoshi.app) on a phone. Operating rule: attach to watch; reply through Telegram or the board — the dispatcher may park a session while you are typing in it. Reply to
a parked agent, park, kill, retry, or resume a task, and manage the queue —
including model-capacity warnings on queued and claimed tasks, with one-shot
controls to run despite that usage limit or use another entry of the task's track —
all from the same UI. Failures and history get their own pages, so nothing
silently disappears.
The **Task states** link in the console's nav opens a lifecycle diagram of the task
stages, parks and operator actions ([`frontend/public/task-states.html`](frontend/public/task-states.html),
generated from [`docs/diagrams/task-states.lifecycle.json`](docs/diagrams/task-states.lifecycle.json)).

The board renders saved task cards and capacity from `/api/board/snapshot`
while `/api/board` fetches live queue rankings (the ghost cards in Queued) and
the claim forecast. Cards may reorder when scores arrive; a loading or
unavailable message stays visible until live details are available. Secondary pages load when opened to keep the
initial board download small.

**Telegram** (`telegram/`) — outbound notifications and digests, plus inbound
replies that feed straight back into parked sessions. Queue control from the
same chat: `/queue` shows the ranked backlog; `/boost N [k]` / `/demote N [k]`
adjust an issue's priority band; `/next N` enqueues an issue at the head
(`/next N force` also makes it Ready + `auto`; blocked and in-progress issues
are never forceable).

## Layout

| Path            | What lives there                                              |
| --------------- | ------------------------------------------------------------ |
| `dispatcher/`   | Backlog polling, task selection, usage gate, sessions, state |
| `web/`          | FastAPI backend for the console (board, usage, terminal WS)  |
| `frontend/`     | React SPA — board, task pages, queue, failures, history      |
| `telegram/`     | Outbound notifications/digests and inbound reply handling    |
| `prompts/`      | Stage prompts (reproduce, spec, plan, implement, review, address-review) and the triage prompt   |
| `tests/`        | pytest suite                                                 |
| `targets.example.yaml` | Template for the box-local `targets.yaml` (capacity, thresholds, model policy, projects) |

## Development

Requires [uv](https://docs.astral.sh/uv/), Node and pnpm. uv installs the Python of `.python-version` and the exact dependency versions of `uv.lock`, the same set CI installs.

```bash
./scripts/setup.sh    # .venv, Python and frontend deps, agent skills
make test
make fast             # candidate checks: selected tests, frontend lint and types
make gate             # before pushing: both suites, api-types, build, CRAP gate
```

`make test`, `make fast` and `make gate` run each Python command through `uv run --locked`, so a `.venv` that drifted from `uv.lock` is brought back before the suites run. To change a dependency, edit `pyproject.toml` and run `uv lock` (or `uv lock --upgrade-package <name>`), then commit both files. CI fails when `uv.lock` does not match `pyproject.toml`.

Use the two gate tiers with implement-spec:

```bash
sh .my-skills/implement-spec/run.sh --gate 'make gate' --fast-gate 'make fast' --spec specs/<slug>/spec.md --push
```

`make fast` runs frontend lint and types, then only tests named in the driver's whitespace-separated `IMPLEMENT_SPEC_LOCKED` list. Override that selection with `make fast TESTS='tests/test_answers_intent.py frontend/src/lib/__tests__/reviewBridge.test.ts'`; `TESTS=''` explicitly selects no tests. An empty or fixtures-only list reports “no tests selected” and runs no test suite. Paths are repository-relative (`./` is accepted); pytest node IDs such as `tests/test_answers_intent.py::test_name` are supported. Paths containing whitespace need explicit arguments to `uv run --locked python scripts/fast_gate.py` instead of the environment list.

Existing fixture/support files are skipped. Missing paths, directories, paths outside the repository, unsupported test file types, and test-runner failures fail the command. Python files named `test_*.py` or `*_test.py` run through pytest; `frontend/src/**/*.{test,spec}.{ts,tsx}` files run through Vitest with exact includes; `frontend/e2e/**/*.spec.ts` files run through Playwright with literal file filters on both configured devices. A selected file that collects no tests fails. Browser selection builds the app first; install Chromium once with `cd frontend && pnpm exec playwright install chromium` before running browser tickets.

`make gate` always runs the complete pytest and Vitest suites, frontend lint/types, API-type freshness, the production build, and CRAP scoring, independently of either selection variable. Keep the repository's `gate_cmd` set to `make gate`. The full browser suite remains `cd frontend && pnpm test:e2e`, also run by CI.

Start new work with `./scripts/new-worktree.sh <branch> [base]`. It creates `.worktrees/<branch>` from the latest `origin/<base>` (default `main`) and runs setup there, so a new worktree always has its skills. Setup also enables the committed git hooks (`core.hooksPath .githooks`). Their `post-checkout` hook installs the skills in any new worktree, including a plain `git worktree add` or one Claude Code creates. Their `pre-push` hook refuses a pushed commit with a `Co-authored-by` trailer and, when `commit.gpgsign` is on, one with no good signature; `git push --no-verify` bypasses it.

### Agent skills

Two kinds of agent skills live in this repo:

- **Committed:** the [mattpocock/skills](https://github.com/mattpocock/skills) set in `.agents/skills/`, pinned by `skills-lock.json`.
- **Not committed:** the skills from [jesdi/general-skills](https://github.com/jesdi/general-skills) (backlog, crap-gate, implement-spec, review-diff, to-spec, to-tickets, …). Only their list, `.my-skills.json`, is committed. The skills are gitignored and installed into `.my-skills/`, with symlinks in `.claude/skills/` (Claude Code) and `.agents/skills/` (OpenCode and Codex). The top-level `agents` in `.my-skills.json` sets both for every skill; do not add a per-skill `agents`, it overrides that default.

Global Claude Code config (rules, hooks, and plugins like engram, ponytail and codex, which lets Claude hand work to Codex) lives in the private [jesdi/claude-config](https://github.com/jesdi/claude-config). Run its `install.sh` once per machine.

`scripts/setup.sh` installs the project skills. To install only them (needs Node and pnpm), run `./scripts/install-skills.sh`.

To add a new one, run `pnpm dlx @jesdi/skills-cli install <skill>` and add its `.claude/skills/<skill>` and `.agents/skills/<skill>` lines to `.gitignore`.

Never pin `pr-exam` back past `@jesdi/skills` 0.0.103: its `pr_exam.py` is the first with `context` and `score --flags`, which the exam host calls.

The session hook of skills-cli updates only global skills (`~/.my-skills`). Project skills stay at the versions pinned in `.my-skills.json`. To move them to the latest release, run `pnpm dlx @jesdi/skills-cli@latest update --all` and commit the new pins.

## Deployment

Use `targets.example.yaml` as a schema example for your own configuration.
It lists `projects:`: each one names a board and its `repositories:` (clone,
worktrees, commands). The old top-level `targets:` list is retired: the loader
refuses it, so rewrite one as `projects:`. Config load also refuses a project
name, repository name, `github_id` or path used twice on the box, and a clone
or worktrees path that equals, holds or sits inside `~/agent-ops`,
`~/agent-ops-infra` or `state_dir`.
Run the dispatcher with `python -m dispatcher.main --config /path/to/targets.yaml`
and the console with `python -m web --config /path/to/targets.yaml`.

Optional: set `usage_socket: /path/to/usage.sock` (and `usage_socket_group: <group>`,
default the console user's group) in `targets.yaml` and the console also listens on that
Unix socket (mode 0660), answering `GET /usage` (or `GET /api/usage`) with the `GET /api/usage` body. Nothing else
is served there and no Tailscale header is needed: the socket's group is the access boundary.

The maintained VPS deployment has moved to the private
[`jesdi/agent-ops-infra`](https://github.com/jesdi/agent-ops-infra) repository.
It owns the host configuration, bootstrap/updater, systemd units, session image,
Claude-home seed, and operational runbooks. Access requires repository permission.

Deployments may set `AGENT_OPS_COMMAND_WRAPPER` to an executable path that
prepares credentials and then executes its arguments. Without it, sessions call
Podman directly. Use `AGENT_OPS_SESSION_IMAGE` to select your session image.
Never put credentials in a targets file; supply them through your secret manager.

### Reproduce stage

A claimed issue labelled `sentry-source` with neither `reproduced` nor
`not-reproduced` starts in the read-only `reproduce` stage instead of `spec`. Its
session follows `diagnosing-bugs`, changes no product code and runs on a model
from `models.reproduce`; every token it gets has read permissions only and its
token directory holds no commit-signing key. The stage name is saved in the task
file, and it stays there when the task finishes or is canceled, so a release from
before it cannot load such a file and stops claiming. Before a rollback, every
task in `reproduce` must finish or be canceled, then every task file still naming
the stage must leave the state dir (with the dispatcher stopped):

```sh
cd ~/agent-ops-state && mkdir -p reproduce-archive
grep -l '"stage": "reproduce"' task-*.json | xargs -r mv -t reproduce-archive/
```

Move them back after rolling forward again. A task file written before this stage
still loads (its `attempt` is empty).

With outcome `not-reproduced` the issue gets the attempts comment and the
`not-reproduced` label, is closed as not planned and its card moves to Wont do;
the task's artifacts are collected, its worktree and local branch are removed and
it ends as done. To re-arm it, reopen the issue, remove the `not-reproduced` label
and move the card to Ready; the issue must still have `auto`. The next claim then
runs `reproduce` again while the done task is kept. It is refused, and reported
once, while the old worktree or branch still exists.

### Migrating task files

Task files written before `(stage, status)` must be rewritten once with
`agent-ops migrate-tasks`. Until then the dispatcher exits before its pass and
names the command. The command rewrites every task file, archived snapshots
under `artifacts/` included, all or nothing, and is safe to run twice. By hand
it takes the pass lock without waiting and exits non-zero with "dispatcher is
running" while a pass holds it. The box's updater runs
`agent-ops migrate-tasks --lock-held` inside the lock it already holds; that
call came with [jesdi/agent-ops-infra#119](https://github.com/jesdi/agent-ops-infra/pull/119),
which merges before the agent-ops change that adds the guard.

### Onboarding a project

On the box, as `agent`, run:

```bash
agent-ops project add analytics jesdi/analytics --board jesdi/4
```

It asks for each repository's `setup_cmd`, `gate_cmd` and `verify_cmd` (piped
stdin works too), then starts the `agent-ops-onboard` unit
(`python -m dispatcher.onboard --config …`) and prints the onboarding record.
The unit resolves the repositories, clones them under `~/repos/<project>/`,
and stops at **confirm**: the command shows the proposal (the project's
`targets.yaml` block, paused) and asks you to confirm its revision. After that
the unit opens a PR on `onboard/<project>` in agent-ops-infra and watches its
checks. It never merges: once the PR is green, `config-merge` blocks with the
PR's link, and you merge it (any merge method, into main). A rerun of the
command, or the timer, then waits for `agent-ops-update` to deploy the merge
and for the console to list the project. The record then reads `complete` and
the project is visible and paused; set `paused: false` in infra to start
claiming.

A timer reruns the unit every minute for the long waits. Rerun the same
command to see where it stands or to retry a blocked step; Enter keeps each
command it asks for. Before the infra PR merges, a rerun with another board
or other commands makes a new proposal and goes back to confirm; the
repositories can change only before confirm. After the merge, edit
targets.yaml by hand for now.

The records in `state_dir/onboarding/` are the unit's private state: read
them through `agent-ops project add`. There is no `abandon` yet. Until it
ships, and only until then, abandon an onboarding by hand: delete
`state_dir/onboarding/<project>.json` and close its infra PR.

The unit's environment needs `GH_INFRA_TOKEN`, a fine-grained token with
contents and pull-requests write on agent-ops-infra only: enough to push the
`onboard/<project>` branch and open its PR, used for every agent-ops-infra
call. The merge into infra main, the box's deploy source, stays yours for projects. Resolve and clone use the box's repository token; the
board check uses `GH_PROJECT_TOKEN`.

The services recorder (`python -m dispatcher.services_record <targets.yaml>`, run by
`agent-ops-services-record.service`, kicked by the console after every pause, resume or
retry, and on a timer) uses the same `GH_INFRA_TOKEN`, which must also be able to merge
pull requests. It opens `services/<job>` pull requests that change only
`config/services.yaml`, and merges one itself once its `ci` run succeeded. Without the
token, a console pause stays in place on the box and the job shows "change failed".

### GitHub permissions and PR polling

The repository PAT needs **Actions: read** to monitor GitHub Actions runs and
**Commit statuses: read** to monitor legacy CI status contexts, in addition to
the existing contents, issues, and pull-request permissions. Dispatching or
rerunning workflows still requires **Actions: write**.

PR lifecycle polling reads merge status and review feedback independently of CI.
CI failures cannot prevent a merged task from moving to Done. For an open PR,
the dispatcher reads Actions runs for its current head SHA and branch, keeping
the latest run/attempt per workflow and event; it also reads the latest commit
status per context. Superseded failures never trigger a repair round.
Unreadable CI sources produce warnings in the dispatcher log; the remaining
sources and PR lifecycle polling continue. Missing CI data is not a green verdict.

Fine-grained PATs cannot call the Checks API. The dispatcher therefore avoids
`statusCheckRollup` and `gh pr checks`. Third-party integrations that publish
only CheckRuns (neither Actions runs nor commit statuses) are not monitored by
this PAT-compatible path. Such integrations require a different authentication
method, such as a GitHub App, to monitor their checks. See GitHub's
[PAT limitations](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens#fine-grained-personal-access-tokens-limitations)
and [Actions API permissions](https://docs.github.com/en/rest/actions/workflow-runs#list-workflow-runs-for-a-repository).

## License

[MIT](LICENSE) © 2026 jesdi

### Task artifacts

The task page keeps review artifacts accessible across sessions on desktop and
mobile. Open the spec on GitHub beside **open review** (the plan is approved
on the review route), or use **Artifacts**
to revisit prototypes, diagrams, questionnaires, answers and other review files.
Links open the latest published content in a new tab. If GitHub publication
fails, local review and approval remain available.

Sessions register files automatically using the policy in
[prompts/artifacts.md](prompts/artifacts.md). HTML previews are self-contained;
Markdown is committed and pushed to the task branch. On merge, GitHub links
switch to the last verified commit so deleting the branch does not break them.

Stored box copies expire 7 days after done, failed or canceled, on the next
dispatcher pass. Paused tasks never start that countdown; reopening cancels it.
GitHub files and artifact metadata remain, including on archived task pages.

### Disk on the box

Every unfinished task keeps a worktree on the box. `max_open` caps how many
unfinished tasks (running, parked, awaiting review or CI, pr-open) the box
holds: the claim round stops at it even with capacity free. A finished task
(done, failed, won't do) keeps its card, worktree and local branch for
`done_retention_days`, then the flush removes all three; the remote branch,
PR and issue are the record. A failed task's worktree is there for autopsy
only inside that window.
