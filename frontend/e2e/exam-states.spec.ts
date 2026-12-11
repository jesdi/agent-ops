import { expect, test, type Page, type Route } from '@playwright/test'
import { faint, measure } from './contrast.js'

// Every state of the exam page can be read, in light and dark, and fits the screen; and focus isn't lost with a notice's
// button (exam-page-redesign requirement 14). Every exam response is routed here, and made up.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const SHA = '4f1c2ab'.padEnd(40, '0')
const LONG = 'parcelTrackerCourierRetryBackoffPolicy'.repeat(4)
const CODE = `\`\`\`ts\nconst route = ${'planRoute(parcel, depot) ?? '.repeat(10)}null\n\`\`\``
const WHY = 'Why is the parcel stored before the courier is called?'

const turn = (id: string, kind: string, error: string | null = null) =>
  ({ id, kind, message: 'Is a scan ever lost?', text: error ? '' : `Only before it is stored.\n\n${CODE}`, status: error ? 'failed' : 'done', error })
const question = (id: string, more: object) => ({ id, type: 'text', tips: 0, tips_left: 3, assisted: false, thread: [], ...more })
const questions = [
  question('q1', { type: 'choice', prompt: 'What happens when a scan arrives twice in `retry()`?', options: ['It is stored twice', 'The second one is ignored', LONG] }),
  question('q2', { prompt: `${WHY}\n${CODE}\n${LONG}`, tips: 3, tips_left: 0, assisted: true, thread: [turn('t1', 'question'), turn('t2', 'question', 'the reply stopped')] }),
]
const general = [turn('g1', 'general'), turn('g2', 'general', 'the general reply stopped')]
const PARTS = { explanation: 'It is stored first, so `retry()` is safe.', feedback: 'It misses the retry.', hunk: '@@ -1 +1,2 @@ save()\n parcel\n-call()\n+store()' }
/** A submitted attempt: no points for 1, half for 2, full for 3 (with a thread) and 4 (with none), and 5 bypassed. */
const attempt = (n: number, passed: boolean | null, chat = true) => ({
  attempt: n, general, chat,
  questions: [1, 2, 3, 4, 5].map((i) => question(`q${i}`, { prompt: `Why does the importer do step ${i}?`, tips_left: null, assisted: i === 3, thread: i === 3 || i === 1 ? questions[1]!.thread : [] })),
  result: passed === null ? null : { passed, score: 2.5, max: 4, stars: passed ? 1 : 0, xp: 25, questions: [
    { id: 'q1', concept: 'store-before-update', points: 0, help: 'assisted', ...PARTS }, { id: 'q2', concept: LONG, points: 0.5, ...PARTS },
    { id: 'q3', concept: 'duplicate-scan', points: 1, help: 'assisted' }, { id: 'q4', concept: 'retry-backoff', points: 1 },
    { id: 'q5', concept: 'two-workers', help: 'bypassed', ...PARTS },
  ] },
})
const view = (state: string, n: number, attempts: object[] = [], more: object = {}) => ({
  repo: 'acme/parcel-tracker', pr: 42, state, head_sha: SHA, debt: false, detail: '', attempt: n, bypassed: null, tip_cap: 3, stats: { streak: 0, best: 0, xp: 0 }, exam: null, attempts, ...more,
})
const exam = (more: object = {}) => ({ version: 1, repo: 'acme/parcel-tracker', pr: 42, head_sha: SHA, chat: true, general, questions, ...more })
const open = view('open', 1, [], { exam: exam() })
const followUp = view('open', 2, [attempt(1, false)], { exam: exam() })
/** The open exam with its choice question checked, and a streak going. */
const checked = (answer: number) => view('open', 1, [], {
  stats: { streak: 2, best: 5, xp: 120 },
  exam: exam({ questions: [{ ...questions[0], tips_left: null, checked: { answer, correct: answer === 1, correct_answer: 1, explanation: PARTS.explanation, hunk: PARTS.hunk } }, questions[1]] }),
})

const json = (body: object) => (route: Route) => route.fulfill({ json: body })
const failing = (route: Route) => route.fulfill({ status: 500, json: { detail: 'state unreadable' } })
const gone = (route: Route) => route.fulfill({ status: 404, json: { detail: 'no exam' } })
const never = () => {}

/** Serves what the page reads next, and waits until the page has read it, as the tab is shown again. */
async function reread(page: Page, serve: (route: Route) => unknown, shown: string) {
  await page.route(API, serve)
  await expect(async () => {
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")
    await expect(page.getByText(shown, { exact: true })).toBeVisible({ timeout: 500 })
  }).toPass()
}
const press = (page: Page, name: string | RegExp) => page.getByRole('button', { name, exact: true }).first().click()
const choose = (page: Page) => page.getByRole('radio').first().check()
const type = (page: Page) => page.getByRole('textbox', { name: 'Why is the parcel stored' }).fill('It retries once')
const answerAll = async (page: Page) => { await choose(page); await type(page) }
/** Submits, and gets `respond`. */
async function submit(page: Page, respond: (route: Route) => unknown) {
  await answerAll(page)
  await page.route(`${API}/answers`, respond)
  await press(page, 'Submit answers')
}
async function draft(page: Page) {
  await choose(page)
  await page.reload()
  await expect(page.getByText(RESTORED)).toBeVisible()
}

const FAILED_REFRESH = "Couldn't refresh. Your answers are still here."
const RESTORED = 'Draft restored from this browser'
const NEW_EXAM = "This is a new exam. Your earlier answers weren't carried over."
const GENERATING = 'Generating the exam…'
const FOLLOW_UP = 'This will be a follow-up on the concepts you missed.'
const GONE = 'There is no exam for acme/parcel-tracker#42.'

/** Each state: what the page first reads, what is then done, and a text that shows it is there. */
type State = { serve: object; act?: (page: Page) => Promise<unknown>; shown: string }
const STATES: Record<string, State> = {
  loading: { serve: never, shown: 'loading exam…' },
  'load error': { serve: failing, shown: 'exam unavailable: state unreadable' },
  gone: { serve: gone, shown: GONE },
  'gone debt': { serve: { ...open, debt: true }, act: (page) => reread(page, gone, 'The exam debt for acme/parcel-tracker#42 is cleared. Its learning records are kept.'), shown: 'The exam debt for acme/parcel-tracker#42 is cleared. Its learning records are kept.' },
  new: { serve: view('new', 0, [], { head_sha: null }), shown: 'Exam requested' },
  skipped: { serve: view('skipped', 0), shown: 'Exam skipped' },
  disabled: { serve: view('disabled', 0), shown: 'Exams are off' },
  error: { serve: view('error', 1, [], { detail: 'The exam could not be generated.' }), shown: 'The exam could not be generated.' },
  'generating a first exam': { serve: view('generating', 0), shown: GENERATING },
  'generating a follow-up': { serve: view('generating', 1, [attempt(1, false)]), shown: FOLLOW_UP },
  'open, empty': { serve: open, shown: '0 / 2 answered' },
  'open, partly answered': { serve: open, act: choose, shown: '1 / 2 answered' },
  'open, ready': { serve: open, act: answerAll, shown: 'Every question is ready.' },
  'open, checked right': { serve: checked(1), shown: 'Correct' },
  'open, checked wrong': { serve: checked(2), shown: 'Incorrect' },
  'open, bypassed': { serve: { ...open, bypassed: 'q2' }, shown: 'Undo bypass' },
  'open, asking': { serve: open, act: async (page) => {
    await press(page, 'Ask')
    await page.route(`${API}/turns`, (route) => route.fulfill({ status: 409, json: { detail: 'the chat is busy' } }))
    await page.getByRole('textbox', { name: 'Message about this question' }).fill('Is a scan ever lost?')
    await press(page, 'Send')
  }, shown: 'the chat is busy' },
  'open, with the question list': { serve: open, act: (page) => page.getByRole('button', { name: '0 / 2 answered', includeHidden: true }).evaluate((el) => (el as HTMLElement).click()), shown: '0 / 2 answered' },
  submitting: { serve: open, act: (page) => submit(page, never), shown: 'Submitting…' },
  'failed submission': { serve: open, act: (page) => submit(page, (route) => route.fulfill({ status: 500, json: { detail: 'grader unavailable' } })), shown: 'grader unavailable' },
  'changed exam': { serve: open, act: (page) => submit(page, (route) => route.fulfill({ status: 409, json: {} })), shown: 'The exam has changed; it was reloaded.' },
  'failed refresh': { serve: open, act: (page) => reread(page, failing, FAILED_REFRESH), shown: FAILED_REFRESH },
  'failed refresh while grading': { serve: view('grading', 1, [attempt(1, null)]), act: (page) => reread(page, failing, "Couldn't refresh."), shown: "Couldn't refresh." },
  'new exam': { serve: open, act: async (page) => { await choose(page); await reread(page, json({ ...open, head_sha: '9'.repeat(40) }), NEW_EXAM) }, shown: NEW_EXAM },
  'restored draft': { serve: open, act: draft, shown: RESTORED },
  'restored draft and failed refresh': { serve: open, act: async (page) => { await draft(page); await reread(page, failing, FAILED_REFRESH) }, shown: RESTORED },
  'new exam and failed refresh': { serve: open, act: async (page) => { await choose(page); await reread(page, json({ ...open, head_sha: '9'.repeat(40) }), NEW_EXAM); await reread(page, failing, FAILED_REFRESH) }, shown: NEW_EXAM },
  grading: { serve: view('grading', 1, [attempt(1, null)]), shown: 'Grading your answers…' },
  failed: { serve: view('generating', 1, [attempt(1, false, false)]), shown: 'Failed' },
  passed: { serve: view('passed', 1, [attempt(1, true)]), act: (page) => page.locator('summary').first().click(), shown: 'The exam status is posted as success.' },
  'passed debt': { serve: view('passed', 1, [attempt(1, true)], { debt: true }), shown: 'Passed' },
  'an earlier attempt, closed': { serve: followUp, shown: 'Review' },
  'an earlier attempt, open': { serve: followUp, act: (page) => press(page, /^Attempt 1 · /), shown: 'To review' },
  'chat open': { serve: followUp, act: (page) => press(page, 'Chat'), shown: 'General chat' },
}

/** The other borders that are needed: the progress's parts, its own (its button is over it), and an earlier attempt's. */
const MARKS = 'nav [aria-hidden="true"] > span, nav div:has(> button), main .rounded-lg:has(> button)'

for (const [state, { serve, act, shown }] of Object.entries(STATES)) {
  test(`${state}: follows the theme, can be read, and does not scroll sideways`, async ({ page }, info) => {
    test.slow()
    await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' })
    await page.route(API, typeof serve === 'function' ? serve as typeof gone : json(serve))
    await page.goto(PAGE)
    if (typeof serve !== 'function') await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await act?.(page)
    const backs = new Set()
    for (const width of [1280, 390]) {
      await page.setViewportSize({ width, height: 844 })
      for (const colorScheme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' })
        const where = `${width}px ${colorScheme}`
        await expect(page.getByText(shown, { exact: true }).first()).toBeVisible()
        expect.soft(await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth'), where).toBe(0)
        const measures = await measure(page, MARKS)
        expect.soft(faint(measures), where).toEqual([])
        expect(measures.filter(({ kind }) => kind === 'text').length).toBeGreaterThan(0)
        for (const kind of new Set(measures.map((m) => m.kind))) {
          const of = measures.filter((m) => m.kind === kind)
          info.annotations.push({ type: where, description: `${kind}: ${of.length}, from ${Math.min(...of.map((m) => m.ratio)).toFixed(2)}` })
        }
        backs.add(await page.evaluate('getComputedStyle(document.body).backgroundColor'))
      }
    }
    expect(backs.size).toBe(2)
  })
}

const on = (inner: string, style = '') => `<body style="background: #fff; color: #000; margin: 40px"><div id="it" style="position: relative; ${style}">${inner}</div></body>`
const INK = 'color: #767676'   // 4.54 on white
/** What the measures must reject, and why. */
const BAD: Record<string, [html: string, why: RegExp]> = {
  'text that is too faint': [on('a', 'color: #777'), /^text .*: 4\.48$/],
  'text on a layer that can be seen through': [on('a', `${INK}; background: rgb(0 0 0 / 0.1)`), /^text .*: 3\.6/],
  'text that an ancestor fades': [on(`<p style="opacity: 0.9"><b style="${INK}">a</b></p>`), /^text .*: 3\.[67]/],
  'text in a disabled button': [on('<button disabled style="border: 0; background: #fff; color: #777">a</button>'), /^text .*: 4\.48$/],
  'text on an image': [on('a', 'background-image: linear-gradient(#fff, #fff)'), /^text .*: an image is behind it$/],
  'text with an effect': [on('a', 'filter: contrast(0.5)'), /^text .*: it has an effect$/],
  'text on something that is not its ancestor': [`<i style="position: absolute; inset: 0; background: #ccc"></i>${on('a', 'z-index: 1')}`, /^text .*: something else is behind it$/],
  'text that is covered': [on('a<i style="position: absolute; inset: 0; background: #fff"></i>'), /^text .*: something covers it$/],
  'text that is cut off': [on('<p style="height: 0; margin: 0; overflow: hidden">a</p>'), /^text .*: it is not on screen$/],
  'a border that is too faint': [on('<button style="background: #fff; border: 1px solid #999">a</button>'), /^edge .*: 2\.85$/],
  'one side of a border that is too faint': [on('<button style="background: #fff; border: 1px solid #000; border-left-color: #999">a</button>'), /^edge .*: 2\.85$/],
  'the border of a text box that is too faint': [on('<textarea style="border: 1px solid #999"></textarea>'), /^edge .*: 2\.85$/],
  'an icon that is too faint': [on('<svg width="20" height="20"><rect width="20" height="20" fill="#999" /></svg>a'), /^icon .*: 2\.85$/],
  'a focus ring that is too faint': [on('<style>a:focus-visible { outline: 2px solid #999 }</style><a href="#">a</a>'), /^ring .*: 2\.85$/],
  'no focus ring': [on('<style>a:focus-visible { outline: none }</style><a href="#" style="color: #000">a</a>'), /^ring .*: it has no focus ring$/],
  'a radio that is too faint': [on('<input type="radio" style="opacity: 0.4">a'), /^radio .*: [12]\./],
  'a field it does not know': [on('<input type="text" style="border: 1px solid #000">a'), /^text .*: its own look is not measured$/],
}
test('an error and the new-exam notice are as wide as the questions, at each width of the page', async ({ page }) => {
  await page.route(API, json(open))
  await page.goto(PAGE)
  await submit(page, (route) => route.fulfill({ status: 500, json: { detail: 'The grader is unavailable. '.repeat(12) } }))
  await expect(page.getByRole('alert').filter({ hasText: 'The grader' })).toBeVisible()
  await reread(page, json(view('open', 1, [], { exam: exam(), head_sha: '91be07d'.padEnd(40, '0') })), NEW_EXAM)
  for (const width of [1280, 1000, 960, 959, 390]) {
    await page.setViewportSize({ width, height: 800 })
    const card = (await page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Question 1', exact: true }) }).boundingBox())!
    for (const of of [page.getByRole('alert').filter({ hasText: 'The grader' }), page.getByText(NEW_EXAM)]) {
      const at = (await of.boundingBox())!
      expect(at.x, `${width}px`).toBe(card.x)
      expect(at.x + at.width, `${width}px`).toBeLessThanOrEqual(card.x + card.width)
    }
    expect((await page.getByRole('alert').filter({ hasText: 'The grader' }).boundingBox())!.width, `${width}px`).toBe(card.width)
  }
})

test('the measures reject what is too faint, and what they cannot measure', async ({ page }) => {
  await page.setContent(on(`<p style="${INK}">a</p><button style="background: #fff; color: #000; border: 1px solid #949494">b</button>`))
  const good = await measure(page)
  expect(good.map(({ kind, ratio }) => `${kind} ${ratio.toFixed(1)}`).sort()).toEqual(expect.arrayContaining(['edge 3.0', 'text 21.0', 'text 4.5']))
  expect(faint(good.filter(({ kind }) => kind !== 'ring'))).toEqual([])
  for (const [bad, [html, why]] of Object.entries(BAD)) {
    await page.setContent(html)
    expect.soft(faint(await measure(page)).filter((line) => why.test(line)).length, `${bad}: ${faint(await measure(page)).join('; ')}`).toBeGreaterThan(0)
  }
})

const title = (page: Page) => page.getByRole('heading', { level: 1 })
const messages = (page: Page) => page.getByRole('status').locator('../../..')
for (const width of [1280, 390]) {
  test.describe(`at ${width}px`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      await page.route(API, json(open))
      await page.goto(PAGE)
      await draft(page)
    })

    test('Clear moves focus to the page heading, with its ring, and Tab goes on from there', async ({ page }) => {
      await page.getByRole('button', { name: 'Clear', exact: true }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(RESTORED)).toBeHidden()
      await expect(title(page)).toBeFocused()
      await expect(title(page)).toBeInViewport({ ratio: 1 })
      await expect(title(page)).toHaveCSS('outline-style', 'solid')
      await title(page).dispatchEvent('blur')   // as when the window loses focus
      await expect(title(page)).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(page.getByRole('radio').first()).toBeFocused()
      await expect(title(page)).not.toHaveAttribute('tabindex')   // so a click on it takes no focus, as before
    })

    test('a Try again that succeeds moves focus to the page heading, and one that fails keeps it', async ({ page }) => {
      await reread(page, failing, FAILED_REFRESH)
      const again = page.getByRole('button', { name: 'Try again' })
      for (const [button, notice] of [[again, FAILED_REFRESH], [page.getByRole('button', { name: 'Clear', exact: true }), RESTORED]] as const) {
        const [at, text] = [(await button.boundingBox())!, (await page.getByText(notice).boundingBox())!]   // on one line, beside its notice
        expect([at.height, at.x > text.x + text.width, at.y < text.y + text.height && text.y < at.y + at.height]).toEqual([44, true, true])
      }
      await again.focus()
      const read = page.waitForResponse(API)
      await page.keyboard.press('Enter')
      await (await read).finished()
      await expect(again).toBeFocused()
      await page.route(API, json(open))
      await page.keyboard.press('Enter')
      await expect(again).toBeHidden()
      await expect(title(page)).toBeFocused()
      await page.keyboard.press('Tab')
      await expect(page.getByRole('button', { name: 'Clear', exact: true })).toBeFocused()   // its notice is still there
    })

    test('a Try again that finds the exam gone moves focus to the message', async ({ page }) => {
      await reread(page, failing, FAILED_REFRESH)
      await page.route(API, gone)
      await page.getByRole('button', { name: 'Try again' }).focus()
      await page.keyboard.press('Enter')
      await expect(page.getByText(GONE)).toBeVisible()
      await expect(messages(page)).toBeFocused()
      await expect(messages(page)).toHaveText(GONE)
    })

    test('a refresh that takes the notices away moves focus only from their buttons', async ({ page }) => {
      const answer = page.getByRole('textbox', { name: 'Why is the parcel stored' })
      for (const [stay, then] of [[answer, answer], [page.getByRole('button', { name: 'Try again' }), title(page)]] as const) {
        await reread(page, failing, FAILED_REFRESH)
        await stay.focus()
        await page.route(API, json(open))
        await expect(async () => {
          await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")
          await expect(page.getByText(FAILED_REFRESH)).toBeHidden({ timeout: 500 })
        }).toPass()
        await expect(then).toBeFocused()
      }
      // another exam also takes away Clear's notice
      await answer.focus()
      await reread(page, json({ ...open, head_sha: '9'.repeat(40) }), NEW_EXAM)
      await expect(title(page)).not.toBeFocused()
    })
  })
}
