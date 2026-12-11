import { expect, test, type Locator, type Page } from '@playwright/test'

// The exam page's bottom bar and outline, and general chat from the keyboard (exam-page-redesign requirements 13 and 14).
// Every exam response is routed here, and made up. Layout is measured: where things are, and what is in front.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const SHA = '4f1c2ab'.padEnd(40, '0')
const LONG_WORD = 'parcelTrackerCourierRetryBackoffPolicy'.repeat(4)
const LONG_LINE = `const route = ${'planRoute(parcel, courier, depot) ?? '.repeat(12)}null`
const turn = (id: string, kind: string, text: string, error: string | null = null) =>
  ({ id, kind, message: 'Is a scan ever lost?', text, status: error ? 'failed' : 'done', error })
const question = (n: number) => ({
  id: `q${n}`, tips: 0, tips_left: 3, assisted: false, thread: n === 2 ? [turn('t1', 'question', '', 'the reply stopped')] : [],
  ...(n % 2
    ? { type: 'choice', prompt: `Which one is step ${n}?${n === 1 ? ` ${LONG_WORD}` : ''}`, options: [`Step ${n} first`, n === 1 ? LONG_WORD : `Step ${n} second`] }
    : { type: 'text', prompt: `Why does the importer do step ${n}?` }),
})
const general = [turn('g1', 'general', `It depends:\n\n\`\`\`ts\n${LONG_LINE}\n\`\`\`\n\nThe courier decides.`)]
const open = (count: number, more: object = {}) => ({
  repo: 'acme/parcel-tracker', pr: 42, state: 'open', head_sha: SHA, debt: false, detail: 'attempt 1', attempt: 1, bypassed: null,
  attempts: [], tip_cap: 3, stats: { streak: 0, best: 0, xp: 0 },
  exam: { version: 1, repo: 'acme/parcel-tracker', pr: 42, head_sha: SHA, chat: true, general, questions: Array.from({ length: count }, (_, i) => question(i + 1)) },
  ...more,
})
/** A short page, whose one chat takes no more messages. */
const readOnly = open(0, {
  state: 'error', detail: 'The exam could not be generated.', exam: null,
  attempts: [{ attempt: 1, general, chat: false, questions: [], result: null }],
})

async function openPage(page: Page, view: object, width: number, height: number) {
  await page.setViewportSize({ width, height })
  await page.route(API, (route) => route.fulfill({ json: view }))
  await page.goto(PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.evaluate('document.fonts.ready')
}

const chat = (page: Page) => page.getByRole('button', { name: 'Chat', exact: true })
const drawer = (page: Page) => page.getByRole('complementary', { name: 'General chat' })
const close = (page: Page) => drawer(page).getByRole('button', { name: 'Close', exact: true })
const message = (page: Page) => drawer(page).getByRole('textbox')
const progress = (page: Page) => page.getByRole('button', { name: /^\d \/ \d answered$/ })
const links = (page: Page) => page.getByRole('navigation', { name: 'Questions' }).getByRole('link')
const heading = (page: Page, n: number) => page.getByRole('heading', { name: `Question ${n}`, exact: true })
/** The bar or the outline: one element, which holds the Chat button. */
const bar = (page: Page) => page.getByRole('button', { name: 'Chat', exact: true, includeHidden: true }).locator('..')
const box = async (of: Locator) => (await of.boundingBox())!
const scrollTo = async (page: Page, to: number) => {
  await page.evaluate(`scrollTo(0, ${to})`)
  return page.evaluate<number>('scrollY')
}
const END = 1e6

/** Whether the middle of an element can be pressed: it is on screen, with nothing in front of it. */
const inFront = (of: Locator) => of.evaluate((el) => {
  const { x, y, width, height } = el.getBoundingClientRect()
  return el.contains(document.elementFromPoint(x + width / 2, y + height / 2))
})

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')).toBe(0)
}

/** The bar is across the whole page, at the bottom of the screen, with its buttons in front. */
async function expectBar(page: Page) {
  const [at, main] = [await box(bar(page)), await box(page.getByRole('main'))]
  expect(at.y + at.height).toBeCloseTo(page.viewportSize()!.height, 0)
  expect([at.x, at.width]).toEqual([main.x, main.width])
  expect(await inFront(chat(page))).toBe(true)
  await expectNoSidewaysScroll(page)
}

async function expectOutline(page: Page) {
  await expect(progress(page)).toBeHidden()
  for (const part of [links(page).first(), links(page).last(), chat(page)]) {
    await expect(part).toBeInViewport({ ratio: 1 })
    expect(await inFront(part)).toBe(true)
  }
  const card = await box(page.getByRole('listitem').filter({ has: heading(page, 1) }))
  expect((await box(bar(page))).x).toBeGreaterThanOrEqual(card.x + card.width)
  await expectNoSidewaysScroll(page)
}

/** Nothing the page shows is fixed over it. */
const fixed = (page: Page) => page.evaluate(`[...document.querySelectorAll('#root *')]
  .filter((el) => getComputedStyle(el).position === 'fixed' && el.checkVisibility()).length`)

for (const [kind, view] of [['long', open(8)], ['short', readOnly]] as const) {
  // the app's nav takes two lines at 390px and 320px
  for (const [width, height] of [[390, 844], [320, 568], [768, 1024], [844, 390]] as const) {
    test(`the bar is at the bottom of the screen on a ${kind} page at ${width}x${height}, and nothing floats`, async ({ page }) => {
      await openPage(page, view, width, height)
      await expect(chat(page)).toHaveCount(1)
      const reached = []
      for (const to of [0, 300, END]) {
        reached.push(await scrollTo(page, to))
        await expectBar(page)
      }
      expect(reached[2]! > 300).toBe(kind === 'long')
      expect(await fixed(page)).toBe(0)
      if (kind === 'short') return expect(progress(page)).toHaveCount(0)
      await expect(progress(page)).toHaveAttribute('aria-expanded', 'false')
      await expect(links(page).first()).toBeHidden()
      // one row, level with each other
      const [left, right] = [await box(progress(page)), await box(chat(page))]
      expect([left.y, left.height, right.height]).toEqual([right.y, 44, 44])
      expect(left.x + left.width).toBe(right.x - 8)
      expect((await box(bar(page))).height).toBe(44 + 16 + 1)
      // the last of the page is above the bar, which is at the end of it
      const submit = await box(page.getByRole('button', { name: 'Submit answers' }))
      expect(submit.y + submit.height).toBeLessThan((await box(bar(page))).y)
    })
  }
}

test('chat closed shows the outline at 1280px, and the bar at 768px and 390px; chat open at 1280px shows the bar', async ({ page }) => {
  await openPage(page, open(5), 1280, 800)
  await expect(chat(page)).toHaveCount(1)
  await expectOutline(page)
  expect(await fixed(page)).toBe(0)
  for (const width of [768, 390]) {
    await page.setViewportSize({ width, height: 800 })
    await expectBar(page)
    await expect(progress(page)).toBeVisible()
  }
  for (const width of [1280, 768]) {
    await page.setViewportSize({ width, height: 800 })
    await chat(page).click()
    for (const to of [0, 300, END]) {
      await scrollTo(page, to)
      await expectBar(page)
      const beside = await box(drawer(page))
      expect([beside.x, beside.y, beside.width, beside.height]).toEqual([width - 384, 0, 384, 800])
      const main = await box(page.getByRole('main'))
      expect(main.x + main.width).toBe(beside.x)
    }
    await scrollTo(page, 0)
    for (const link of await page.locator('nav').first().getByRole('link').all()) expect(await inFront(link)).toBe(true)
    await expect(chat(page)).toHaveCount(1)
    await expect(progress(page)).toBeVisible()
    await close(page).click()
    await scrollTo(page, 0)
    await (width === 1280 ? expectOutline(page) : expectBar(page))
  }
})

test('the progress button points right while its list is closed, and down while it is open', async ({ page }) => {
  await openPage(page, open(8), 390, 844)
  // where its arrow ends up, once it has turned
  const arrow = () => progress(page).locator('svg').evaluate(async (svg) => {
    await Promise.all(svg.getAnimations().map((turn) => turn.finished))
    const { width, height } = svg.querySelector('path')!.getBoundingClientRect()
    return width > height ? 'down' : 'right'
  })
  for (const points of ['right', 'down', 'right']) {
    expect(await arrow()).toBe(points)
    await progress(page).click()
  }
})

test('on a short window, a long outline scrolls and Chat stays in view', async ({ page }) => {
  await openPage(page, open(8), 1280, 400)
  for (const to of [0, 500]) {
    await scrollTo(page, to)
    await expect(chat(page)).toBeInViewport({ ratio: 1 })
    expect(await inFront(chat(page))).toBe(true)
  }
  await links(page).last().click()
  await expect(heading(page, 8)).toBeInViewport({ ratio: 1 })
})

test('at 390px nothing scrolls sideways, controls are 44px tall, the list goes to question 6, and chat is a sheet', async ({ page }) => {
  await openPage(page, open(8), 390, 844)
  await page.getByRole('button', { name: 'Ask', exact: true }).nth(1).click()
  const word = page.getByText(LONG_WORD, { exact: true })
  const wrapped = await box(word)
  expect(wrapped.x + wrapped.width).toBeLessThanOrEqual(390 - 16)
  expect(wrapped.height).toBeGreaterThan(44)
  await expectNoSidewaysScroll(page)

  await progress(page).click()
  await expect(links(page)).toHaveCount(8)
  await expectBar(page)
  const controls = page.locator('main :is(button, a, label, textarea)')
  const small = () => controls.evaluateAll((all) => all.filter((el) => el.checkVisibility())
    .map((el) => [el.textContent, el.getBoundingClientRect().height] as const).filter(([, height]) => height < 44))
  for (const name of ['Tip 0 / 3', 'Ask', 'Bypass', 'Send', 'Retry', 'Submit answers']) await expect(page.getByRole('button', { name, exact: true }).first()).toBeVisible()
  await expect(page.getByText('Still to answer:').locator('..').getByRole('link')).toHaveCount(8)
  expect(await small()).toEqual([])

  await links(page).filter({ hasText: 'Question 6' }).click()
  await expect(heading(page, 6)).toBeFocused()
  await expect(links(page).first()).toBeHidden()   // it is out of the way again
  await expect(progress(page)).toHaveAttribute('aria-expanded', 'false')
  const [target, at] = [await box(heading(page, 6)), await box(bar(page))]
  expect(target.y).toBeGreaterThanOrEqual(0)
  expect(target.y + target.height).toBeLessThanOrEqual(at.y)
  await expectNoSidewaysScroll(page)

  await chat(page).click()
  const sheet = await box(drawer(page))
  expect([sheet.x, sheet.width, sheet.y + sheet.height]).toEqual([0, 390, 844])
  expect(sheet.height).toBeLessThan(844)
  await expect(drawer(page).getByText(LONG_LINE)).toBeAttached()
  expect(await drawer(page).evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0)
  await expectNoSidewaysScroll(page)
  expect(await drawer(page).locator('button, textarea').evaluateAll((all) => all.map((el) => el.getBoundingClientRect().height).filter((h) => h < 44))).toEqual([])
})

test('at 390px the buttons of the notices are 44px tall', async ({ page }) => {
  await openPage(page, open(2), 390, 844)
  await page.getByRole('radio').first().check()
  await page.reload()
  const clear = page.getByRole('button', { name: 'Clear', exact: true })
  await expect(clear).toBeVisible()
  await page.route(API, (route) => route.fulfill({ status: 500, json: { detail: 'state unreadable' } }))
  const again = page.getByRole('button', { name: 'Try again' })
  await expect(async () => {
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")
    await expect(again).toBeVisible({ timeout: 500 })
  }).toPass()
  for (const button of [clear, again]) expect((await box(button)).height).toBeGreaterThanOrEqual(44)
})

for (const height of [844, 400]) {
  // 400px: about what an on-screen keyboard leaves. Playwright can't show a real one, so a phone still needs a check.
  test(`at 390x${height} the bar is not over the text box that has focus, and comes back after it`, async ({ page }) => {
    await openPage(page, open(8), 390, 844)
    await page.getByRole('button', { name: 'Ask', exact: true }).nth(3).click()
    for (const field of [page.getByRole('textbox', { name: 'step 4' }), page.getByRole('textbox', { name: 'Message about this question' })]) {
      await page.setViewportSize({ width: 390, height: 844 })
      await field.click()
      await page.setViewportSize({ width: 390, height })
      for (let line = 0; line < 8; line++) await page.keyboard.type(`line ${line}\n`)
      const [typed, at] = [await box(field), await box(bar(page))]
      expect(Math.min(typed.y + typed.height, height)).toBeLessThanOrEqual(at.y)
      expect(await inFront(field)).toBe(true)
      await field.blur()
      await expectBar(page)
    }
  })
}

/** The focused element, or a text box's caret, as that is what a browser scrolls to: whether it is on screen, clear of the bar unless it is in it, and has a visible outline. */
const focused = (page: Page) => page.evaluate<{ name: string; bar: boolean; shown: boolean; clear: boolean; ring: boolean }>(`(() => {
  const el = document.activeElement
  const { x, y, width, height } = el.getBoundingClientRect()
  const at = el.matches('textarea') ? new DOMRect(x, y + 12, width, 16) : new DOMRect(x, y, width, height)
  const bar = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Chat').parentElement
  const over = bar.getBoundingClientRect()
  const middle = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2)
  return {
    name: el.tagName + ' ' + (el.ariaLabel ?? el.textContent).trim().slice(0, 30), bar: bar.contains(el),
    shown: at.top >= 0 && at.bottom <= innerHeight && (el.contains(middle) || el.closest('label')?.contains(middle) === true),
    clear: bar.contains(el) || !bar.checkVisibility({ visibilityProperty: true }) || at.bottom <= over.top || at.right <= over.left,
    ring: getComputedStyle(el).outlineStyle !== 'none' && parseFloat(getComputedStyle(el).outlineWidth) >= 2,
  }
})()`)

const WALKS: Record<string, { size: [number, number]; list?: boolean; chat?: boolean }> = {
  'at 390x844': { size: [390, 844] },
  'at 390x500 with the question list open': { size: [390, 500], list: true },
  'at 768x700 with chat open': { size: [768, 700], chat: true },
  'at 390x844 with the chat sheet open': { size: [390, 844], chat: true },
  'at 1280x800 with the question list open beside chat': { size: [1280, 800], chat: true, list: true },
  'at 1280x800': { size: [1280, 800] },
}
for (const [where, { size, ...with_ }] of Object.entries(WALKS)) {
  test(`keyboard focus is always in view, forwards and backwards, ${where}`, async ({ page }) => {
    await openPage(page, open(8), ...size)
    if (with_.chat) await chat(page).click()
    if (with_.list) await progress(page).click()
    const missing = page.getByText('Still to answer:').locator('..').getByRole('link').first()
    const last = with_.chat && size[0] === 390 ? close(page) : chat(page)
    for (const [key, from, until] of [
      ['Tab', page.getByRole('link', { name: 'Board', exact: true }), last],
      ['Shift+Tab', last, page.getByRole('link', { name: 'Board', exact: true })],
    ] as const) {
      await from.focus()
      let inBar = 0
      let reachedLinks = false
      for (let i = 0; i < 100 && !await until.evaluate((el) => el === document.activeElement); i++) {
        await page.keyboard.press(key)
        const at = await focused(page)
        expect.soft(at, at.name).toMatchObject({ shown: true, clear: true, ring: true })
        if (at.bar) inBar += 1
        reachedLinks ||= await missing.evaluate((el) => el === document.activeElement)
      }
      await expect(until).toBeFocused()
      expect(reachedLinks).toBe(true)
      if (with_.list) expect(inBar).toBeGreaterThanOrEqual(8)
    }
  })
}

test('moving through the bar by keyboard does not scroll the page, or change what is behind it', async ({ page }) => {
  await openPage(page, open(8), 390, 844)
  const at = await scrollTo(page, 700)
  await progress(page).focus()
  await page.keyboard.press('Enter')
  await expectBar(page)
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab')
    await expect(links(page).nth(i)).toBeFocused()
  }
  await page.keyboard.press('Tab')
  await expect(chat(page)).toBeFocused()
  expect(await page.evaluate('scrollY')).toBe(at)
})

for (const [width, height] of [[1280, 800], [768, 800], [390, 844]] as const) {
  for (const [kind, view] of [['', open(8)], [' read-only', readOnly]] as const) {
    test(`opening${kind} chat from its button moves focus into it, and Escape or Close brings it back, at ${width}px`, async ({ page }) => {
      await openPage(page, view, width, height)
      const at = await scrollTo(page, view === readOnly ? 0 : 700)
      const button = await chat(page).elementHandle()
      for (const leave of [() => page.keyboard.press('Escape'), () => close(page).press('Enter'), () => close(page).click()]) {
        await chat(page).focus()
        await page.keyboard.press('Enter')
        await expect(view === readOnly ? close(page) : message(page)).toBeFocused()
        await expect(view === readOnly ? close(page) : message(page)).toBeInViewport({ ratio: 1 })
        await leave()
        await expect(drawer(page)).toBeHidden()
        await expect(chat(page)).toBeFocused()
        await expect(chat(page)).toBeInViewport({ ratio: 1 })
        expect(await inFront(chat(page))).toBe(true)
        expect(await button!.evaluate((el) => el.isConnected)).toBe(true)
      }
      if (width < 960) expect(await page.evaluate('scrollY')).toBe(at)   // the same layout throughout
    })
  }
}

for (const [from, to] of [[1280, 390], [390, 1280]] as const) {
  test(`Escape goes to the visible Chat button when the window went from ${from}px to ${to}px while chat was open`, async ({ page }) => {
    await openPage(page, open(8), from, 800)
    await page.getByRole('radio').first().check()
    const form = await page.locator('form').elementHandle()
    await chat(page).click()
    await message(page).fill('Unsent')
    await page.setViewportSize({ width: to, height: 800 })
    await expect(message(page)).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(chat(page)).toBeFocused()
    await expect(chat(page)).toHaveCount(1)
    await expect(chat(page)).toBeInViewport({ ratio: 1 })
    expect(await inFront(chat(page))).toBe(true)
    if (to === 390) await progress(page).click()
    expect(await form!.evaluate((el) => el.isConnected)).toBe(true)
    await expect(page.getByRole('radio').first()).toBeChecked()
    await chat(page).click()
    await expect(message(page)).toHaveValue('Unsent')
  })
}

for (const width of [1280, 390]) {
  test(`a real selection opens chat at ${width}px and keeps itself and the focus, and Escape works only in chat`, async ({ page }) => {
    await openPage(page, open(8), width, 800)
    await page.getByRole('radio').first().check()
    const title = page.getByRole('heading', { level: 1 })
    await title.dblclick({ position: { x: 10, y: 10 } })
    await expect(drawer(page)).toBeVisible()
    await expect(message(page)).toHaveValue('> Exam\n\n')
    expect(await page.evaluate("getSelection().toString().trim()")).toBe('Exam')
    expect(await page.evaluate('document.activeElement === document.body')).toBe(true)
    await page.keyboard.press('Escape')
    await expect(drawer(page)).toBeVisible()
    await message(page).focus()
    await page.keyboard.press('Escape')
    await expect(drawer(page)).toBeHidden()
    await expect(chat(page)).toBeFocused()
    expect(await inFront(chat(page))).toBe(true)
  })
}

test('Escape closes chat after a press on its text, and the page gets its width back when there is no more chat', async ({ page }) => {
  await openPage(page, readOnly, 1280, 800)
  await chat(page).click()
  await drawer(page).getByText('The courier decides.').click()
  await page.keyboard.press('Escape')
  await expect(drawer(page)).toBeHidden()
  await expect(chat(page)).toBeFocused()

  await chat(page).click()
  expect((await box(page.getByRole('main'))).width).toBe(896)
  await page.route(API, (route) => route.fulfill({ json: { ...readOnly, attempts: [] } }))
  await expect(async () => {
    await page.evaluate("document.dispatchEvent(new Event('visibilitychange', { bubbles: true }))")
    await expect(chat(page)).toHaveCount(0, { timeout: 500 })
  }).toPass()
  expect((await box(page.getByRole('main'))).width).toBe(1280)
})

for (const width of [1280, 390]) {
  test(`a button that its press disables leaves focus beside it, also in chat, where Escape still works, at ${width}px`, async ({ page }) => {
    await page.route(`${API}/turns`, (route) => route.fulfill({ status: 202, json: { id: 't9' } }))
    await page.route(`${API}/turns/t9/stream`, () => {})   // the reply runs for the whole test
    const card = page.getByRole('listitem').filter({ has: heading(page, 1) })
    const send = (of: Locator) => of.getByRole('button', { name: 'Send', exact: true })
    for (const press of ['Enter', 'click']) {
      await openPage(page, open(8), width, 800)
      await chat(page).click()
      await message(page).fill('Why?')
      await (press === 'click' ? send(drawer(page)).click() : send(drawer(page)).press(press))
      await expect(send(drawer(page))).toBeDisabled()
      await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')   // a browser takes focus from a disabled button once it draws it
      if (press === 'Enter') expect(await focused(page)).toMatchObject({ shown: true, clear: true, ring: true })
      await page.keyboard.press('Escape')
      await expect(drawer(page)).toBeHidden()
      await expect(chat(page)).toBeFocused()
    }
    for (const [button, next] of [['Tip 0 / 3', 'Ask'], ['Send', 'Bypass']] as const) {
      await openPage(page, open(8), width, 800)
      await card.getByRole('button', { name: 'Ask', exact: true }).press('Enter')
      await card.getByRole('textbox').fill('Why?')
      const pressed = card.getByRole('button', { name: button, exact: true })
      await pressed.press('Enter')
      await expect(pressed).toBeDisabled()
      await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
      expect(await focused(page), button).toMatchObject({ shown: true, clear: true, ring: true })
      await page.keyboard.press(button === 'Send' ? 'Shift+Tab' : 'Tab')
      await expect(card.getByRole('button', { name: next, exact: true })).toBeFocused()
    }
  })

  test(`Submit leaves focus beside it while it sends and after it fails, and on the page heading once accepted, at ${width}px`, async ({ page }) => {
    await openPage(page, open(1), width, 800)
    await page.getByRole('radio').first().check()
    const submit = page.getByRole('button', { name: /^Submit/ })
    const area = submit.locator('..')
    for (const [status, json] of [[500, { detail: 'grader unavailable' }], [202, open(1, { state: 'grading', exam: null })]] as const) {
      let respond = () => {}
      await page.route(`${API}/answers`, async (route) => {
        await new Promise<void>((done) => { respond = done })
        await route.fulfill({ status, json })
      })
      await submit.press('Enter')
      await expect(submit).toHaveText('Submitting…')
      await page.evaluate('new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))')
      await expect(area).toBeFocused()
      expect(await focused(page)).toMatchObject({ shown: true, clear: true, ring: true })
      respond()
      await expect(page.getByText(status === 500 ? 'grader unavailable' : 'Grading your answers…')).toBeVisible()
      if (status === 500) await page.keyboard.press('Tab')
      await expect(status === 500 ? submit : page.getByRole('heading', { level: 1 })).toBeFocused()
      await expect(page.locator(':focus')).toBeInViewport({ ratio: 1 })
    }
  })
}

test('the bar leaves room for the home indicator', async ({ page, context }) => {
  await openPage(page, open(8), 390, 844)
  const before = await box(bar(page))
  const client = await context.newCDPSession(page)
  await client.send('Emulation.setSafeAreaInsetsOverride' as never, { insets: { bottom: 34 } } as never)
  await expect.poll(async () => (await box(bar(page))).height).toBe(before.height + 34)
  await expectBar(page)
  const button = await box(chat(page))
  expect(button.y + button.height).toBeLessThanOrEqual(844 - 34)
  // and the sheet, which is over the bar
  await chat(page).click()
  expect(await drawer(page).evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom))).toBe(16 + 34)
})
