import { expect, test, type Page, type Route } from '@playwright/test'

// What the exam page gives screen readers to announce (exam-page-redesign requirement 14): the changes inside its live
// regions. This is not a screen reader, which can still treat a change its own way. Every exam response is made up.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const question = (id: string, more: object) => ({ id, type: 'text', tips: 0, tips_left: 3, assisted: false, thread: [], ...more })
const questions = [
  question('q1', { type: 'choice', prompt: 'What happens when a scan arrives twice?', options: ['It is stored twice', 'The second one is ignored'] }),
  question('q2', { prompt: 'Why is the parcel stored first?' }),
]
const view = (state: string, attempt: number, attempts: object[] = [], more: object = {}) => ({
  repo: 'acme/parcel-tracker', pr: 42, state, head_sha: '4f1c2ab'.padEnd(40, '0'), debt: false, detail: '', attempt, bypassed: null, tip_cap: 3, stats: { streak: 0, best: 0, xp: 0 }, exam: null, attempts, ...more,
})
const exam = { version: 1, repo: 'acme/parcel-tracker', pr: 42, head_sha: '4f1c2ab'.padEnd(40, '0'), chat: true, general: [], questions }
const open = (attempt: number, attempts: object[] = [], more: object = {}) => view('open', attempt, attempts, { exam, ...more })
const submitted = (attempt: number, passed: boolean | null) => ({
  attempt, general: [], chat: true, questions: questions.map((q) => ({ ...q, tips_left: null })),
  result: passed === null ? null : { passed, score: 1, max: 2, stars: passed ? 1 : 0, xp: 10, questions: [] },
})

/** Records each text that is added to a live region that was already on the page, each alert as it is added with its text
 *  (screen readers announce that too), and each status region that is added, with the text it already had. */
const WATCH = `
  window.announced = []
  const LIVE = '[role="status"], [role="alert"], [role="log"], [aria-live]'
  const kind = (el) => el.getAttribute('role') ?? 'live'
  new MutationObserver((records) => {
    const added = records.flatMap((r) => [...r.addedNodes])
    const isNew = (node) => added.some((n) => n.contains(node))
    const regions = new Set()
    for (const node of added.filter((n) => n.nodeType === 1 && n.isConnected)) {
      for (const el of [node, ...node.querySelectorAll('*')].filter((el) => el.matches(LIVE))) regions.add(el)
    }
    for (const el of regions) window.announced.push((kind(el) === 'alert' ? 'alert: ' : 'added ' + kind(el) + ': ') + el.textContent)
    const changed = new Set(records.flatMap((r) => (r.type === 'characterData' ? [r.target] : [...r.addedNodes])))
    for (const node of changed) {
      const region = (node.nodeType === 1 ? node : node.parentElement)?.closest(LIVE)
      if (!node.isConnected || !region || node === region || regions.has(region)) continue
      const whole = region.getAttribute('aria-atomic') !== 'false'
      if (![...changed].some((other) => other !== node && other.contains(node))) window.announced.push(kind(region) + ': ' + (whole ? region : node).textContent)
    }
  }).observe(document, { subtree: true, childList: true, characterData: true })
`
/** What was recorded since the last call. */
const announced = (page: Page) => page.evaluate('window.announced.splice(0)') as Promise<string[]>

/** Opens the page on what `first` serves. `show` serves something else, as the tab is shown again, until the page has it. */
async function openPage(page: Page, first: (route: Route) => unknown) {
  let serve = first
  await page.addInitScript(WATCH)
  await page.route(API, (route) => serve(route))
  await page.goto(PAGE)
  const show = async (next: object | ((route: Route) => unknown)) => {
    let reads = 0
    serve = (route) => {
      reads += 1
      return typeof next === 'function' ? (next as (route: Route) => unknown)(route) : route.fulfill({ json: next })
    }
    await expect(async () => {
      const read = page.waitForResponse(API, { timeout: 250 })
      await Promise.all([read, page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")])
      expect(reads).toBeGreaterThan(0)
    }).toPass({ intervals: [50] })
    await page.waitForFunction('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
  }
  return { show }
}
const failing = (route: Route) => route.fulfill({ status: 500, json: { detail: 'state unreadable' } })
const gone = (route: Route) => route.fulfill({ status: 404, json: { detail: 'no exam' } })
const FAILED_REFRESH = "Couldn't refresh. Your answers are still here."
const FOLLOW_UP = 'This will be a follow-up on the concepts you missed.'
const NEW_EXAM = "This is a new exam. Your earlier answers weren't carried over."

test('each state, notice and error is announced once, by the region that was there, and no change announces nothing', async ({ page }) => {
  test.slow()   // the exam is stale only 1 second after each read
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  const { show } = await openPage(page, async (route) => { await released; await route.fulfill({ json: view('new', 0) }) })
  await expect(page.getByText('loading exam…')).toBeVisible()
  expect(await announced(page)).toEqual(['added status: loading exam…'])
  const region = await page.getByRole('status').elementHandle()
  release()
  await expect.poll(() => announced(page)).toEqual(["status: Exam requestedThe server hasn't read the pull request yet."])

  const steps: [object, string[]][] = [
    [view('generating', 0), ['status: Generating the exam…']],
    [open(1), ['status: The exam is open.']],
    [failing, [`status: ${FAILED_REFRESH}`]],
    [open(1, [], { bypassed: 'q1' }), []],
    [view('grading', 1, [submitted(1, null)]), ['status: Grading your answers…']],
    [failing, ["status: Couldn't refresh."]],
    [view('generating', 1, [submitted(1, false)]), [`status: Generating the exam…${FOLLOW_UP}`]],
    [open(2, [submitted(1, false)]), ['status: The exam is open.']],
    [view('grading', 2, [submitted(1, false), submitted(2, null)]), ['status: Grading your answers…']],
    [view('passed', 2, [submitted(1, false), submitted(2, true)]), ['status: The exam status is posted as success.']],
    [view('error', 2, [], { detail: 'the grader failed' }), ['alert: the grader failed']],
    [view('skipped', 0), ["status: Exam skippedThe owner's skip label is on this pull request."]],
    [view('disabled', 0), ["status: Exams are offThis repository's config turns exams off."]],
    [gone, ['alert: There is no exam for acme/parcel-tracker#42.']],
    [open(1, [], { debt: true }), ['status: The exam is open.']],
    [view('passed', 1, [submitted(1, true)], { debt: true }), ['status: The results are ready.']],
    [gone, ['status: The exam debt for acme/parcel-tracker#42 is cleared. Its learning records are kept.']],
  ]
  for (const [next, expected] of steps) {
    await show(next)
    await expect.poll(() => page.evaluate('window.announced')).toEqual(expected)
    await announced(page)
    await show(next)   // the same again
    expect(await announced(page)).toEqual([])
    expect(await region!.evaluate((el) => el.isConnected)).toBe(true)
    await expect(page.getByRole('status')).toHaveCount(1)
  }
})

test('a failed first load is an alert, and the exam that loads after it is announced', async ({ page }) => {
  const { show } = await openPage(page, failing)
  await expect(page.getByText('exam unavailable: state unreadable')).toBeVisible()
  expect(await announced(page)).toEqual(['added status: loading exam…', 'alert: exam unavailable: state unreadable'])
  await show(open(1))
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  expect((await announced(page)).at(-1)).toBe('status: The exam is open.')
})

test('a restored draft and each new exam that takes the place of answers are announced, without their buttons', async ({ page }) => {
  const { show } = await openPage(page, (route) => route.fulfill({ json: open(1) }))
  for (const restored of [false, true]) {
    await expect(page.getByRole('radio').first()).toBeVisible()
    expect((await announced(page)).slice(1)).toEqual(['status: The exam is open.', ...(restored ? ['status: Draft restored from this browser'] : [])])
    if (restored) break
    await page.getByRole('radio').first().check()
    await page.reload()
  }
  await page.getByRole('radio').last().check()
  expect(await announced(page)).toEqual([])
  for (const sha of ['8', '9']) {
    await show(open(1, [], { head_sha: sha.repeat(40) }))
    await expect.poll(() => page.evaluate('window.announced')).toEqual([`status: ${NEW_EXAM}`])
    await announced(page)
    await page.getByRole('radio').first().check()
  }
  await page.route(`${API}/answers`, (route) => route.fulfill({ status: 500, json: { detail: 'grader unavailable' } }))
  await page.getByRole('textbox').fill('It retries once')
  expect(await announced(page)).toEqual([])
  for (let sent = 0; sent < 2; sent++) {   // each failure is announced, though its text is the same
    await page.getByRole('button', { name: 'Submit answers' }).click()
    await expect.poll(() => announced(page)).toEqual(['alert: grader unavailable'])
  }
})

test('no part of a reply is announced, and a reply that fails is one alert, also once it is saved and loses Retry', async ({ page }) => {
  const { show } = await openPage(page, (route) => route.fulfill({ json: open(1) }))
  const stream = (end: object) => ({
    contentType: 'text/event-stream', body: [...['Only ', 'before it ', 'is stored.'].map((delta) => ({ delta })), end].map((event) => `data: ${JSON.stringify(event)}\n\n`).join(''),
  })
  const card = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Question 1', exact: true }) })
  await card.getByRole('button', { name: 'Ask', exact: true }).click()
  await announced(page)
  const thread = []
  for (const [id, end] of [['t1', { status: 'done' }], ['t2', { status: 'failed', error: 'the reply stopped' }]] as const) {
    await page.route(`${API}/turns`, (route) => route.fulfill({ status: 202, json: { id } }))
    await page.route(`${API}/turns/${id}/stream`, (route) => route.fulfill(stream(end)))
    await card.getByRole('textbox').fill('Is a scan ever lost?')
    await card.getByRole('button', { name: 'Send' }).click()
    await expect(card.getByText('Only before it is stored.')).toHaveCount(id === 't1' ? 1 : 2)
    if (id === 't2') await expect(card.getByRole('button', { name: 'Retry' })).toBeVisible()
    expect(await announced(page)).toEqual(id === 't1' ? [] : ['alert: the reply stopped'])
    thread.push({ id, kind: 'question', message: 'Is a scan ever lost?', text: 'Only before it is stored.', error: null, ...end })
  }
  for (const chat of [true, false]) {
    await show(open(1, [], { exam: { ...exam, chat, questions: [{ ...questions[0], thread }, questions[1]] } }))
    await expect(card.getByRole('button', { name: 'Retry' })).toHaveCount(chat ? 1 : 0)
    await expect(card.getByText('the reply stopped')).toBeVisible()
  }
  expect(await announced(page)).toEqual([])
})
