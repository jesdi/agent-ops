# agent-ops

Unattended agent operations: a dispatcher on a small dedicated VPS picks tasks
from a GitHub Project board and drives them through staged, sandboxed Claude
sessions to a finished PR.

## Language

**Fake API reset**:
`POST /__control__/reset` restores the Playwright fake API to its canonical
startup seed, with zero occupied slots and a new six-minute next-pass ETA.
It clears messages and intents and notifies board and usage on retained SSE
connections. Serial tests await mutations before resetting (ADRs 0020–0025).

**Atomic state write**:
Whole-file replacement for dispatcher state and settings files through
`dispatcher.state.write_atomic`, or `write_json_atomic` for JSON. It uses a
unique hidden temp file in the target directory, sets mode 0644, and renames
over the target. `workspace.write_worktree_file` is the symlink-safe worktree
variant and remains separate.

**Triage probe cache**:
The five-second, per-`Sources` cache of `jobs.Held` (whether the triage sweep
and the Sentry intake run), used by the board. It stores a failed
probe as not running, uses the injected clock, and leaves the request files
readable on every board load.

**Dark usage**:
A dispatcher pass whose usage fetch returns no providers or only providers
whose source is `unavailable`. The box fails closed during this state; a
single unavailable provider among readable providers does not make usage dark.

**Auth-dark incident**:
One continuous period of dark usage, starting with the first dark pass and
ending when a pass sees readable usage. The `<state_dir>/auth-dark` marker is
its only persisted record; recovery deletes it.

**Auth-dark grace**:
The first 30 minutes of an auth-dark incident, during which no `auth_dark`
alert is sent. `AUTH_DARK_GRACE_MINUTES` in `dispatcher/main.py` owns the value.

**Auth-dark re-alert interval**:
Eight hours since the last successful `auth_dark` send, after which a dark
pass sends another alert. `AUTH_DARK_REALERT_HOURS` in `dispatcher/main.py`
owns the value. Each alert's `minutes` still counts from incident start.

**Last alert time**:
The `last_alert` ISO-8601 UTC timestamp in the auth-dark marker, written after
a successful send. An alerted marker without it is a legacy marker and uses
the incident's `since` timestamp until its next alert.

**Usage banner**:
The alert above the loaded Board header. It shows an auth-dark incident when
the dispatcher-owned marker exists; otherwise it shows an over-pace pause when
the live usage gate is closed by a binding window. It disappears when neither
condition applies and refreshes through the existing `usage` SSE key.

**Frontend Node version**:
Node 24 is the supported version for local frontend work and the `frontend` and
`e2e` CI jobs. `frontend/.node-version` gives version managers the major version;
`frontend/package.json` sets the `>=24` engine floor. CI alone pins pnpm 10.

**Task status**:
What a task is doing at its stage: `running`, `held`, `parked`, `waking`,
`failed`, `canceled` or `done`, with a detail (ADR 0014). The stage is the
pipeline position only and survives a failure. Specified by
`specs/2026-11-10-task-lifecycle-state-machine/`; until that lands, the code
still stores park fields.
_Avoid_: park state, terminal stage

**Held**:
A status whose session is alive and waits: at the plan gate during the grace
time, or at a login prompt. It keeps its slot and its capacity unit.

**Waking**:
A status that waits for admission, capacity and a slot before its next launch.
It keeps the status it came from, which decides whether the launch continues
the session, respawns the stage or starts an address-review round.

**Lifecycle event**:
One thing that happened to a task (a session signal, an operator action, a
scheduler tick, a PR change), given to `lifecycle.decide` with the facts it
needs.

**Transition executor**:
The only code that saves a changed stage or status: it runs a transition's
actions, saves once, appends one `transition` event, then notifies (ADR 0015).

**Box**:
The dedicated VPS that runs the dispatcher and all sessions. There is exactly one.
_Avoid_: server, host, VPS (in prose — "box" everywhere)

**Project**:
The operator-named unit of work on the box: one GitHub Projects board and
one or more repositories. It is paused or enabled, has its own web tab, and
may carry its own model policy and `max_active`. Its name is a short slug,
unique on the box and never changed after registration.
_Avoid_: target (retired), board (the board is one part of a project)

**Repository**:
A GitHub repository that belongs to exactly one project, with its own clone,
worktrees and commands (setup, gate, verify). Known by a short name, unique on
the box and never changed (existing target names carried over as is), and by
its GitHub repository id, which decides uniqueness whatever URL spelling names
it. A task belongs to a repository: its identity is (repository, issue).
A change needed in another project's repository is an issue filed in that
repository, never a task reaching across projects.
_Avoid_: target (retired), repo (in prose)

**Board item**:
A card on a project's board. A visible item is one whose linked issue the
project token can read: it carries the issue number and the repository's
`owner/name`. A hidden item belongs to an issue in a private repository and
carries neither: it joins its issue by title. A board shared by several
repositories can hold the same number twice, so a visible item is found by
(repository, number), with the repository compared case-insensitively. It is
never found by number alone.
_Avoid_: card (in code identifiers)

**Onboarding**:
Adding one project to the box, started from the terminal or the console and
driven by the box alone. Its record holds an ordered list of steps, each
pending, waiting (on something outside, nothing for the operator to do),
blocked (the operator must act, named with a link), failed (retried on
resume) or verified, plus every resource it created. One record per project:
repeating the onboarding resumes it, and an open onboarding already holds its
repositories. Complete when every step is verified; the project ends paused.
_Avoid_: setup, registration (registration is one part of it)

**Proposal**:
What an onboarding detected and will apply, shown for confirmation:
repositories, commands, services, secret references, board, temporary writes.
Every edit makes a new revision; a confirmation names the revision it
confirms. An edit after confirmation sends the onboarding back to confirm.

**Abandon**:
Stopping an onboarding before its config merges: its repositories are freed
and its open infra PR is closed; nothing else is deleted.
_Avoid_: cancel (a task is canceled), delete

**Capacity**:
How many sessions the box runs at once, shared by every project. Each pass
spends it on work already in flight first, then claims new issues one unit at
a time: each unit goes to the project with the fewest active tasks that still
has a candidate and is under its `max_active`, ties to the one that claimed
least recently. Claims also stop at `max_open`, the box-wide cap on
unfinished tasks (parked and pr-open ones hold no capacity but still hold a
worktree).
_Avoid_: slots per project (there are none; `max_active` is only a cap)

**Box-wide admission**:
The shared `_admissions` path for woken tasks and pending feedback. It snapshots
candidates in oldest-first order, then checks launch, capacity, slots and the
task token one candidate at a time. Each caller acts before admission advances;
wakes run before feedback. A free recorded slot is retained, an occupied one
is replaced, and the caller saves the admitted task. See ADRs 0014–0018.

**Session**:
One `podman run … claude` invocation in a herdr tab, working a single stage of
one task. Sessions are disposable; state lives in artifacts and claude-home.
_Avoid_: agent (that's the OS user), container (that's the isolation layer only)

**Setup container**:
The one-shot provisioning container named `task-<repository>-<issue>-setup`.
It runs the repository's setup command before the session starts. Its resource
usage remains uncapped; its lifetime is bounded by podman and host-side timeout
cleanup.

**Provisioning timeout**:
The fixed 1800-second `containers.SETUP_TIMEOUT` shared by the setup container's
`--timeout` option and the host setup call. Timeout cleanup gets a separate
60-second limit and preserves the original failure and partial setup log.

**Stage**:
One step of a task's lifecycle ([reproduce →] spec → plan → implement → review → pr-open →
address-review), each executed by a fresh session whose
only input is the previous stage's artifact. Reproduce: read-only, for a
claimed `sentry-source` bug with no outcome label; read-only token, no code
change (`models.reproduce`). Spec: stage 1 of `to-openspec`
writes `proposal.md` and `spec.md`; no gate. Plan: checks that stage 1,
runs stage 2 (`design.md`, tickets), then waits at the plan review gate
unless the gate skip applies. Implement: one `implement-spec` session works
every ticket. Review: an independent review, then the content move and the
PR.
_Avoid_: phase, step

**Session record**:
The task's recorded conversation ID and continued stage, stored in
`<state_dir>/session-<repository>-<issue>` and written only by waitd after a root
turn ends. A resume names that ID when its stage matches (`plan` for
`awaiting-plan-review`); otherwise the continued stage starts a new conversation.
Every fresh stage launch and the task's flush remove the
record. A park, session end, and resume retain it.

**Ticket**:
One vertical slice of the implementation, produced by the plan stage as
`.agent/tickets/NN-slug.md`. One implement session works every ticket of a
task. Never committed; the numeric prefix orders the tickets.
_Avoid_: plan (the plan stage now produces tickets, not a plan file), task
(that is the whole issue)

**Track**:
An operator-named kind of work (`trivial`, `standard`, `security`) defined in
`targets.yaml` by a prose `when` and, per stage, an ordered list of entries.
Triage picks the track for the spec stage (label `track:<name>`); the spec
session picks it for plan, implement and review and writes it in its signal.
_Avoid_: tier, profile, rule

**Sentry intake**:
The daily job that judges the unresolved Sentry issues no earlier verdict
filed or linked on GitHub, in the Sentry projects a project's `sentry:` block
maps (org, plus Sentry project slug -> repository), and files, archives or
links each one. It runs `models.triage`.
Its timer only queues `sentry-request.json`; a dispatcher pass launches the
runner, which holds `sentry/intake.lock` and one capacity unit while it runs.
A project without the block is never read from Sentry.
_Avoid_: Sentry triage sweep (the triage sweep is the nightly backlog one)

**Reproduce stage**:
The stage before `spec` for an issue labelled `sentry-source` that carries
neither `reproduced` nor `not-reproduced`: the session tries to trigger the bug
and adds one of the two. It runs `models.reproduce`, or the policy's own
triage list when that is not written; it has no track, so no pin applies. An
outcome of `not-reproduced` closes the issue as not planned (card in Wont do) and
ends the task as done. To re-arm it, the operator reopens the issue, removes the
`not-reproduced` label and moves the card to Ready; the issue must have `auto`, and
the next claim runs `reproduce` again.

**Pinned track**:
A track named in `models.pinned`. Required pace, the session-bound rule and a
provider-first priority mode do not apply to it: its entries are tried in the
written order. The usage gate, picks and one-shot overrides still apply; when
no entry of its list is admitted, the task waits. Triage and the tracks the
list does not name follow the mode.
_Avoid_: locked track, fixed track

**Entry**:
One element of a track's stage list: `provider/model[@effort]`.
_Avoid_: profile (a Claude Code term)

**Pick**:
The entry chosen when a task enters a stage, reused by every later session of
that stage. The implement pick is dropped when review starts. PR feedback has
one pick of its own, chosen by the first session that addresses PR feedback
and reused by every later round. A denied pick waits.

**Untracked**:
A candidate with no `track:` label; it specs on `models.untracked`.

**Review stage**:
The session that reads only the issue, the spec, the tickets and the diff —
never a summary — and fixes what it finds; reads the implement session's
ledger only after that review. It then writes the PR description to
`.agent/pr-body.md` (Why, Goal and Non-goals of `proposal.md`, Decisions of
`design.md`, open rulings of the ledger), adds an ADR under `docs/adr/` for
each decision that constrains later changes and each new term to this file,
removes `proposal.md` and `design.md` from the branch, rebases onto main,
runs the gates and end to end, and opens the PR from that file. The order
is a safety property: a session that dies part way leaves a body file the
next one uses.
_Avoid_: PR stage, verify stage

**Spec folder**:
`specs/<YYYY-MM-DD>-<topic>/` in the task's worktree, dated with the day the
spec session starts. It holds `proposal.md`, `spec.md` and `design.md` during
the task; `main` keeps only `spec.md`.
_Avoid_: design file, spec file (the spec is the folder's `spec.md`)

**Plan review gate**:
The one point where a task waits for the operator before a pull request
exists: after the plan session wrote the design and the tickets. The
operator is shown the spec folder on GitHub and the review page on the
console. Only an explicit approval starts implement.
_Avoid_: spec review gate, spec approval (retired with the old flow)

**Review page**:
The gate surface of the plan gate and of the spec questionnaire:
`.agent/review.html` (plan mode) and `.agent/questionnaire.html`
(questionnaire mode), written by the session with the `review-page` skill.
The review page holds the ticket list, the open questions and the corrections
the plan session made to stage 1. The dispatcher judges a page by shape only:
a regular file in the worktree, at most 256 KiB, carrying the template marker.
It is the request the console shows. Never committed.

**Answers file**:
`.agent/review-answers.json` (plan) or `.agent/questionnaire-answers.json`
(spec). The dispatcher writes it from an `answers` intent; the session writes
it from a text reply, with `"actor": "text"`. It is the one record that the
plan, implement and review sessions read. Fields: `v`, `stage`, `submitted`
(`null`, `"changes"` or `"approve"`), `submitted_at`, `actor`, `revision` (the
request revision the answers were made on; absent when a session wrote the
file), `answers` (by question id; `<id>.note` for a note; `track`). Arming a
new request removes the file unless it is a draft of that request's revision
(`dispatcher/answers.py` owns the file and the drain's rules). Never committed.

**Held submission**:
An answers submission (`submit` is `changes` or `approve`) that reached the
dispatcher while its task's session is live (WAKING, RUNNING, HELD_LOGIN).
The drain keeps its intent pending, with no event, until the task waits for
the operator again. Drafts are never held.
_Avoid_: session busy (the drop reason it replaces for submissions)

**Delivery**:
What became of a task's latest submission, as the console reads it from
`GET /api/task/<repo>/<n>/delivery`: `queued` (pending or held),
`delivered` (the answers file holds it) or `dropped` (an `intent-dropped`
event with a submission record), with the reason, submit and revision.
Derived on every read, never stored. The Send bar shows it for
the revision its tab sent on; Resend follows a drop.
_Avoid_: sent (the 202 says only that the API accepted the intent)

**Console link meta**:
`<meta name="agent-ops-console" content="<console_url>/task/<repo>/<n>/review">`,
stamped by the dispatcher into a review page that passes the shape check,
before the request's revision is computed. It lets a page opened
outside the console point the operator to the review route.

**Open question**:
What the plan session reports at its end: a red-team finding the design
leaves unresolved, a choice between two behaviours that differ for the user
or the business, or an input the design assumes and no source provides.
Shown on the review page, counted in the ready report.

**Gate-free track**:
A track whose `targets.yaml` entry carries `plan_review: false`. A track
without the key has the gate. Gate-free is one of the conditions of the gate
skip, never the only one.

**Ledger**:
`.agent/ledger.md` in the task's worktree: the rulings of the implement
session and the state of every ticket. A session that finds one continues
from it. The review session reads it only after its own review. Never
committed.

**Unreadable quarantine record**:
A quarantine file whose read fails other than absence, whose contents are
not UTF-8/JSON or a JSON object, or whose known fields have wrong types.
The shared reader in `dispatcher/failures.py` owns this classification
(ADRs 0017–0018). It still blocks, is listed with `readable: false` and can
be retried. An empty object is readable.

**Gone quarantine record**:
A record whose read raises `FileNotFoundError`, including deletion between
the directory scan and read. It blocks nothing and is not listed.

**Malformed quarantine record**:
A readable JSON object under `state_dir/quarantine/` with a wrong-typed
`task_issue`, `blocker_issue`, `blocker_repo`, `fingerprint` or `created_at`.
A kind of unreadable quarantine record: `failures.read_quarantine` returns
`UNREADABLE` for it (a missing field is fine; bool is not an int), so it
still blocks its issue with no blocker lookup, is listed as unreadable and
can be retried.

**Quarantine verdict**:
`<state_dir>/quarantine-verdict.json`: the `[repository, issue]` pairs that
`check_quarantine` skipped in the last pass that reached `_claim_new`, stamped
with that pass's `pass_started`. The claim forecast trusts it only when the
stamp equals `pass.json`'s `started_at`; otherwise it skips no quarantined
candidate.
_Avoid_: quarantine records (those are the per-issue files the verdict is
computed from)

**Implement progress**:
The note of the implement session's last `working` report, for example
"2/4 tickets merged". The console shows it on the task page while the task
is in implement.

**Checked answer**:
A choice answer of the open exam attempt that the operator checked before
submitting: `attempts/<n>/checked.json` locks it, the page shows the key's
verdict, explanation and hunk, and the question takes no more tips and no
bypass. At submit it is the answer. Text questions are never checked.

**Exam stats**:
`<state_dir>/exams/stats.json`, kept across exams: the streak of right checked
answers, the best streak, and lifetime XP, added once per graded attempt.
`dispatcher/exam_stats.py` owns the stars and XP formulas.

**Gate**:
The target repository's own green check (`gate_cmd` in targets.yaml —
tests, lint, CRAP), run by the implement session for every ticket and in review.
End to end (`verify_cmd`) is separate and runs once, off-box. A repository
with no `verify_cmd` has no pre-PR e2e run; the PR's GitHub checks are the only
e2e signal.
_Avoid_: verification ladder

**Loop cap**:
The configured number of rounds a bounded loop (review fixes, gate fixes,
e2e fixes, CI fixes on an open PR) may run before the task parks for the
operator. Parks, never fails. A round an implement session names is never
counted, whatever the loop: the `implement-spec` skill owns its loops and
their limits.
_Avoid_: retry limit (that is the plan-format retry)

**Background wait**:
A live session that ended its turn mid-stage while background work it started
(a build, a gate run) is still running, reported by the Stop hook and recorded
by waitd as a background marker. The dispatcher neither parks it nor lets the
stall timer catch it. The wait is over once the session starts a new turn
(today's rules apply again), but the marker stays until a waiting ping or the
session's end, so the same work reported again keeps its clock. The cap clock
starts at the first report and restarts when a report names new work; past
`background_wait_seconds` (the cap) the task parks for the operator.
_Avoid_: poke (a poke wakes a stopped session with no background work on
record), stall (a stall is a session with no output and no reason to be quiet)

**Poke**:
One line the dispatcher types into the pane of a stopped session: it ended its
turn mid-stage (waiting marker, stage signal `working`, herdr not `working`)
with no background work on record. The line asks the agent to check its
background terminals and continue, to wait if the work still runs, or to set the
stage status to `blocked` with a note. A stopped session is poked on every pass
that finds it stopped. Right before it types, the dispatcher reads herdr and the
pane once more: when herdr says `blocked` or the pane shows a login prompt,
nothing is typed and the task parks on that pass; when herdr says `working`, or
cannot be asked, nothing is typed and the task stays. The poke clock belongs to
one live session: it starts at the first poke attempt and restarts when herdr
says `working`; past `background_wait_seconds` the task parks for the operator,
with the count of delivered pokes in the note.
_Avoid_: nudge, ping (a ping is a Telegram message)

**Stall**:
A live session with stage signal `working`, no waiting marker and no background
work, whose herdr status has not been `working` for longer than
`stall_after_seconds`. It has no output and no reason to be quiet, so the task
parks for the operator ("no session output for Nm"). Nothing is typed into it.
_Avoid_: poke (a poke goes to a session that stopped and left a waiting
marker)

**Park reason**:
`TaskState.park_reason`: why a task waits for the operator, set on every operator
park (`dispatcher.state.WHY_*`: decision, stalled, loop cap, bad signal, config,
operator). The board shows it as `parked: <reason>`; a login park shows
`parked: login`. "" = a park from before the field.

**Provider**:
A subscription whose usage windows the box spends (`anthropic`; later
`openai`, `nvidia`). Named by the `provider/` prefix of a model id; a bare
id is anthropic's. The same bare model under two providers spends two
different windows.
_Avoid_: vendor, backend, API

**Window**:
One limit a provider reports: a kind (session, weekly), an optional model
scope (Fable), a used fraction, when it resets, and its nominal length.
_Avoid_: quota, bucket

**Dead token**:
For Anthropic usage, every candidate OAuth token is rejected by the usage
endpoint or yields no usage windows. Local session logs cannot establish
that the token is live (ADR 0008).

**OAuth usage cooldown**:
After an Anthropic usage request answers HTTP 429, the period when that token
is skipped while other candidate tokens may still be tried. The endpoint's
usable `Retry-After` sets its length; otherwise it is 300 seconds, capped at
3600 seconds.

**Cooldown marker**:
The shared `<state_dir>/usage/anthropic.cooldown.json` file. It maps a digest
of each cooling token to the epoch second when that token may be tried again;
it never stores a raw token.

**Reading**:
The `ProviderUsage` returned by a usage adapter.

**Request reading**:
The console's per-request `web.app.RequestReading`: effective configuration,
captured time, priority mode and order, and usage, or `None` when usage was not
collected. Every board, detail, usage and run calculation takes it. Distinct
from a usage **Reading**.

**Unavailable reading**:
A reading with `source == "unavailable"` and no windows. The Anthropic adapter
returns it after exhausting OAuth candidates, with no ccusage fallback.

**Allowance**:
The fraction of a window the box may have consumed by now — the session
threshold, or the weekend-weighted elapsed share of the week plus the pace
margin.
_Avoid_: budget (that word now only names the stall marker and the pings)

**Headroom**:
Allowance minus used on a window. The gate admits a model while every
window it considers has headroom above zero.

**Required pace**:
Remaining quota of a weekly window (1 minus used) divided by its remaining
time (the share of the window still ahead, on the allowance's
weekend-weighted clock, no floor). 1.0× means spending the rest evenly lands
exactly on the reset; higher means quota that will go unspent unless the box
spends it faster. An entry's required pace is the lowest among the weekly
windows its model draws on. It orders the entries of a list (highest first,
entries without one last, ties as written); the gate never reads it.
_Avoid_: urgency, burn rate

**Session-bound**:
A provider whose unscoped weekly window has at least as much remaining quota
as its spendable maximum: its session week share (`session_week_share` in
`targets.yaml`, the share of the week one session spends when used up to the
session threshold) times the sessions left before that window resets. The
open session counts for the part of the threshold it has not used; after its
reset, every started 5 hours of real time counts as one. Even using every
session left it cannot spend its week, so its entries are tried first; the
gate never reads it. A provider with no session week share, no unscoped
weekly window or unavailable usage is never session-bound.

**Priority mode**:
The one box-wide choice of which provider's entries are tried first on every
list the box routes (the stage lists of every track, of every project's own
policy, the triage list and the reproduce lists): `auto`, or the name of a provider. A provider's
name puts its entries first and the rest after, each group in written order,
and the session-bound rule is not applied; `auto` orders by session-bound,
then required pace. It only orders: the usage gate still decides what may
run, a stage's pick is kept, and a one-shot override wins. Stored in
`<state_dir>/provider-priority.json` (`dispatcher/priority.py`), read once
per dispatcher pass and once per triage sweep, so a change applies from the
next pass; status lines and the console also read it whenever they build an
order. Missing, unreadable, or naming a provider no routed list names,
it reads as `auto` and the file is left as it is.
_Avoid_: preferred provider, default provider

**Model settings**:
The `models:` block (triage list, reproduce list, tracks, untracked, pinned, review_second)
as stored from the console's Settings page in
`<state_dir>/model-settings.json` (`dispatcher/model_settings.py`). When
present it replaces the targets.yaml block for the dispatcher, triage and the
console; a project's own `models:` block still wins. Read at every config load,
again by the pass inside the pass lock, and by the console on every read, so
a save applies from the next pass. The console stores it under that lock
(409 when a pass holds it for more than 30 s), and refuses a block that fails
config validation, that would strand an unfinished task (`models.stranded`:
its track gone, or its next stage picked on a provider no entry names; the
dispatcher parks a task on the same rule, the provider part only when that
picked launch is due), or that was edited from
a page that loaded an older revision of the file (409: reload and edit
again). A stored block that does not load (unreadable, or broken by a later
targets.yaml change) is not applied: the targets.yaml block runs and the
Settings page shows why. Reset deletes the file.
_Avoid_: model overrides (that is the one-shot per-task choice)

**Binding window**:
Of the windows a model draws on — unscoped ones plus any scoped window
whose display name matches the model — the one with the least headroom. It
decides the verdict and is what the stall note and the console name.

**Claude-home**:
The box-side persistent Claude config directory (`~/agent-ops-state/claude-home`),
mounted at `/root/.claude` inside every Claude session. It is the box's
"global" Claude configuration and transcript store. Its Codex sibling is
**Codex-home**.
_Avoid_: dotclaude, global config (ambiguous with the mac's)

**Runtime**:
The CLI a session runs for a provider — `claude` for `anthropic`, `codex`
for `openai`. One record per provider in `dispatcher/runtimes.py` owns the
CLI name, home mount, env, herdr agent name and the launch/resume
commands; nothing else branches on provider. The effort vocabulary stays in
`PROVIDER_EFFORTS` (`dispatcher/models.py`), which config validation reads.
_Avoid_: backend, driver, adapter (that is the usage adapter)

**Codex-home**:
Claude-home's sibling for Codex sessions (`~/agent-ops-state/codex-home`,
mounted at `/root/.codex`), converged from the **Codex-home seed**. Holds the
Codex login (`auth.json`), which only Codex itself refreshes — sessions, or
the codex-keepalive unit when none is live.
_Avoid_: dotcodex, Codex config (the seed is the config's source; this is
the live directory)

**Codex-home seed**:
The versioned, declarative source of codex-home's config (`config.toml`,
`AGENTS.md`, skills), authored in agent-ops-infra (`provision/codex-home/`)
and converged onto the box by the updater. Credentials and transcripts are
never part of the seed.
_Avoid_: codex export, config copy (as for the Claude-home seed)

**Claude-home seed**:
The versioned, declarative source of claude-home's config, authored in the
private agent-ops-infra repo (`provision/claude-home/`) and converged onto the box by the
updater. Credentials and transcripts are never part of the seed.
_Avoid_: export, config copy (the seed is authored for the box, not exported
from a workstation)

**Spec**:
`specs/<date>-<slug>/spec.md`: the requirements and scenarios of one change,
written by the spec stage with `proposal.md` beside it; the plan stage adds
`design.md`. The folder is on the task branch for the plan review gate. The
review stage removes `proposal.md` and `design.md`, so main keeps only
`spec.md` of a change. No copy of a questionnaire or its answers is
committed; they stay under `.agent/`.

**Change log**:
What `specs/` is: one folder per past change, as decided then, never brought
up to date. The code and this file are the present state; where a spec and
the code disagree, the code wins. Every stage prompt says so.
_Avoid_: living spec, source of truth (for `specs/`)

**Repo skills**:
Skills scoped to a repository, declared in that repo's `.my-skills.json` and
synced by `@jesdi/skills-cli`. Distinct from process skills.

**Process skills**:
Repo-agnostic workflow skills that stage prompts invoke: `to-openspec`
(stage 1 in spec, stage 2 in plan, where it runs `red-team-data-model` and
`to-tickets`), `to-questionnaire`, `prototype` and `diagnosing-bugs` (spec),
`implement-spec` (implement, which owns `tdd` per ticket and its own
reviews), `review-diff` with `deep-quality-review` and
`resolving-merge-conflicts` (review). `review-page` builds the review page
(spec and plan). A fresh box needs `to-questionnaire` installed too.
`to-spec` is not a box skill: it is the
Mac tool that writes the design into a `spec-ready` issue body. They live in
the claude-home seed (agent-ops-infra, ADR 0003): the jesdi ones pinned in
its `.my-skills.json` and installed with `@jesdi/skills-cli`, the mattpocock
ones vendored as files (`make vendor-skills`); never a plugin, never carried
by project repositories.

**Base**:
The branch a task works against: it branches from it, is reviewed and
rebased against it, and opens its PR into it. Read at claim from the first
`Base: <branch>` line of the issue body, `main` without one, and never
changed after the claim. A base that is not a branch on origin, or a line
that names no valid branch, leaves the issue waiting in Ready with one ping
per branch (ADR 0006).
_Avoid_: target branch, PR base (in prose)

**Integration branch**:
A `feat/<name>` branch that collects the increments of one all-at-once
cut-over: each increment is a task whose base it is, and one final PR merges
it into main. Wayfinder or the operator creates, rebases and merges it; the
dispatcher never does.
_Avoid_: feature branch, epic branch

**Stale serve**:
Returning previously fetched issue descriptions or rank rows after a failed
`gh` probe. The payload and its original fetch timestamp stay unchanged; a
rank answer reports `stale=True`.

**Negative cache**:
A cached cold failure: an issue description with a nonempty `error`, or empty
rank rows with `stale=True`. It limits repeat `gh` calls until the entry's
retry window expires.

**Re-probe window**:
The time after a failed `gh` call finishes during which the console serves
the cached answer without another `gh` call. Descriptions use 300 seconds
after a stale serve or 30 seconds after a cold failure; rank rows use 15
seconds. The payload timestamp still names the earlier fetch.

**Answered page**:
The request page (plan review or questionnaire) with one submission's answers
filled in, every control disabled, and any answer that lands on no input
listed as text. The dispatcher captures it into the archive as
`review-answers` or `questionnaire-answers` when it records the submission;
only the next submission of the same kind replaces it.
_Avoid_: answers file (the JSON the session reads), answers artifact as JSON

## Loop-policy ownership

**Single owner**: `dispatcher/loops.py` owns all round accounting, cap arithmetic, and reset scopes.
`dispatcher/state.py` remains the serialisation owner; loops depends on state, never the reverse.
The dispatcher owns I/O and the one round-effect executor `_apply_loop_decision` (injected callable:
`park_exhausted`). Nothing outside `loops.py` may mutate `*_rounds` fields at runtime; defaults and
serialisation fields in `state.py` are exempt, as is read-only presentation of the counters.

**Three distinct questions** — kept separate by design:

1. *(Task state machine)* What work is next?
2. *(Loop policy)* Is another fix attempt allowed? — owned by `loops.py`.
3. *(Execution-admission policy)* Which suitable model/runtime has allowance, or should it
   wait?

A non-exhausted loop decision is eligibility to *retry*, not permission to launch. The usage gate
(admission) and capacity still decide when launch happens.

**Reset causes** describe logical work boundaries (new stage, operator intervention, new PR
cycle). A replacement process, model switch, or subscription reset is **not** by itself a fresh
fix-loop allowance.

**Execution admission** (question 3) is the `admit` callable each pass builds
from `dispatcher/usage.py::admits`: a verdict per `provider/model` from the
provider's windows, asked at every spawn site about the model that spawn
launches. Usage collectors are `usage_providers.py`
adapters, one per provider. The dispatcher fetches only the providers the
model policy references; the console also shows any other provider whose
adapter reads (Codex run by hand), and nothing admits on that reading. Loop policy stays independent of all of it: waiting for
headroom does not spend a fix round, and a denial for one provider never
prevents considering another. The router is `dispatcher/state.py::launch_entries`: the dispatcher launches the first admitted entry of the task track for the stage, tried in the order `dispatcher/priority.py::order` gives for the priority mode (a fixed mode: that provider's entries first; auto: a session-bound provider's entries first, then highest required pace); labels and board effort are not routing inputs. Each provider has a runtime (`dispatcher/runtimes.py`); a stage never
changes provider, so cross-runtime session continuation is excluded by rule,
not pending. See docs/specs/2026-09-24-codex-runtime-design.md.

A model-limited queue candidate or claimed task may carry a durable, one-shot
execution override. Queue claims and active stage transitions store it under
`execution-overrides/`; a parked task carries it through the existing resume
intent and `TaskState.resume_model_override` / `resume_bypass_usage`. The
requested model must belong to the project's configured policy. A wake that
names no model launches on a stored execution override; a wake that names
one wins, and the stored override is used up with that launch. The choice
survives ordinary capacity, slot, or provisioning denial and is consumed only
after the selected session starts. A usage bypass applies to that launch only;
it never bypasses box capacity or slot allocation.

## Operator-request ownership

**Durable spec reference**: `TaskState.spec_path` — the spec folder's `spec.md`, recorded when the spec
session reports done, retained across plan / AWAITING-PLAN-REVIEW / implement / review / PR-OPEN /
address-review. Worktree-relative path.

**Operator request** = `TaskState.operator_request`: `None` (no request),
`{"kind": "plan-approval", "path": "<worktree-relative path>"}` (the plan session's review page,
`.agent/review.html`), or `{"kind": "answers", "path": "<worktree-relative path>"}`. An `answers`
request's `fingerprint` is the SHA-256 of the page bytes when it is armed (`artifacts.page_revision`;
"" for a page that fails the shape check, which matches no intent).
The console calls the fingerprint `revision`; an `answers` intent must name it, and the revision on disk
must still match when the intent is drained. The dispatcher owns its lifecycle writes:

- Establish on entering AWAITING-PLAN-REVIEW (plan-approval).
- Set answers kind when a valid answers artifact is signalled.
- Clear on: successful resume, stage transition, ordinary+exhaustion park, terminal stage, CI/login supersede.
- Retain on admission denial (resources unavailable at wake time).
- Clear when the session at the gate reports `working` (it reworks the plan on feedback).
- Clear when the plan signal is bounced (`_retry_stage`).
- A plan-approval request is bound to one plan revision: its `fingerprint` is a digest over the
  review page, the ticket files and the spec folder's `spec.md`, `proposal.md` and `design.md`, taken
  when it is armed (`artifacts.plan_revision`; not sent to the console). A ready report at the gate
  that names another revision or another page path clears the request and is a new review
  round; a request with no fingerprint matches no plan. Every file is read without following a
  symlink and without blocking, up to 1 MB: a file that cannot be read that way makes the revision
  unavailable, which clears the request and has the outcome of a failed ticket check.
- Re-arm on a ready report at the gate with no request armed for that plan: a new review round
  (ticket check, publish, notification, fresh grace clock). The grace clock runs for an armed
  request only. The ticket check runs on every ready report that is not for the armed revision.
- A task at the gate gets 2 unattended rounds (`unattended_rounds`, owned by `dispatcher/loops.py`:
  respawns of a dead session plus new rounds since the operator last acted; the round that answers
  an operator reply is not counted). The next round parks the task for review with the request
  armed; a dead session with the rounds used up parks it with a message that claims no ready plan.

**Gate skip**: the dispatcher alone skips the plan review gate (`machine._skips_gate`), on the first
ready report of a task, when all of these hold: the task's own track is gate-free (`plan_review: false`;
a track the ready report names does not count), `TaskState.asked` is false (neither the spec session
nor the plan session parked for answers), and the report's `open_questions` is the integer 0, its
`artifact` is `.agent/review.html`, and that page confirms the count (its number of
`data-q` question blocks is 0; `artifacts.count_open_questions`). A missing or malformed count or
page, or one that fails the shape check, means "the gate applies". The ticket check and
the spec folder publish run as at the gate, then implement starts in the same pass;
no review notification, no request. `TaskState.gated` is set at gate entry, and when a dead
gate session is respawned, and never cleared: a task that waited once never skips, also after a respawn
puts it back in the plan stage.

The web layer READS `operator_request`; it never infers a request from park state.

**Endpoint and UI**: one `/api/task/{repository}/{issue}/request` → `OperatorRequest | null` with a
discriminated `readable | unavailable` content union. One `RequestPanel` + media renderer in the
frontend. Approval is only possible on a `readable` plan-approval request.

**Retired fields are dropped on load; nothing else is converted**: `state._read` drops the
retired task fields (`pending_reply`, `artifact`, `ticket_cursor`, `ticket_tracks`,
`ticket_names`, `ticket_without_pick`) and rejects the retired
`awaiting-spec-review` stage and `spec-approval` kind. `read_stage_signal` is the one parser of
the session-written `.agent/stage.json`, for the dispatcher and the console.

**Three distinct questions** — kept separate by design:

1. *(Task state machine)* What work is next?
2. *(Operator-request lifecycle)* Is there a pending operator action, and what content does it need?
3. *(Loop policy)* Is another fix attempt allowed? — owned by `loops.py`.

Request handling must remain independent of loop comparisons, reset logic, model IDs, and provider names.

## Flagged ambiguities

- "Global skills" — ambiguous between the mac's `~/.claude` and the box's
  claude-home. The two are separate, independently authored configurations;
  say **mac config** or **claude-home seed**.

## Example dialogue

— "The spec stage failed: it couldn't find the to-questionnaire skill."
— "Then the claude-home seed is missing a process skill. Add it to
  `provision/skills-pins.json` in agent-ops-infra, run `make vendor-skills`, merge, and the updater converges the box; don't
  install anything on the box by hand."
— "Should I also add it to portfolio_eval's `.my-skills.json`?"
— "No — that's for repo skills. Process skills never ride project repositories."

## Task review artifacts

A **review artifact** is a named output used by a human to review the task or
by later sessions to guide the work: spec, prototype, diagram, questionnaire
and answers. Scratch files and logs are excluded.

Sessions maintain `.agent/artifacts.json` (`id`, `name`, worktree-relative
`path`) under the shared policy in `prompts/artifacts.md`. IDs and file paths
remain stable across revisions; entries survive stage and session changes.
HTML is self-contained. Sessions commit and push Markdown outside ignored
scratch directories; collection verifies the remote content before offering
a GitHub link. Spec publication retains its existing gate backstop.

`dispatcher/task_artifacts.py` owns collection, stored content, publication
references and cleanup. The store lives in `state_dir/artifacts/`, keyed by
both repository and issue. The web reads it through authenticated artifact routes.
Each artifact has a stable route which redirects to GitHub or serves isolated
content. Generated HTML/SVG has an opaque sandbox origin and no API access.
After merge, GitHub destinations use the last verified published commit,
because the task branch is deleted. Archived task details survive the normal
finished-task flush (done, failed and won't do, `done_retention_days` after
`terminal_at`; it also removes the worktree and local branch); archive entries
do not consume capacity or return to the board.

The **answers artifacts** (`review-answers`, `questionnaire-answers`) are the
**answered page**: the request page with the submitted answers filled in and
every control disabled (`dispatcher/answered_page.py`). The drain captures it
into the archive when it records a submission, from the page on disk at that
moment, so it outlives the worktree and the next round; drafts are not
captured, and a failed capture never holds back the answers file or the wake.
The item's `digest` is the SHA-256 of the answers file it was built from. The
collector never registers the raw answers files.

`TaskState.terminal_at` records the first transition into done, failed or
canceled. State serialization preserves that timestamp across unrelated
terminal writes and clears it on reopening. Collection cancels expiry for
active or parked tasks. Each dispatcher pass removes stored content 7 days
after the terminal transition; metadata, GitHub links and archived task context
remain. Task state owns archive serialization and normalizes legacy terminal
timestamps on read. `Sources` owns active-or-archived lookup and artifact
delivery resolution; web routes do not read the artifact filesystem directly. Failed-task worktrees remain available for autopsy under the existing
workspace policy; artifact cleanup only owns its stored copies.
