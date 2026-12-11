import { expect, test, type Locator, type Page, type Route } from '@playwright/test'

// The exam page in its own states and failures (exam-page-redesign). Every exam response is routed here, and made up.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const SHA = '4f1c2ab'.padEnd(40, '0')
const Q1 = 'What happens to a parcel whose scan arrives twice?'
const Q2 = 'Why is the parcel stored before the courier is called?'
const question = <T extends object>(q: T) => ({ tips: 0, tips_left: 3, assisted: false, thread: [], ...q })
const view = {
  repo: 'acme/parcel-tracker', pr: 42, state: 'open', head_sha: SHA, debt: false, detail: 'attempt 1, 2 questions',
  attempt: 1, bypassed: null, attempts: [], tip_cap: 3, stats: { streak: 0, best: 0, xp: 0 },
  exam: {
    version: 1, repo: 'acme/parcel-tracker', pr: 42, head_sha: SHA, chat: true, general: [],
    questions: [
      question({ id: 'q1', type: 'choice', prompt: Q1, options: ['It is stored twice', 'The second scan is ignored'] }),
      question({ id: 'q2', type: 'text', prompt: Q2 }),
    ],
  },
}

const served = (route: Route) => route.fulfill({ json: view })
const FAILURES: Record<string, (route: Route) => Promise<void>> = {
  'a 500': (route) => route.fulfill({ status: 500, json: { detail: 'state unreadable' } }),
  'a network error': (route) => route.abort('connectionfailed'),
}

/** A background refresh, as a real one starts: the tab is shown again, once the exam is stale. */
async function refresh(page: Page) {
  await expect(async () => {
    const read = page.waitForRequest(API, { timeout: 500 })
    await Promise.all([read, page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")])
  }).toPass()
}

async function fillIn(page: Page) {
  await page.getByRole('radio', { name: 'The second scan is ignored' }).check()
  await page.getByRole('textbox', { name: Q2 }).fill('It retries once')
  await page.getByRole('button', { name: 'Ask', exact: true }).first().click()
  await page.getByRole('textbox', { name: 'Message about this question' }).fill('Is a scan ever lost?')
}

/** Soft, so a failure reports each of the three that is gone, and short, so six of them fit in one test's time. */
const kept = expect.configure({ soft: true, timeout: 1000 })
async function expectKept(page: Page) {
  await kept(page.getByRole('radio', { name: 'The second scan is ignored' })).toBeChecked()
  await kept(page.getByRole('textbox', { name: Q2 })).toHaveValue('It retries once')
  await kept(page.getByRole('textbox', { name: 'Message about this question' })).toHaveValue('Is a scan ever lost?')
}

for (const [failure, fail] of Object.entries(FAILURES)) {
  test(`a refresh that gets ${failure} keeps the answers and the unsent message`, async ({ page }) => {
    let respond = served
    await page.route(API, (route) => respond(route))
    await page.goto(PAGE)
    await fillIn(page)
    await expectKept(page)

    respond = fail
    await refresh(page)
    // the page has taken the failure in, whichever way it shows it
    await expect(page.getByText(/exam unavailable|Couldn't refresh/)).toBeVisible()
    await expectKept(page)

    respond = served
    await refresh(page)
    await expect(page.getByText(/exam unavailable|Couldn't refresh/)).toBeHidden()
    await expect(page.getByText(Q1)).toBeVisible()
    await expectKept(page)
  })
}

test('a failed refresh says so, and Try again takes the notice away and keeps everything', async ({ page }) => {
  let respond = served
  await page.route(API, (route) => respond(route))
  await page.goto(PAGE)
  await fillIn(page)
  respond = FAILURES['a 500']!
  await refresh(page)
  await expect(page.getByText("Couldn't refresh. Your answers are still here.", { exact: true })).toBeVisible()
  respond = served
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByText(/Couldn't refresh/)).toBeHidden()
  await expectKept(page)
})

test('coming back within 1 second waits for a new read, not the exam read before', async ({ page }) => {
  let reads = 0
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route(API, async (route) => {
    reads += 1
    if (reads > 1) await released
    await served(route)
  })
  await page.goto(PAGE)
  await expect(page.getByText(Q1)).toBeVisible()
  // in one go, so it takes far less than the 1 second the first view stays fresh
  await page.evaluate(`(async () => {
    document.querySelector('a[href="/exam-debt"]').click()
    while (document.body.innerText.includes('Exam for acme')) await new Promise((r) => setTimeout(r, 10))
    history.back()
  })()`)
  await expect(page.getByText('loading exam…')).toBeVisible()
  await expect.poll(() => reads).toBe(2)
  await expect(page.getByText(Q1)).toBeHidden()
  release()
  await expect(page.getByText(Q1)).toBeVisible()
})

const THREADS: Record<string, (page: Page) => Promise<{ thread: Locator; box: Locator }>> = {
  'a question thread': async (page) => {
    const thread = page.getByRole('listitem').filter({ hasText: Q1 })
    await thread.getByRole('button', { name: 'Ask', exact: true }).click()
    return { thread, box: thread.getByRole('textbox', { name: 'Message about this question' }) }
  },
  'the general chat': async (page) => {
    await page.getByRole('button', { name: 'Chat', exact: true }).click()
    const thread = page.getByRole('complementary', { name: 'General chat' })
    return { thread, box: thread.getByRole('textbox', { name: 'Message to the general chat' }) }
  },
}

for (const [place, open] of Object.entries(THREADS)) {
  test(`a finished reply stays in ${place} when the refresh after it fails, until Try again brings the saved one`, async ({ page }) => {
    const message = 'Is a scan ever lost?'
    const saved = { id: 't1', kind: place === 'the general chat' ? 'general' : 'question', message, text: 'Only before it is stored.', status: 'done', error: null }
    const [first, ...others] = view.exam.questions
    const after = { ...view, exam: saved.kind === 'general'
      ? { ...view.exam, general: [saved] }
      : { ...view.exam, questions: [{ ...first, assisted: true, thread: [saved] }, ...others] } }
    let respond = served
    await page.route(API, (route) => respond(route))
    await page.route(`${API}/turns`, (route) => {
      respond = FAILURES['a 500']!
      return route.fulfill({ status: 202, json: { id: 't1' } })
    })
    await page.route(`${API}/turns/t1/stream`, (route) => route.fulfill({
      contentType: 'text/event-stream', body: `data: {"delta":"${saved.text}"}\n\ndata: {"status":"done"}\n\n`,
    }))
    await page.goto(PAGE)
    const { thread, box } = await open(page)
    await box.fill(message)
    await thread.getByRole('button', { name: 'Send' }).click()

    await expect(page.getByText("Couldn't refresh. Your answers are still here.", { exact: true })).toBeVisible()
    await kept(thread.getByRole('paragraph').filter({ hasText: message })).toHaveCount(1)
    await kept(thread.getByText(saved.text)).toHaveCount(1)
    await box.fill('And after that?')
    await expect(thread.getByRole('button', { name: 'Send' })).toBeEnabled()   // the kept reply does not keep the thread busy

    respond = (route) => route.fulfill({ json: after })
    await page.getByRole('button', { name: 'Try again' }).click()
    await expect(page.getByText(/Couldn't refresh/)).toBeHidden()
    await expect(thread.getByRole('paragraph').filter({ hasText: message })).toHaveCount(1)
    await expect(thread.getByText(saved.text)).toHaveCount(1)
    await expect(box).toHaveValue('And after that?')
  })
}

/** The page as it reads the exam again after a reload. */
async function reload(page: Page) {
  const read = page.waitForResponse(API)
  await page.reload()
  await (await read).finished()
  await expect(page.getByText(Q1)).toBeVisible()
}

async function expectAnswersKept(page: Page) {
  await kept(page.getByRole('radio', { name: 'The second scan is ignored' })).toBeChecked()
  await kept(page.getByRole('textbox', { name: Q2 })).toHaveValue('It retries once')
}

test('a reload of the same exam keeps the answers', async ({ page }) => {
  await page.route(API, served)
  await page.goto(PAGE)
  await page.getByRole('radio', { name: 'The second scan is ignored' }).check()
  await page.getByRole('textbox', { name: Q2 }).fill('It retries once')
  await expectAnswersKept(page)
  await expect(page.getByRole('button', { name: 'Submit answers' })).toBeEnabled()

  await reload(page)
  await expectAnswersKept(page)
})

const RESTORED = 'Draft restored from this browser'
const NEW_EXAM = "This is a new exam. Your earlier answers weren't carried over."

async function expectEmpty(page: Page) {
  for (const radio of await page.getByRole('radio').all()) await expect(radio).not.toBeChecked()
  await expect(page.getByRole('textbox', { name: Q2 })).toHaveValue('')
  await expect(page.getByRole('button', { name: 'Submit answers' })).toBeDisabled()
}

test('a restored draft says so, sends nothing, and stays until Clear; an unsent message is not in it', async ({ page }) => {
  await page.route(API, served)
  await page.goto(PAGE)
  await fillIn(page)
  await page.getByRole('radio', { name: 'It is stored twice' }).check()
  const requests: string[] = []
  page.on('request', (r) => requests.push(`${r.method()} ${r.url()} ${r.postData() ?? ''}`))

  await reload(page)
  await expect(page.getByRole('radio', { name: 'It is stored twice' })).toBeChecked()
  await expect(page.getByRole('textbox', { name: Q2 })).toHaveValue('It retries once')
  await expect(page.getByText(RESTORED, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Ask', exact: true }).first().click()
  await expect(page.getByRole('textbox', { name: 'Message about this question' })).toHaveValue('')
  expect(requests.filter((r) => !r.startsWith('GET ') || /retries|answers/i.test(r))).toEqual([])
  expect(requests.filter((r) => r.includes('/api/exam/'))).toHaveLength(1)

  await page.getByRole('button', { name: 'Clear', exact: true }).click()
  await expectEmpty(page)
  await expect(page.getByText(RESTORED)).toBeHidden()
  await reload(page)
  await expectEmpty(page)
  await expect(page.getByText(RESTORED)).toBeHidden()
})

test('a draft is still there in a new tab, after the first one has closed', async ({ page, context }) => {
  await context.route(API, served)
  await page.goto(PAGE)
  await page.getByRole('radio', { name: 'The second scan is ignored' }).check()
  await page.getByRole('textbox', { name: Q2 }).fill('It retries once')
  const tab = await context.newPage()
  await page.close()

  await tab.goto(PAGE)
  await expect(tab.getByText(RESTORED)).toBeVisible()
  await expectAnswersKept(tab)
})

test('a reload shows the answers the other tab saved last, and nothing changes until then', async ({ page: a, context }) => {
  await context.route(API, served)
  await a.goto(PAGE)
  const b = await context.newPage()
  await b.goto(PAGE)
  await expect(b.getByText(Q1)).toBeVisible()
  await a.getByRole('textbox', { name: Q2 }).fill('From tab A')
  await b.getByRole('radio', { name: 'The second scan is ignored' }).check()
  await b.getByRole('textbox', { name: Q2 }).fill('From tab B')

  const read = a.waitForResponse(API)
  await refresh(a)
  await (await read).finished()
  await expect(a.getByRole('textbox', { name: Q2 })).toHaveValue('From tab A')
  await expect(a.getByRole('radio', { name: 'The second scan is ignored' })).not.toBeChecked()
  await reload(a)
  await expect(a.getByRole('textbox', { name: Q2 })).toHaveValue('From tab B')
  await expect(a.getByRole('radio', { name: 'The second scan is ignored' })).toBeChecked()
})

test('a different exam deletes only the draft of its own PR, and says so', async ({ page }) => {
  const exams: Record<string, object> = {}
  for (const [repo, pr] of [['acme/parcel-tracker', 42], ['acme/parcel-tracker', 43], ['acme/billing', 42]] as const) {
    exams[`/${repo}/${pr}`] = { ...view, repo, pr }
  }
  await page.route('**/api/exam/acme/*/*', (route) => route.fulfill({ json: exams[new URL(route.request().url()).pathname.replace('/api/exam', '')] }))
  for (const path of Object.keys(exams)) {
    await page.goto(`/exam${path}`)
    await expect(page.getByText(Q1)).toBeVisible()
    await expectEmpty(page)   // no draft of another PR
    await page.getByRole('textbox', { name: Q2 }).fill(`An answer for ${path}`)
  }

  exams['/acme/parcel-tracker/42'] = { ...view, head_sha: '91be07d'.padEnd(40, '0') }
  await page.goto(PAGE)
  await expect(page.getByText(NEW_EXAM)).toBeVisible()
  await expectEmpty(page)
  await reload(page)
  await expectEmpty(page)
  await expect(page.getByText(NEW_EXAM)).toBeHidden()   // its draft is gone
  for (const path of ['/acme/parcel-tracker/43', '/acme/billing/42']) {
    await page.goto(`/exam${path}`)
    await expect(page.getByText(RESTORED)).toBeVisible()
    await expect(page.getByRole('textbox', { name: Q2 })).toHaveValue(`An answer for ${path}`)
  }
})

const submitted = {
  attempt: 1, general: [], chat: true, result: null as object | null,
  questions: view.exam.questions.map((q) => ({ ...q, tips_left: null })),
}
const grading = { ...view, state: 'grading', exam: null, attempts: [submitted] }
const followUp = {
  ...view, attempt: 2, detail: 'attempt 2, 2 questions',
  attempts: [{ ...submitted, result: { passed: false, score: 0, max: 2, stars: 0, xp: 0, questions: [] } }],
}
const draft = (page: Page) => page.evaluate("localStorage.getItem('agent-ops:exam-draft:v1:acme/parcel-tracker#42')")

async function expectFollowUp(page: Page) {
  await expect(page.getByRole('button', { name: 'Submit answers' })).toBeVisible({ timeout: 10_000 })   // polling can bring it
  await expectEmpty(page)
  await expect.soft(page.getByText(NEW_EXAM)).toBeHidden()
  await expect.soft(page.getByText(RESTORED)).toBeHidden()
  expect.soft(await draft(page)).toBeNull()
}

const LOST: Record<string, { shown: string; taken: object }> = {
  'while it is graded': { shown: 'Grading your answers…', taken: grading },
  'when its follow-up is open, on another head': { shown: 'Submit answers', taken: { ...followUp, head_sha: '91be07d'.padEnd(40, '0') } },
}
for (const [when, { shown, taken }] of Object.entries(LOST)) {
  test(`after a lost response, a reload ${when} deletes the draft, and the follow-up is empty with no notice`, async ({ page }) => {
    let current: object = view
    await page.route(API, (route) => route.fulfill({ json: current }))
    await page.route(`${API}/answers`, (route) => {
      current = taken   // the server takes the answers, but the page never gets its response
      return route.abort('connectionreset')
    })
    await page.goto(PAGE)
    await page.getByRole('radio', { name: 'The second scan is ignored' }).check()
    await page.getByRole('textbox', { name: Q2 }).fill('It retries once')
    await page.getByRole('button', { name: 'Submit answers' }).click()
    await expect(page.getByRole('alert')).toBeVisible()
    await expectAnswersKept(page)
    expect(await draft(page)).toContain('It retries once')

    await page.reload()
    await expect(page.getByText(shown)).toBeVisible()
    await expect.soft(page.getByText(NEW_EXAM)).toBeHidden()
    expect.soft(await draft(page)).toBeNull()
    current = followUp
    await expectFollowUp(page)
    await page.reload()
    await expectFollowUp(page)
  })
}

/** Holds a response until `open`. */
function gate() {
  let open = () => {}
  const opened = new Promise<void>((resolve) => { open = resolve })
  return { opened, open }
}

test('a read that started before the 202 and ends after it leaves the page on grading, which is polled', async ({ page }) => {
  const [older, answered, newer] = [gate(), gate(), gate()]
  let current: object = grading
  let reads = 0
  await page.route(API, async (route) => {
    reads += 1
    if (reads === 1) return served(route)
    if (reads === 2) {
      await older.opened
      await served(route).catch(() => {})   // the page can have cancelled it
      return answered.open()
    }
    await newer.opened
    return route.fulfill({ json: current })
  })
  await page.route(`${API}/answers`, (route) => route.fulfill({ status: 202, json: grading }))
  await page.goto(PAGE)
  await page.getByRole('radio', { name: 'The second scan is ignored' }).check()
  await page.getByRole('textbox', { name: Q2 }).fill('It retries once')
  await refresh(page)
  await expect.poll(() => reads).toBe(2)
  await page.getByRole('button', { name: 'Submit answers' }).click()
  await expect(page.getByText('Grading your answers…')).toBeVisible()

  older.open()
  await answered.opened
  await kept.poll(() => reads, { timeout: 5000 }).toBe(3)   // a newer read starts, and is held, so it can't hide an older view
  await kept(page.getByText('Grading your answers…')).toBeVisible()
  await kept(page.getByRole('button', { name: 'Submit answers' })).toBeHidden()
  expect.soft(await draft(page)).toBeNull()

  newer.open()
  await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThan(3)   // polling goes on
  current = followUp
  await expectFollowUp(page)
})

const newHead = { ...view, head_sha: '91be07d'.padEnd(40, '0'), detail: 'attempt 1, on the new head' }   // the same attempt and questions
const MOVED: Record<string, object> = { 'open on a new head': newHead, 'generating on a new head': { ...newHead, state: 'generating', exam: null } }
for (const [moved, next] of Object.entries(MOVED)) {
  test(`a 202 that comes once the exam is ${moved} does not replace it, and no newer answer is lost`, async ({ page }) => {
    const [sent, accepted, newer] = [gate(), gate(), gate()]
    let current: object = view
    let held = false
    let reads = 0
    await page.route(API, async (route) => {
      reads += 1
      if (held) await newer.opened
      return route.fulfill({ json: current })
    })
    await page.route(`${API}/answers`, async (route) => {
      sent.open()
      await accepted.opened
      return route.fulfill({ status: 202, json: grading })
    })
    await page.goto(PAGE)
    await page.getByRole('radio', { name: 'It is stored twice' }).check()
    await page.getByRole('textbox', { name: Q2 }).fill('An answer for the old head')
    await page.getByRole('button', { name: 'Submit answers' }).click()
    await sent.opened
    current = next
    await refresh(page)
    if (next === newHead) {
      await expect(page.getByText('Head 91be07d')).toBeVisible()
      await expect(page.getByRole('textbox', { name: Q2 })).toHaveValue('')
      await expect(page.getByRole('radio', { name: 'It is stored twice' })).not.toBeChecked()
      await page.getByRole('radio', { name: 'The second scan is ignored' }).check()
      await page.getByRole('textbox', { name: Q2 }).fill('It retries once')
    } else {
      await expect(page.getByText('Generating the exam…')).toBeVisible()
    }
    const expectKept = async () => {
      await expect(page.getByText('Grading your answers…')).toBeHidden()
      if (next === newHead) {
        await expectAnswersKept(page)
        expect(await draft(page)).toContain('It retries once')
      } else {
        await expect(page.getByText('Generating the exam…')).toBeVisible()
        expect(await draft(page)).toBeNull()
      }
    }

    const before = reads
    held = true   // so the read that follows the 202 can't hide what the 202 showed
    const response = page.waitForResponse(`${API}/answers`)
    accepted.open()
    await response
    await expect.poll(() => reads, { timeout: 10_000 }).toBeGreaterThan(before)
    if (next !== newHead) await expect.poll(() => draft(page)).toBeNull()   // the 202 is in: a poll can be what reads the exam
    await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
    await expectKept()
    held = false
    newer.open()
    await expect(page.getByRole('main')).toBeVisible()
    await expectKept()
    if (next !== newHead) {
      current = newHead
      await expect(page.getByRole('button', { name: 'Submit answers' })).toBeVisible({ timeout: 10_000 })
      await expectEmpty(page)
      await expect(page.getByText(NEW_EXAM)).toBeHidden()   // the old answers were taken
      return
    }
    await page.reload()
    await expectAnswersKept(page)
    await expect(page.getByText(RESTORED)).toBeVisible()
  })
}

const STORAGE: Record<string, string> = {
  'reading localStorage throws': "Object.defineProperty(window, 'localStorage', { get() { throw new DOMException('denied', 'SecurityError') } })",
  'it is full': "Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError') }",
  'the stored draft is not JSON': "localStorage.setItem('agent-ops:exam-draft:v1:acme/parcel-tracker#42', '{')",
}
for (const [failure, script] of Object.entries(STORAGE)) {
  test(`the exam works, with no error, when ${failure}`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', (e) => errors.push(e.message))
    const sent: unknown[] = []
    await page.addInitScript(script)
    await page.route(API, served)
    await page.route(`${API}/answers`, (route) => {
      sent.push(route.request().postDataJSON())
      return route.fulfill({ status: 202, json: { ...view, state: 'grading', exam: null } })
    })
    await page.goto(PAGE)
    await fillIn(page)
    await expectKept(page)
    await page.getByRole('button', { name: 'Submit answers' }).click()
    await expect(page.getByText('Grading your answers…')).toBeVisible()
    expect(sent).toEqual([{ attempt: 1, head_sha: SHA, answers: { q1: 1, q2: 'It retries once' } }])
    expect(errors).toEqual([])
  })
}

const text = (id: string) => question({ id, type: 'text', prompt: `Why does the importer do step ${id}?` })
const choice = (id: string) =>
  question({ id, type: 'choice', prompt: `Which one is step ${id}?`, options: ['one', 'two', 'three'].map((o) => `${id} ${o}`) })
// the served order is not the order of the ids, which can hold any text
const five = [choice('q9'), text('a b'), choice('constructor'), text('#"]%41/'), choice('q1')]
const fiveView = { ...view, detail: 'attempt 1, 5 questions', exam: { ...view.exam, questions: five } }
const outline = (page: Page) => page.getByRole('navigation', { name: 'Questions' })
const heading = (page: Page, n: number) => page.getByRole('heading', { name: `Question ${n}`, exact: true })
const progress = (page: Page) => page.getByRole('button', { name: /^\d \/ 5 answered$/ })
const submit = (page: Page) => page.getByRole('button', { name: 'Submit answers' })
const box = async (of: Locator) => (await of.boundingBox())!

/** Opens the exam of five, with 1, 2 and 5 answered, in a window this size. */
async function openFive(page: Page, width: number, height = 800, shown: object = fiveView) {
  await page.setViewportSize({ width, height })
  await page.route(API, (route) => route.fulfill({ json: shown }))
  await page.goto(PAGE)
  await page.getByRole('radio', { name: 'q9 two' }).check()
  await page.getByRole('textbox', { name: 'step a b' }).fill('It retries once')
  await page.getByRole('radio', { name: 'q1 three' }).check()
}

/** Answers 3 and 4, so every question is ready. */
async function answerRest(page: Page) {
  await page.getByRole('radio', { name: 'constructor one' }).check()
  await page.getByRole('textbox', { name: 'step #"]%41/' }).fill('It waits')
}

/** Whether the outline is beside the questions; otherwise it is in the bar, at the bottom of the screen. */
async function expectBeside(page: Page, beside: boolean) {
  const card = await box(page.getByRole('listitem').filter({ has: heading(page, 1) }))
  const list = await box(outline(page))
  if (beside) expect(list.x).toBeGreaterThanOrEqual(card.x + card.width)
  else {
    expect(list.x).toBeLessThan(card.x + card.width)
    const below = page.viewportSize()!.height - (list.y + list.height)
    expect([below, list.height]).toEqual([8, 44])
  }
  expect(await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')).toBe(0)
}

test('the open exam is a page of cards in the served order, with a sticky outline and links to what is left', async ({ page }) => {
  await openFive(page, 1280)
  const cards = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Tip 0 / 3', exact: true }) })
  await expect(cards).toHaveCount(5)
  for (const [i, q] of five.entries()) {
    await expect(cards.nth(i)).toContainText(q.prompt)
    await expect(cards.nth(i).getByRole('heading')).toHaveText(`Question ${i + 1}`)
    for (const name of ['Tip 0 / 3', 'Ask', 'Bypass']) await expect(cards.nth(i).getByRole('button', { name, exact: true })).toBeVisible()
  }
  await expect(page.getByText('Attempt 1 · Head 4f1c2ab', { exact: true })).toBeVisible()
  await expect(outline(page).getByText('3 / 5 answered', { exact: true })).toBeVisible()
  await expect(outline(page).getByRole('link')).toHaveText([/1\s*Answered/, /2\s*Answered/, /3\s*Not answered/, /4\s*Not answered/, /5\s*Answered/])
  await expect(page.getByText('Still to answer:').locator('..').getByRole('link')).toHaveText(['3', '4'])
  await expect(submit(page)).toBeDisabled()

  await expectBeside(page, true)
  await submit(page).scrollIntoViewIfNeeded()
  await expect.poll(() => page.evaluate<number>('scrollY')).toBeGreaterThan(500)
  await expect(outline(page).getByRole('link').first()).toBeInViewport({ ratio: 1 })
  await expect(outline(page).getByRole('link').last()).toBeInViewport({ ratio: 1 })
})

for (const width of [1280, 390]) {
  test(`each link moves to its question, by pointer and by keyboard, at ${width}px`, async ({ page }) => {
    await openFive(page, width)
    const textBox = await page.getByRole('textbox', { name: 'step a b' }).elementHandle()
    const links = [4, 1, 3, 5, 2].map((n) => [n, outline(page).getByRole('link', { name: `Question ${n} ` })] as const)
    const missing = page.getByText('Still to answer:').locator('..')
    for (const [n, link] of [...links, ...[3, 4].map((n) => [n, missing.getByRole('link', { name: `Question ${n}`, exact: true })] as const)]) {
      for (const press of [() => link.click(), () => link.press('Enter')]) {
        if (!await link.isVisible()) await progress(page).click()   // the bar's list closes after each link
        await press()
        await expect(heading(page, n)).toBeFocused()
        await expect(heading(page, n)).toBeInViewport({ ratio: 1 })
      }
    }
    await page.keyboard.press('Tab')   // on from question 4's heading, to its answer
    await expect(page.getByRole('textbox', { name: 'step #"]%41/' })).toBeFocused()
    expect(await textBox!.evaluate((el) => [el.isConnected, (el as HTMLTextAreaElement).value])).toEqual([true, 'It retries once'])
  })
}

for (const width of [1280, 390]) {
  test(`Tab reaches Submit before the outline, once every question is ready, at ${width}px`, async ({ page }) => {
    await openFive(page, width)
    // in the bar, the links are behind the progress, and follow it
    const first = width === 390 ? progress(page) : outline(page).getByRole('link').first()
    const missing = page.getByRole('link', { name: 'Question 4', exact: true })
    await missing.focus()
    await page.keyboard.press('Tab')   // Submit is disabled, so Tab passes its place
    await expect(first).toBeFocused()

    await answerRest(page)
    await expect(page.getByText('Every question is ready.', { exact: true })).toBeVisible()
    await expect(outline(page).getByText('5 / 5 answered', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Bypass', exact: true }).last().focus()
    await page.keyboard.press('Tab')
    await expect(submit(page)).toBeFocused()
    await page.keyboard.press('Tab')
    await expect(first).toBeFocused()
    await page.keyboard.press('Shift+Tab')
    await expect(submit(page)).toBeFocused()
    if (width === 1280) return
    await first.press('Enter')
    for (const link of await outline(page).getByRole('link').all()) {
      await page.keyboard.press('Tab')
      await expect(link).toBeFocused()
    }
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'Chat', exact: true })).toBeFocused()
  })
}

test('the outline follows the width of the page, not the window, with chat closed or open', async ({ page }) => {
  await openFive(page, 960)
  const chat = page.getByRole('button', { name: 'Chat', exact: true })
  const close = page.getByRole('button', { name: 'Close', exact: true })
  const pageWidth = () => page.getByRole('main').evaluate((el) => el.clientWidth)
  for (const [window, width, beside] of [[1280, 1280, true], [960, 960, true], [959, 959, false], [390, 390, false]] as const) {
    await page.setViewportSize({ width: window, height: 800 })
    expect(await pageWidth()).toBe(width)
    await expectBeside(page, beside)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await chat.click()
  // the open drawer takes 384px
  for (const [window, width, beside] of [[1280, 896, false], [1343, 959, false], [1344, 960, true]] as const) {
    await page.setViewportSize({ width: window, height: 800 })
    expect(await pageWidth()).toBe(width)
    await expectBeside(page, beside)
  }
  await page.setViewportSize({ width: 1280, height: 800 })
  await close.click()
  await expectBeside(page, true)
})

test('opening and closing chat at 1280px keeps the form, the answers, the unsent messages and a running reply', async ({ page }) => {
  const reply = gate()
  let streams = 0
  await page.route(`${API}/turns`, (route) => route.fulfill({ status: 202, json: { id: 't1' } }))
  await page.route(`${API}/turns/t1/stream`, async (route) => {
    streams += 1
    await reply.opened
    await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"delta":"Only before it is stored."}\n\ndata: {"status":"done"}\n\n' })
  })
  await openFive(page, 1280)
  const cards = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Ask', exact: true }) })
  const message = (n: number) => cards.nth(n).getByRole('textbox', { name: 'Message about this question' })
  for (const n of [0, 1]) await cards.nth(n).getByRole('button', { name: 'Ask', exact: true }).click()
  await message(0).fill('Is a scan ever lost?')
  await cards.nth(0).getByRole('button', { name: 'Send', exact: true }).click()
  await expect(cards.nth(0).getByRole('paragraph').filter({ hasText: 'Is a scan ever lost?' })).toBeVisible()
  await expect.poll(() => streams).toBe(1)
  await message(1).fill('Unsent in question 2')
  const form = await page.locator('form').elementHandle()
  const nav = await outline(page).elementHandle()

  const drawer = page.getByRole('complementary', { name: 'General chat' })
  const general = drawer.getByRole('textbox', { name: 'Message to the general chat' })
  for (const open of [true, false, true]) {
    if (open) await page.getByRole('button', { name: 'Chat', exact: true }).click()
    else await drawer.getByRole('button', { name: 'Close' }).click()
    await expectBeside(page, !open)
    if (open) await general.fill('Unsent in general')
    for (const kept of [form!, nav!]) expect(await kept.evaluate((el) => el.isConnected)).toBe(true)
    await expect(page.getByRole('radio', { name: 'q9 two' })).toBeChecked()
    await expect(page.getByRole('textbox', { name: 'step a b' })).toHaveValue('It retries once')
    await expect(message(1)).toHaveValue('Unsent in question 2')
    await expect(cards.nth(0).getByRole('paragraph').filter({ hasText: 'Is a scan ever lost?' })).toHaveCount(1)
  }
  await expect(general).toHaveValue('Unsent in general')
  reply.open()
  await expect(cards.nth(0).getByText('Only before it is stored.')).toHaveCount(1)
  expect(streams).toBe(1)
})

const PRESSES: Record<string, (page: Page) => Promise<void>> = {
  // the browser submits the form for each click, and React can't show the first one until both are done
  'two clicks in one task': (page) => submit(page).evaluate((button) => {
    (button as HTMLElement).click();
    (button as HTMLElement).click()
  }),
  'a double click': (page) => submit(page).dblclick(),
  'Enter twice': async (page) => {
    await submit(page).focus()
    await page.keyboard.press('Enter')
    await page.keyboard.press('Enter')
  },
}
for (const [presses, press] of Object.entries(PRESSES)) {
  test(`pressing Submit by ${presses} sends one request, and a failed one can be sent again`, async ({ page }) => {
    const sent: unknown[] = []
    let held = gate()
    await page.route(`${API}/answers`, async (route) => {
      sent.push(route.request().postDataJSON())
      await held.opened
      await (sent.length === 1
        ? route.fulfill({ status: 500, json: { detail: 'grader unavailable' } })
        : route.fulfill({ status: 202, json: { ...fiveView, state: 'grading', exam: null } }))
    })
    await openFive(page, 1280, 800, { ...fiveView, bypassed: 'a b' })
    await answerRest(page)
    await expect(submit(page)).toBeEnabled()
    const body = { attempt: 1, head_sha: SHA, answers: { q9: 1, constructor: 0, '#"]%41/': 'It waits', q1: 2 } }

    for (const [count, shown] of [[1, 'grader unavailable'], [2, 'Grading your answers…']] as const) {
      await press(page)
      await expect(page.getByRole('button', { name: 'Submitting…', exact: true })).toBeDisabled()
      await expect.poll(() => sent.length).toBe(count)
      held.open()
      await expect(page.getByText(shown)).toBeVisible()
      expect(sent).toHaveLength(count)
      held = gate()
    }
    expect(sent).toEqual([body, body])
  })
}

/** What a card or an option looks like. */
const look = (of: Locator) => of.evaluateAll((all) => all.map((el) => {
  const style = getComputedStyle(el)
  return ['background-color', 'background-image', 'color', 'border', 'border-radius', 'box-shadow', 'font-size', 'font-weight', 'opacity', 'padding', 'width']
    .map((property) => style.getPropertyValue(property)).join(' | ')
}))

for (const colorScheme of ['light', 'dark'] as const) {
  test(`every card looks the same, and so does every option but the selected one, in ${colorScheme}`, async ({ page }) => {
    await page.emulateMedia({ colorScheme })
    await openFive(page, 1280)
    await page.mouse.move(0, 0)
    const cards = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Ask', exact: true }) })
    const options = page.locator('label')
    expect(await cards.count()).toBe(5)
    expect(new Set(await look(cards)).size).toBe(1)
    const unselected = new Set(await look(options.filter({ hasNot: page.locator('input:checked') })))
    const selected = new Set(await look(options.filter({ has: page.locator('input:checked') })))
    expect([unselected.size, selected.size]).toEqual([1, 1])
    expect(selected).not.toEqual(unselected)
    const ink = await page.evaluate('getComputedStyle(document.querySelector("h1")).color')
    const chosen = options.filter({ has: page.locator('input:checked') }).first()
    expect(await chosen.evaluate((el) => getComputedStyle(el).borderColor)).toBe(ink)
    expect(await chosen.locator('input').evaluate((el) => getComputedStyle(el).accentColor)).toBe(ink)
    for (const [i, q] of five.entries()) {
      if ('options' in q) await expect(cards.nth(i).locator('label')).toHaveText(q.options as string[])
    }
  })
}
