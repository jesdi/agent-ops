import { expect, test, type Locator, type Page } from '@playwright/test'

// Earlier attempts as closed rows (exam-page-redesign requirements 3 and 8): what a closed row hides, and what can't open
// it. Every exam response is routed here, and made up.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const WHY = 'Why is the parcel stored before the courier is called?'
const FULL = 'What happens to a parcel whose scan arrives twice?'
const EXPLANATION = 'A failed call is then sent again.'

const turn = (more: object = {}) => ({ id: 't1', kind: 'question', message: 'Which call?', text: 'The courier call.', status: 'done', error: null, ...more })
const kept = (id: string, prompt: string, thread: object[] = []) => ({ id, type: 'text', prompt, tips: 0, tips_left: null, assisted: false, thread })
type Options = { of?: string; thread?: object[]; passed?: boolean }
/** A graded attempt: 1 missed, 2 with full marks, 3 bypassed. `of` tells a restarted exam's apart. */
const graded = (attempt: number, { of = '', thread = [], passed = false }: Options = {}) => ({
  attempt, general: [], chat: true,
  questions: [kept('q1', `${WHY}${of}`, thread), kept('q2', FULL), kept('q3', 'Which worker wins?')],
  result: { passed, score: 3, max: 5, stars: passed ? 1 : 0, xp: 30, questions: [
    { id: 'q1', concept: `retry-backoff${of}`, points: 0, explanation: `${EXPLANATION}${of}`, feedback: 'It misses the retry.', hunk: '@@ -1 +1 @@\n-call()\n+store()' },
    { id: 'q2', concept: 'duplicate-scan', points: 1 },
    { id: 'q3', concept: 'two-workers', help: 'bypassed', explanation: 'The first one to store it.' },
  ] },
})
const view = (state: string, attempt: number, attempts: object[], exam: object | null = null) => ({
  repo: 'acme/parcel-tracker', pr: 42, state, head_sha: '4f1c2ab'.padEnd(40, '0'), debt: false, detail: '', attempt, bypassed: null, tip_cap: 3, stats: { streak: 0, best: 0, xp: 0 }, exam, attempts,
})
const choice = (id: string) => ({ ...kept(id, `What does the importer do after step ${id}?`), type: 'choice', tips_left: 3, options: ['It waits', 'It stops', 'It asks again'] })
const generating = (...attempts: object[]) => view('generating', attempts.length, attempts)
const followUp = (...attempts: object[]) => view('open', attempts.length + 1, attempts,
  { version: 1, repo: 'acme/parcel-tracker', pr: 42, head_sha: '4f1c2ab'.padEnd(40, '0'), chat: true, general: [], questions: ['1', '2', '3'].map(choice) })
const ungraded = { ...graded(2), result: null }

/** Opens the page on `first`; `show` then serves another view, and waits until the page has read it. */
async function openPage(page: Page, first: object, width = 1280) {
  let current = first
  await page.setViewportSize({ width, height: 800 })
  await page.route(API, (route) => route.fulfill({ json: current }))
  await page.goto(PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.evaluate('document.fonts.ready')
  return {
    show: async (next: object) => {
      current = { ...next, title: 'read again' }
      await expect(async () => {   // a refresh, as the tab is shown again, once the exam is stale
        const read = page.waitForResponse(API, { timeout: 500 })
        await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")
        expect((await (await read).json() as { title?: string }).title).toBe('read again')
      }).toPass()
    },
  }
}

const row = (page: Page, n = 1) => page.getByRole('button', { name: new RegExp(`^Attempt ${n} · `) })
const heading = (page: Page, n: number, of = 1) => page.getByRole('heading', { name: `Question ${n} of attempt ${of}`, exact: true })
const item = (page: Page, n: number, of = 1) => page.getByRole('listitem').filter({ has: heading(page, n, of) })
const message = (page: Page, n: number, of = 1) => item(page, n, of).getByRole('textbox', { name: 'Message about this question' })
const focused = (page: Page) => page.evaluate('document.activeElement.closest("li, button, summary")?.textContent ?? ""') as Promise<string>
const sideways = (page: Page) => page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')

/** The text a person can see, and all that a screen reader can read. */
const shown = async (page: Page) => `${await page.locator('body').innerText()}\n${await page.locator('body').ariaSnapshot()}`
const SECRETS = /retry-backoff|duplicate-scan|two-workers|sent again|misses the retry|store\(\)|first one to store|courier is called|arrives twice|of attempt 1|To review|Full marks/

async function expectClosed(page: Page, n = 1) {
  await expect(row(page, n)).toHaveAttribute('aria-expanded', 'false')
  expect(await shown(page)).not.toMatch(SECRETS)
}

/** Whether an element is wholly on screen, with nothing in front of its corners or its middle. */
const isInFront = (of: Locator) => of.evaluate((el) => {
  const { left, right, top, bottom } = el.getBoundingClientRect()
  return [[left + 4, top + 4], [right - 4, top + 4], [left + 4, bottom - 4], [right - 4, bottom - 4], [(left + right) / 2, (top + bottom) / 2]].every(([x, y]) => {
    const front = document.elementFromPoint(x!, y!)
    return front !== null && el.contains(front)
  })
})

for (const width of [1280, 390]) {
  test(`attempt 1 is expanded until its follow-up opens, then starts each stage closed, at ${width}px`, async ({ page }) => {
    const { show } = await openPage(page, generating(graded(1)), width)
    await expect(row(page)).toHaveCount(0)
    for (const text of [EXPLANATION, 'store()']) await expect(page.getByText(text)).toBeVisible()
    const stages = { open: followUp(graded(1)), graded: view('grading', 2, [graded(1), ungraded]), passed: view('passed', 2, [graded(1), graded(2, { passed: true })]) }
    for (const [stage, next] of Object.entries(stages)) {
      await show(next)
      await expect(row(page)).toHaveAccessibleName('Attempt 1 · Failed · Score 3 / 5 Review')
      await expect(row(page)).toHaveAttribute('aria-expanded', 'false')
      await expect(heading(page, 1)).toBeHidden()
      await expect(page.getByRole('heading', { name: stage === 'open' ? 'Question 1' : 'Question 1 of attempt 2', exact: true })).toBeVisible()
      if (stage === 'open') await expectClosed(page)

      // from the keyboard: one Tab stop while closed, and focus stays on it
      await row(page).focus()
      await page.keyboard.press('Tab')
      expect(await focused(page)).not.toContain('attempt 1')
      await expect(row(page)).not.toBeFocused()
      await page.keyboard.press('Shift+Tab')
      for (const [key, open] of [['Enter', true], ['Space', false], ['Space', true], ['Escape', true]] as const) {
        await expect(row(page)).toBeFocused()
        await page.keyboard.press(key)
        await expect(row(page)).toBeFocused()
        await expect(row(page)).toHaveAttribute('aria-expanded', String(open))
        expect(await isInFront(row(page))).toBe(true)
      }
      expect(await row(page).evaluate((el) => [getComputedStyle(el).outlineStyle, getComputedStyle(el).outlineWidth])).toEqual(['solid', '2px'])
      const at = (await row(page).boundingBox())!
      expect(at.height).toBeGreaterThanOrEqual(44)
      expect(await sideways(page)).toBe(0)
      for (const text of [item(page, 1).getByText(EXPLANATION), item(page, 1).getByText('store()'), item(page, 1).getByText('retry-backoff')]) await expect(text).toBeVisible()

      // its link, its inner row and its thread all work
      await page.keyboard.press('Tab')
      const link = page.getByRole('link', { name: 'Question 1 of attempt 1' })
      await expect(link).toBeFocused()
      await page.keyboard.press('Enter')
      await expect(heading(page, 1)).toBeFocused()
      await expect(heading(page, 1)).toBeInViewport({ ratio: 1 })
      const inner = item(page, 2).locator('details')
      await inner.locator('summary').press('Enter')
      await expect(item(page, 2).getByText(FULL)).toBeVisible()
      await expect(row(page)).toHaveAttribute('aria-expanded', 'true')
      await item(page, 1).getByRole('button', { name: 'Ask', exact: true }).press('Enter')
      if (stage === 'open') await message(page, 1).fill('Unsent')   // it is then kept through every stage
      await expect(message(page, 1)).toHaveValue('Unsent')
      await row(page).press('Enter')
      await expect(message(page, 1)).toBeHidden()
      await row(page).press('Enter')
      await expect(message(page, 1)).toHaveValue('Unsent')
      expect(await inner.evaluate((el) => (el as HTMLDetailsElement).open)).toBe(true)
      await item(page, 1).getByRole('button', { name: 'Ask', exact: true }).press('Enter')
      await inner.locator('summary').press('Enter')
    }
  })

  test(`an attempt that closes while focus is in it leaves focus on its row, at ${width}px`, async ({ page }) => {
    const { show } = await openPage(page, generating(graded(1)), width)
    // each stage closes it: first as it becomes a row, then as the open row it was left as
    for (const next of [followUp(graded(1)), view('grading', 2, [graded(1), ungraded])]) {
      await item(page, 3).getByRole('button', { name: 'Ask', exact: true }).focus()
      await show(next)
      await expect(row(page)).toHaveAttribute('aria-expanded', 'false')
      await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
      await expect(row(page)).toBeFocused()
      expect(await isInFront(row(page))).toBe(true)
      if (next.state === 'open') await page.keyboard.press('Enter')
    }
    // focus elsewhere stays there
    const ask = item(page, 1, 2).getByRole('button', { name: 'Ask', exact: true })
    await row(page).press('Enter')
    await ask.focus()
    await show(view('passed', 2, [graded(1), graded(2)]))
    await expect(row(page)).toHaveAttribute('aria-expanded', 'false')
    await expect(row(page)).not.toBeFocused()
  })

  test(`focus in a question that grading gives full marks goes to its new row, at ${width}px`, async ({ page }) => {
    const { show } = await openPage(page, view('grading', 1, [{ ...graded(1), result: null }]), width)
    await item(page, 2).getByRole('button', { name: 'Ask', exact: true }).focus()
    await show(view('passed', 1, [graded(1, { passed: true })]))
    await expect(item(page, 2).locator('summary')).toBeFocused()
    await expect(item(page, 2).locator('summary')).toBeInViewport({ ratio: 1 })
    await expect(item(page, 2).locator('summary')).toHaveCSS('outline-style', 'solid')
  })

  test(`focus in a question that gets full marks as its attempt closes goes to the attempt's row, at ${width}px`, async ({ page }) => {
    const { show } = await openPage(page, view('grading', 1, [{ ...graded(1), result: null }]), width)
    await item(page, 2).getByRole('button', { name: 'Ask', exact: true }).focus()
    await show(followUp(graded(1)))   // one refresh, from grading to the open follow-up
    await expect(row(page)).toHaveAttribute('aria-expanded', 'false')
    await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
    await expect(row(page)).toBeFocused()
    expect(await isInFront(row(page))).toBe(true)
    await expect(row(page)).toHaveCSS('outline-style', 'solid')
  })

  test(`focus on each row and in an open one is clear of the bar, at ${width}px`, async ({ page }) => {
    await openPage(page, followUp(...[1, 2, 3].map((n) => graded(n))), width)
    for (const n of [1, 2, 3]) await expectClosed(page, n)
    await row(page, 3).click()
    await row(page, 1).focus()
    const stops = []
    for (let stop = await focused(page); !stop.includes('after step 1'); stop = await focused(page)) {
      stops.push(stop)
      expect(stops.length).toBeLessThan(30)
      expect(await page.evaluate(() => {
        const at = document.activeElement!.getBoundingClientRect()
        const dock = document.querySelector('.exam-dock')!.getBoundingClientRect()
        const covered = at.right > dock.left && at.left < dock.right && at.bottom > dock.top && at.top < dock.bottom
        return [at.top >= 0, at.bottom <= innerHeight, covered]
      }), stop).toEqual([true, true, false])
      await page.keyboard.press('Tab')
    }
    expect(stops.filter((stop) => /of attempt/.test(stop)).every((stop) => stop.includes('of attempt 3'))).toBe(true)
    expect(stops.slice(0, 3).map((stop) => stop.slice(0, 9))).toEqual(['Attempt 1', 'Attempt 2', 'Attempt 3'])
    expect(stops.length).toBeGreaterThan(6)
  })
}

test('a fragment left by "To review", a link to one, Back, Forward, a reload and a search leave the row closed', async ({ page }) => {
  const { show } = await openPage(page, generating(graded(1)))
  await page.getByRole('link', { name: 'Question 1 of attempt 1' }).click()
  await expect(heading(page, 1)).toBeFocused()
  expect(page.url()).toContain('#question-1-1')
  await show(followUp(graded(1)))
  await expectClosed(page)

  await page.reload()
  await expect(page.getByText('0 / 3 answered')).toBeVisible()
  await expectClosed(page)
  await page.getByRole('link', { name: 'Question 2', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Question 2', exact: true })).toBeFocused()
  await page.goBack()
  await expect(page).toHaveURL(/#question-1-1$/)
  await expectClosed(page)
  await page.goForward()
  await expect(page).toHaveURL(/#question-2-2$/)
  await expectClosed(page)
  for (const id of ['question-1-1', 'question-1-1-prompt', 'question-1-2-prompt']) {
    await page.evaluate((to) => { location.hash = to }, id)
    await expect(page).toHaveURL(new RegExp(`#${id}$`))
    await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
    await expectClosed(page)
  }
  expect(await page.evaluate('[find("Attempt 1"), find("retry-backoff"), find("sent again")]')).toEqual([true, false, false])
  await expectClosed(page)

  // it still opens, and its links work, with the fragment it already had
  await page.evaluate("location.hash = 'question-1-1'")
  await row(page).click()
  await expect(item(page, 1).getByText(EXPLANATION)).toBeVisible()
  await page.getByRole('link', { name: 'Question 1 of attempt 1' }).click()
  await expect(heading(page, 1)).toBeFocused()
})

test('a restarted exam with the same attempt and head starts closed, though the old row was open', async ({ page }) => {
  const { show } = await openPage(page, followUp(graded(1)))
  await row(page).click()
  await expect(item(page, 1).getByText(EXPLANATION)).toBeVisible()
  await show(followUp(graded(1)))   // the same exam: it stays open
  await expect(item(page, 1).getByText(EXPLANATION)).toBeVisible()
  await show(followUp(graded(1, { of: ' (new)' })))
  await expect(page.getByText(EXPLANATION, { exact: true })).toHaveCount(0)
  await expectClosed(page)
  await row(page).click()
  await expect(item(page, 1).getByText(`${EXPLANATION} (new)`)).toBeVisible()
})

test('a reply that runs while the follow-up opens is followed in the closed row, and kept there when the refresh after it fails', async ({ page }) => {
  let streams = 0
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route(`${API}/turns`, (route) => route.fulfill({ status: 202, json: { id: 't1' } }))
  await page.route(`${API}/turns/t1/stream`, async (route) => {
    streams += 1
    await released
    await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"delta":"The courier call."}\n\ndata: {"status":"done"}\n\n' })
  })
  const { show } = await openPage(page, generating(graded(1)))
  await item(page, 1).getByRole('button', { name: 'Ask', exact: true }).click()
  await message(page, 1).fill('Which call?')
  await item(page, 1).getByRole('button', { name: 'Send' }).click()
  await expect.poll(() => streams).toBe(1)
  await message(page, 1).fill('And after that?')
  await show(followUp(graded(1, { thread: [turn({ text: '', status: 'running' })] })))
  await expectClosed(page)
  expect(await shown(page)).not.toContain('And after that?')

  await page.route(API, (route) => route.fulfill({ status: 500, json: { detail: 'state unreadable' } }))
  release()
  await expect(page.getByText("Couldn't refresh.")).toBeVisible()
  await expectClosed(page)
  await expect(page.getByText('The courier call.')).toBeHidden()
  await row(page).click()
  await expect(item(page, 1).getByText('The courier call.')).toHaveCount(1)
  await expect(item(page, 1).getByText('The courier call.')).toBeVisible()
  await expect(message(page, 1)).toHaveValue('And after that?')
  expect(streams).toBe(1)
})

test('a selection quotes into its own thread in an open row, and into none once its row is closed', async ({ page }) => {
  const { show } = await openPage(page, generating(graded(1)))
  const drawer = page.getByRole('complementary', { name: 'General chat' })
  const boxes = page.getByRole('textbox', { name: /^Message/ })
  const selected = () => page.evaluate('getSelection().toString().trim()')

  // selected while the attempt is expanded, then its follow-up opens
  await item(page, 1).getByText(EXPLANATION).click({ clickCount: 3 })
  await expect(message(page, 1)).toHaveValue(`> ${EXPLANATION}\n\n`)
  await show(followUp(graded(1)))
  await expectClosed(page)
  expect(await selected()).toBe('')
  await expect(boxes).toHaveCount(0)

  // everything selected, with the row closed: none of it is the row's
  await page.evaluate('getSelection().selectAllChildren(document.querySelector("main"))')
  await expect(drawer.getByRole('textbox').last()).toHaveValue(/^> Exam for/)
  expect(await drawer.getByRole('textbox').last().inputValue()).not.toMatch(SECRETS)
  await drawer.getByRole('button', { name: 'Close' }).click()

  // the row itself gives no quote; what is in it goes to its question, and stays when the row closes
  await row(page).dblclick()
  await expectClosed(page)
  await expect(boxes).toHaveCount(0)
  await row(page).click()
  await expect(message(page, 1)).toHaveValue(`> ${EXPLANATION}\n\n`)
  await item(page, 3).getByText('The first one to store it.').click({ clickCount: 3 })
  await expect(message(page, 3)).toHaveValue('> The first one to store it.\n\n')
  await message(page, 3).pressSequentially('Why?')
  const typed = await message(page, 3).inputValue()
  await item(page, 1).getByText('It misses the retry.').click({ clickCount: 3 })
  await expect(message(page, 1)).toHaveValue('> It misses the retry.\n\n')
  await row(page).press('Enter')
  await expect(boxes).toHaveCount(0)

  // with the row closed over it, a new selection in the follow-up goes to the follow-up
  const prompt = page.getByRole('listitem').filter({ has: page.getByRole('heading', { name: 'Question 1', exact: true }) })
  await prompt.getByText('What does the importer do after step 1?').click({ clickCount: 3 })
  await expect(prompt.getByRole('textbox')).toHaveValue('> What does the importer do after step 1?\n\n')
  await expect(boxes).toHaveCount(1)
  await row(page).press('Enter')
  await expect(message(page, 1)).toHaveValue('> It misses the retry.\n\n')
  await expect(message(page, 3)).toHaveValue(typed)
  await expect(drawer).toBeHidden()
})
