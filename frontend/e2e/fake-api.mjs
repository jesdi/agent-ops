// Seeded fake backend for Playwright E2E. Serves frontend/dist with SPA
// fallback, the /api contract from mutable seed state, and SSE.
// POST /__control__/apply-intents plays the dispatcher:
// drains intents into the durable message queue (without resuming the starved
// task). POST /__control__/free-slot simulates a slot becoming available:
// the parked task resumes and all queued messages are delivered.
// POST /__control__/reset rebuilds every piece of mutable state (cards, ghosts,
// capacity, next claim, priority, messages, intents) from the same seed as
// startup, then pushes board and usage. Specs call it to stay isolated.
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = fileURLToPath(new URL('../dist/', import.meta.url))
const PORT = Number(process.env.FAKE_API_PORT ?? 8481) // reset-state.spec.ts starts fresh servers

const parkedCard = {
  issue: 42, repository: 'widget', project: 'widget', title: 'Fix login redirect',
  stage: 'implement', park: 'parked', park_reason: 'decision', column: 'parked', slot: -1,
  branch: 'fix/login-redirect', model: 'sonnet', park_note_pending: true,
  park_note: 'Should I use the staging redirect URL or prod?',
  feedback_pending: false,
  updated_at: '2026-07-25T10:00:00Z',
  // question-parked: container stopped, unit AND slot released
  consuming_capacity: false,
  claimed_at: '2026-07-25T09:00:00Z', cycle_seconds: null, score: null,
  undelivered_messages: 0, wake_blocked: true,
}

// Control route /__control__/seed-pinned adds these: a pinned task and a
// pinned task waiting on the usage gate (pinned_track + admission fields).
const pinnedCards = () => [
  { ...parkedCard, issue: 51, title: 'Rework the settings screen layout', stage: 'implement',
    park: '', park_reason: '', column: 'in-progress', slot: 1, model: 'claude-fable-5-1',
    track: 'frontend', pinned_track: 'frontend', park_note_pending: false,
    park_note: '', consuming_capacity: true, wake_blocked: false },
  { ...parkedCard, issue: 52, title: 'Rebuild the navigation bar for small screens', stage: 'implement',
    park: 'awaiting-wake', park_reason: '', column: 'parked', slot: -1, model: 'claude-fable-5-1',
    track: 'frontend', pinned_track: 'frontend', park_note_pending: false,
    park_note: '', consuming_capacity: false, wake_blocked: false,
    admission: {
      requested: { model: 'anthropic/claude-fable-5-1', provider: 'anthropic', admitted: false,
        note: 'anthropic week·Fable: 90% used, allowance 29%' },
      alternatives: [
        { model: 'anthropic/claude-opus-5', provider: 'anthropic', admitted: false, note: 'limited' },
        { model: 'anthropic/claude-sonnet-5', provider: 'anthropic', admitted: true, note: 'capacity available' },
        { model: 'openai/gpt-astra', provider: 'openai', admitted: true, note: 'capacity available' },
        { model: 'openai/gpt-sol', provider: 'openai', admitted: true, note: 'capacity available' },
      ],
      pinned_track: 'frontend',
    } },
]

const seedGhosts = () => [
  { number: 73, repository: 'widget', project: 'widget', title: 'Ship dark mode',
    url: 'https://github.com/jesdi/widget/issues/73', score: 8.5, boost: 0 },
  { number: 74, repository: 'widget', project: 'widget', title: 'Fix flaky test',
    url: 'https://github.com/jesdi/widget/issues/74', score: 3.5, boost: 0 },
]

const queued = () => state.board.columns.find((c) => c.key === 'queued')

// The exam of jesdi/general-skills#240 (exam.spec.ts): an open attempt 1 with a choice and a text question.
const EXAM = '/api/exam/jesdi/general-skills/240'
const SHA = 'a'.repeat(40)
const REPLIES = { tip: 'Look at what the lease stores.', question: 'Because main may have moved.', general: 'The lease expiry.' }
// A message that asks for the long diff gets an unbroken diff hunk, which overflows a narrow screen unless wrapped.
const LONG_DIFF = '+' + 'leaseCompareHeadShaAgainstBaseShaBeforeMerging'.repeat(8)
const replyTo = (body) => (body.message?.includes('long diff') ? LONG_DIFF : REPLIES[body.kind])
const seedExam = () => ({
  state: 'open', bypassed: null, general: [], attempts: [], turns: 0, hold: false, held: [], waiting: [],
  stats: { streak: 0, best: 0, xp: 0 },
  questions: [
    { id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare? Say whether it is the head SHA or the base SHA.', options: ['the head SHA', 'the base SHA'], tips: 0, tips_left: 3, assisted: false, thread: [] },
    { id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?', tips: 0, tips_left: 3, assisted: false, thread: [] },
  ],
})

function examView() {
  const e = state.exam
  return {
    repo: 'jesdi/general-skills', pr: 240, state: e.state, head_sha: SHA, debt: false, detail: '',
    attempt: 1, bypassed: e.bypassed, attempts: e.attempts, tip_cap: 3, stats: e.stats,
    exam: e.state === 'open'
      ? { version: 1, repo: 'jesdi/general-skills', pr: 240, head_sha: SHA, questions: e.questions, general: e.general, chat: true }
      : null,
  }
}

// q2's explanation and hunk, which the result shows once it lost points or was bypassed.
const BASE_KEY = {
  explanation: 'Main can move between grading and merge, so the merge rechecks the base SHA.',
  hunk: '@@ -40,2 +40,3 @@ def merge(pr):\n     lease = take_lease(pr)\n+    recheck_base(pr.base_sha)\n     push(pr)',
}

// Submitted: grading first, then a failed result that gives q2 half the points (a bypassed q2 is left out of them).
function submitExam() {
  const e = state.exam
  const bypassed = e.bypassed === 'q2'
  const questions = [
    { id: 'q1', concept: 'the lease SHA', points: 1, help: e.questions[0].assisted ? 'assisted' : null },
    bypassed
      ? { id: 'q2', concept: 'the base recheck', points: null, help: 'bypassed', ...BASE_KEY }
      : { id: 'q2', concept: 'the base recheck', points: 0.5, help: e.questions[1].assisted ? 'assisted' : null, feedback: 'misses that main may have moved', ...BASE_KEY },
  ]
  // the submitted attempt takes no more tips, and stays open to chat
  e.attempts = [{ attempt: 1, general: e.general, questions: e.questions.map((q) => ({ ...q, tips_left: null })), chat: true, result: null }]
  e.state = 'grading'
  setTimeout(() => {
    const xp = 10   // one question right either way: a partial or a bypass earns none
    e.attempts[0].result = { passed: bypassed, score: bypassed ? 1 : 1.5, max: bypassed ? 1 : 2, stars: bypassed ? 3 : 0, xp, questions }
    e.stats.xp += xp
    e.state = bypassed ? 'passed' : 'generating'
  }, 300)
}

// q1's key: the base SHA. A check locks the answer, marks it and keeps the streak; it takes no tip from then on.
const LEASE_KEY = {
  correct_answer: 1, explanation: 'The lease records the base SHA, so a merge can tell when main moved.',
  hunk: '@@ -12,2 +12,3 @@ def take_lease(pr):\n     lease = Lease(pr.number)\n+    lease.sha = pr.base_sha\n     return lease',
}
function checkExam({ question, answer }) {
  const e = state.exam
  const q = e.questions.find((x) => x.id === question)
  if (!q || q.type !== 'choice') return false
  const correct = answer === LEASE_KEY.correct_answer
  q.checked = { answer, correct, ...LEASE_KEY }
  q.tips_left = null
  e.stats.streak = correct ? e.stats.streak + 1 : 0
  e.stats.best = Math.max(e.stats.best, e.stats.streak)
  return true
}

function examTurn(body) {
  const e = state.exam
  // Held (POST /__control__/hold-turns): the turn is running with no stored reply until /__control__/release-turns.
  const held = !!e.hold
  const turn = { id: `t${++e.turns}`, kind: body.kind, message: body.message ?? '', text: held ? '' : replyTo(body), full: replyTo(body), status: held ? 'running' : 'done', error: null }
  if (held) e.held.push(turn)
  const q = e.questions.find((x) => x.id === body.question)
  if (body.kind === 'general') e.general.push(turn)
  else if (q) {
    q.thread.push(turn)
    // A tip or a thread reply marks the question assisted (spec requirement 6).
    if (body.kind === 'tip') { q.tips += 1; q.tips_left -= 1 }
    q.assisted = true
  }
  return turn
}

// Fresh objects on every call: startup and reset share it, so mutations
// never leak into a later seed.
const seedState = () => ({
  board: {
    columns: [
      { key: 'needs-review', title: 'Needs review', zone: 'needs-you', cards: [], ghosts: [] },
      { key: 'pr-open', title: 'PR review', zone: 'needs-you', cards: [], ghosts: [] },
      { key: 'parked', title: 'Parked', zone: 'needs-you', cards: [{ ...parkedCard }], ghosts: [] },
      { key: 'failed', title: 'Failed', zone: 'needs-you', cards: [], ghosts: [] },
      { key: 'stalled', title: 'Stalled on budget', zone: 'needs-you', cards: [], ghosts: [] },
      { key: 'queued', title: 'Queued', zone: 'pipeline', cards: [], ghosts: seedGhosts() },
      { key: 'in-progress', title: 'In progress', zone: 'pipeline', cards: [], ghosts: [] },
      { key: 'awaiting-ci', title: 'Awaiting CI', zone: 'pipeline', cards: [], ghosts: [] },
      { key: 'resuming', title: 'Resuming', zone: 'pipeline', cards: [], ghosts: [] },
      { key: 'done', title: 'Done', zone: 'pipeline', cards: [], ghosts: [] },
      { key: 'wont-do', title: 'Wont do', zone: 'pipeline', cards: [], ghosts: [] },
    ],
    capacity: { active: 0, capacity: 3, slots_used: 0, max_slots: 5, slots_held: [] },
    queue_stale: false,
    median_cycle_seconds: 7200,
    next_claim: {
      verdict: 'will-claim',
      next_pass_eta: new Date(Date.now() + 6 * 60_000).toISOString(),
      next_issue: 73, next_repository: 'widget', minutes_to_reset: 0, blocked_by: '',
    },
  },
  queue: { repositories: [] },
  usage: {
    providers: [
      {
        provider: 'anthropic', source: 'oauth',
        windows: [
          { kind: 'session', scope: null, used: 0.4, allowance: 0.8, headroom: 0.4, minutes_to_reset: 120, severity: 'ok', required_pace: null },
          { kind: 'weekly', scope: null, used: 0.13, allowance: 0.289, headroom: 0.159, minutes_to_reset: 7320, severity: 'ok', required_pace: 5.6 },
        ],
      },
      {
        provider: 'openai', source: 'oauth',
        windows: [
          { kind: 'weekly', scope: null, used: 0.2, allowance: 0.289, headroom: 0.089, minutes_to_reset: 7320, severity: 'ok', required_pace: 1.0 },
        ],
      },
    ],
    gate: {
      model: 'claude-opus-4-8', provider: 'anthropic', admitted: true,
      note: 'anthropic week: 13% used, allowance 29%, headroom 16 pts, resets in 5d 2h',
      minutes_to_reset: 7320,
      binding: { kind: 'weekly', scope: null, used: 0.13, allowance: 0.289, headroom: 0.159, minutes_to_reset: 7320, severity: 'ok', required_pace: 5.6 },
    },
    priority: { mode: 'auto', options: ['auto', 'anthropic', 'openai'], first: 'anthropic', pinned: [] },
  },
  failures: { quarantined: [], fingerprints: [] },
  history: { events: [] },
  intents: [],
  // issue -> [{ id, text, actor, created_at, delivered_at }]
  messages: {},
  services: {
    now: '2026-11-24T10:12:00+00:00',
    config_installed: true,
    managed: [{
      id: 'agent-ops-dispatcher', name: 'Dispatcher pass', description: 'Dispatcher pass',
      state: 'active', running: false, schedule: 'every 5 min', read_only: false,
      last_run: { at: '2026-11-24T10:08:00+00:00', duration_seconds: 27 },
      next_run: '2026-11-24T10:13:00+00:00',
      recent_runs: [{ at: '2026-11-24T10:08:00+00:00', duration_seconds: 27, result: 'success' }],
      upcoming: ['2026-11-24T10:13:00+00:00', '2026-11-24T10:18:00+00:00', '2026-11-24T10:23:00+00:00'],
    }],
    read_only: [{
      id: 'secret-cache-refresh', name: 'Secret cache refresh', description: 'Secret cache refresh',
      state: 'active', running: false, schedule: '00:00, 12:00 UTC', read_only: true,
      last_run: { at: '2026-11-24T00:00:00+00:00', duration_seconds: 3 },
      next_run: '2026-11-24T12:00:00+00:00',
      recent_runs: [], upcoming: ['2026-11-24T12:00:00+00:00'],
    }],
  },
  exam: seedExam(),
})

const state = seedState()

function messageViews(issue) {
  const stored = (state.messages[issue] ?? []).map((m) => ({
    ...m, state: m.delivered_at ? 'delivered' : 'queued',
  }))
  // Mirrors read_model.message_views: a textless pending intent (the Resume
  // button posts `{}`) is not a message and renders no bubble.
  const sending = state.intents
    .filter((i) => i.issue === issue && (i.action === 'reply' || i.action === 'resume'))
    .filter((i) => (i.text ?? '').trim() !== '')
    .map((i, n) => ({
      id: `intent-${n}`, text: i.text ?? '', actor: i.actor,
      created_at: i.created_at, delivered_at: '', state: 'sending',
    }))
  return [...stored, ...sending]
}

function contractFor(card) {
  if (!card) return 'will deliver when this task is claimed'
  if (card.stage === 'done' || card.stage === 'failed') {
    return 'will deliver if this task restarts'
  }
  if (card.park !== '') {
    return card.wake_blocked
      ? 'will deliver when the session resumes — waiting for a free slot'
      : 'will deliver when the session resumes'
  }
  return 'will deliver at the next session boundary — this session is still running'
}

function taskDetail(repository, issue) {
  const card = state.board.columns
    .flatMap((c) => c.cards)
    .find((c) => c.repository === repository && c.issue === issue)
  if (!card) return null
  return {
    card,
    messages: messageViews(issue),
    delivery_contract: contractFor(card),
    // A real pane tail is far taller than the console: the latest
    // interaction is at the bottom.
    pane_tail: Array.from({ length: 80 }, (_, i) => `tool output line ${i + 1}`).join('\n')
      + '\n? Should I use the staging redirect URL or prod?\n> ',
    session_alive: true,
    worktree: `/home/agent/worktrees/task-${issue}`,
    ci_run_id: 0, effort: 3, labels: ['auto'],
    timeline: [],
  }
}

const sseClients = new Set()
const push = (changed) => {
  for (const res of sseClients) {
    res.write(`data: ${JSON.stringify({ changed })}\n\n`)
  }
}

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const json = (code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  if (url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    res.write(':\n\n')
    sseClients.add(res)
    req.on('close', () => sseClients.delete(res))
    return
  }
  if (url.pathname === '/api/board/snapshot') {
    // Like the real one: local state only, so no ranking and no ghosts.
    const { columns, capacity, median_cycle_seconds } = state.board
    return json(200, {
      columns: columns.map((c) => ({ ...c, ghosts: [] })), capacity, median_cycle_seconds,
    })
  }
  if (url.pathname === '/api/board') return json(200, state.board)
  // A second, paused project with no work: the board shows it as a tab.
  if (url.pathname === '/api/projects') return json(200, { projects: [
    { name: 'widget', paused: false, repositories: ['widget'] },
    { name: 'gadgets', paused: true, repositories: ['gadget', 'gizmo'] },
  ] })
  if (url.pathname === '/api/queue') return json(200, state.queue)
  if (url.pathname === '/api/usage') return json(200, state.usage)
  if (url.pathname === '/api/services') return json(200, state.services)
  if (/^\/api\/services\/[^/]+\/(run|stop|retry)$/.test(url.pathname) && req.method === 'POST') return json(200, {})
  const sched = url.pathname.match(/^\/api\/services\/([^/]+)\/schedule$/)
  if (sched && req.method === 'PUT') {
    const job = state.services.managed.find((j) => j.id === sched[1])
    if (job) job.change = { state: 'applying', pr: 1, url: null }
    return json(200, {})
  }
  const flip = url.pathname.match(/^\/api\/services\/([^/]+)\/(pause|resume)$/)
  if (flip && req.method === 'POST') {
    const job = state.services.managed.find((j) => j.id === flip[1])
    if (job) job.state = flip[2] === 'pause' ? 'paused' : 'active'
    return json(200, {})
  }
  if (url.pathname === '/api/failures') return json(200, state.failures)
  if (url.pathname === '/api/history') return json(200, state.history)
  if (url.pathname === '/api/pending-intents') {
    return json(200, { intents: state.intents })
  }
  // Task routes are keyed by (repository, issue), mirroring web/app.py.
  const detailMatch = url.pathname.match(/^\/api\/task\/([^/]+)\/(\d+)$/)
  if (detailMatch && req.method === 'GET') {
    const detail = taskDetail(detailMatch[1], Number(detailMatch[2]))
    return detail ? json(200, detail) : json(404, { detail: 'unknown task' })
  }
  if (/^\/api\/task\/[^/]+\/\d+\/artifacts$/.test(url.pathname)) {
    return json(200, { items: [], expires_at: '', expired: false })
  }
  if (/^\/api\/task\/[^/]+\/\d+\/request$/.test(url.pathname)) return json(200, null)
  const descMatch = url.pathname.match(/^\/api\/task\/([^/]+)\/(\d+)\/description$/)
  if (descMatch && req.method === 'GET') {
    const repository = descMatch[1]
    const n = Number(descMatch[2])
    // Mirror real backend precedence: claimed task first, then queue ghost,
    // then 404 — identical to web/app.py task_description().
    const claimedCard = state.board.columns
      .flatMap((c) => c.cards)
      .find((c) => c.repository === repository && c.issue === n)
    if (claimedCard) {
      return json(200, {
        title: claimedCard.title,
        body: `## Goal\nBody of issue ${n}.`,
        url: `https://github.com/jesdi/widget/issues/${n}`,
        fetched_at: new Date().toISOString(), error: '',
      })
    }
    const ghost = queued().ghosts.find(
      (g) => g.repository === repository && g.number === n)
    if (ghost) {
      return json(200, {
        title: ghost.title, body: `## Goal\nBody of issue ${n}.`,
        url: ghost.url, fetched_at: new Date().toISOString(), error: '',
      })
    }
    return json(404, { detail: `issue ${n} is neither a task nor on any queue` })
  }
  const intentMatch = url.pathname.match(
    /^\/api\/task\/([^/]+)\/(\d+)\/(reply|park|kill|cancel|retry|resume)$/,
  )
  if (intentMatch && req.method === 'POST') {
    const repository = intentMatch[1]
    const issue = Number(intentMatch[2])
    const action = intentMatch[3]
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let text = ''
      try { text = (JSON.parse(body || '{}').text) ?? '' } catch { /* no body */ }
      state.intents.push({
        action, repository, issue, actor: 'dev@localhost', text,
        created_at: new Date().toISOString(),
      })
      push(['board'])
      json(202, { status: 'pending',
                  intent: `${Date.now()}-${repository}-${issue}-${action}` })
    })
    return
  }
  if (url.pathname === '/api/queue/boost' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let parsed
      try { parsed = JSON.parse(body) } catch {
        json(400, { detail: 'invalid json body' }); return
      }
      const { issue, amount } = parsed
      const g = queued().ghosts.find((x) => x.number === issue)
      if (g) {
        g.boost += amount
        queued().ghosts.sort((a, b) => b.boost - a.boost || b.score - a.score)
        state.board.next_claim = { ...state.board.next_claim, next_issue: queued().ghosts[0].number }
      }
      push(['board', 'queue'])
      json(200, { ok: true, reason: 'boosted' })
    })
    return
  }
  if (url.pathname === '/api/priority' && req.method === 'POST') {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      let mode
      try { mode = JSON.parse(body).mode } catch { /* falls through to 422 */ }
      const p = state.usage.priority
      if (!p.options.includes(mode)) {
        json(422, { detail: `unknown priority mode: ${mode}` }); return
      }
      p.mode = mode
      p.first = mode === 'auto' ? 'anthropic' : mode
      push(['usage'])
      json(200, { ok: true, mode }) // what the real backend answers
    })
    return
  }
  if (url.pathname === '/api/queue/next' && req.method === 'POST') {
    return json(200, { ok: true, reason: 'queued next' })
  }
  if (url.pathname === '/api/queue/ready' && req.method === 'POST') {
    return json(200, { ok: true, reason: 'marked ready' })
  }
  if (url.pathname.startsWith(EXAM)) {
    const sub = url.pathname.slice(EXAM.length)
    const streamMatch = sub.match(/^\/turns\/([^/]+)\/stream$/)
    if (streamMatch && req.method === 'GET') {
      const turn = [...state.exam.general, ...state.exam.questions.flatMap((q) => q.thread)].find((t) => t.id === streamMatch[1])
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      if (turn && state.exam.held.includes(turn)) {
        const full = turn.full
        res.write(`data: ${JSON.stringify({ delta: full.slice(0, 9) })}\n\n`)
        state.exam.waiting.push(() => {
          turn.text = full; turn.status = 'done'
          res.end(`data: ${JSON.stringify({ delta: full.slice(9) })}\n\ndata: ${JSON.stringify({ status: 'done' })}\n\n`)
        })
        return
      }
      res.end(`data: ${JSON.stringify({ delta: turn?.text ?? '' })}\n\ndata: ${JSON.stringify({ status: 'done' })}\n\n`)
      return
    }
    if (sub === '' && req.method === 'GET') return json(200, examView())
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      const b = JSON.parse(body || '{}')
      if (sub === '/turns') return json(202, { id: examTurn(b).id })
      if (sub === '/bypass') {
        state.exam.bypassed = req.method === 'POST' ? b.question : null
        return json(200, examView())
      }
      if (sub === '/check') return checkExam(b) ? json(200, examView()) : json(422, { detail: 'only a choice can be checked' })
      if (sub === '/answers') { submitExam(); return json(200, examView()) }
      json(404, { detail: 'not found' })
    })
    return
  }
  if (url.pathname.startsWith('/api/')) {
    return json(404, { detail: 'not found' })
  }
  if (url.pathname === '/__control__/reset' && req.method === 'POST') {
    Object.assign(state, seedState())
    push(['board', 'usage'])
    return json(200, { ok: true })
  }
  if (url.pathname === '/__control__/hold-turns' && req.method === 'POST') {
    state.exam.hold = true
    return json(200, { ok: true })
  }
  if (url.pathname === '/__control__/release-turns' && req.method === 'POST') {
    state.exam.hold = false
    state.exam.waiting.splice(0).forEach((finish) => finish())
    return json(200, { ok: true })
  }
  if (url.pathname === '/__control__/seed-pinned' && req.method === 'POST') {
    state.usage.priority = { ...state.usage.priority, pinned: ['security', 'architecture', 'frontend'] }
    const col = (key) => state.board.columns.find((c) => c.key === key)
    for (const c of pinnedCards()) col(c.column).cards.push(c)
    push(['board', 'usage'])
    return json(200, { ok: true })
  }
  if (url.pathname === '/__control__/apply-intents' && req.method === 'POST') {
    for (const i of state.intents) {
      if (i.action !== 'reply' && i.action !== 'resume') continue
      // Mirrors _queue_message: blank text never enters the durable queue.
      if ((i.text ?? '').trim() === '') continue
      const list = state.messages[i.issue] ?? (state.messages[i.issue] = [])
      list.push({ id: `m${list.length + 1}`, text: i.text ?? '',
                  actor: i.actor, created_at: i.created_at, delivered_at: '' })
    }
    state.intents = []
    for (const col of state.board.columns) {
      for (const c of col.cards) {
        c.undelivered_messages =
          (state.messages[c.issue] ?? []).filter((m) => !m.delivered_at).length
      }
    }
    push(['board', 'history'])
    return json(200, { ok: true })
  }

  if (url.pathname === '/__control__/free-slot' && req.method === 'POST') {
    // A slot frees: the parked card resumes and everything queued is
    // delivered and stamped — the second half of the real dispatcher pass.
    const stamp = new Date().toISOString()
    for (const list of Object.values(state.messages)) {
      for (const m of list) if (!m.delivered_at) m.delivered_at = stamp
    }
    const parked = state.board.columns.find((c) => c.key === 'parked')
    const inProgress = state.board.columns.find((c) => c.key === 'in-progress')
    inProgress.cards.push(...parked.cards.map((c) => ({
      ...c, column: 'in-progress', park: '', consuming_capacity: true,
      slot: 0, wake_blocked: false, undelivered_messages: 0,
    })))
    parked.cards = []
    state.board.capacity = {
      ...state.board.capacity, active: inProgress.cards.length,
      slots_used: 1, slots_held: [0],
    }
    push(['board', 'history'])
    return json(200, { ok: true })
  }

  // Static dist with SPA fallback (mirrors the plan-2 backend).
  let file = join(DIST, url.pathname === '/' ? 'index.html' : url.pathname.slice(1))
  if (!existsSync(file)) file = join(DIST, 'index.html')
  res.writeHead(200, {
    'Content-Type': MIME[extname(file)] ?? 'application/octet-stream',
  })
  res.end(await readFile(file))
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(`fake api serving ${DIST} on http://127.0.0.1:${PORT}`)
})
