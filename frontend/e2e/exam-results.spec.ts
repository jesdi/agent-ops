import { expect, test, type Locator, type Page } from '@playwright/test'
import { contrast, rgb } from './contrast.js'

// The results of a graded attempt (exam-page-redesign requirements 5, 6, 9 and 13). Every exam response is routed here, and
// made up. Colours, focus, what is covered, and what the mouse and the keyboard do to a row are measured.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const LONG = 'event-ordering-when-two-depots-scan-the-same-parcel-twice'
const IDS = ['constructor', 'a b', 'q3', '#"]%41/', 'q5']
const CONCEPTS = ['duplicate-scan', 'store-before-update', 'retry-backoff', LONG, `${'parcelTrackerCourier'.repeat(4)}`]
const PARTS = { explanation: 'It is stored first, so `retry()` is safe.', feedback: 'It misses the retry.', hunk: '@@ -1 +1 @@\n-call()\n+store()' }

const turn = (more: object) => ({ id: 't1', kind: 'question', message: 'Which scan?', text: 'The second one.', status: 'done', error: null, ...more })
const questions = (thread: object[] = []) => IDS.map((id, i) => ({
  id, type: 'text', prompt: `Why does the importer do step ${i + 1}?`, tips: 0, tips_left: null, assisted: i === 0, thread: i === 0 ? thread : [],
}))
/** Full marks for 1 (assisted) and 5, 0 for 2, 0.5 for 4, and 3 bypassed. */
const results = IDS.map((id, i) => ({
  id, concept: CONCEPTS[i],
  ...[{ points: 1, help: 'assisted' }, { points: 0, ...PARTS }, { help: 'bypassed', ...PARTS }, { points: 0.5, help: 'assisted', ...PARTS }, { points: 1 }][i],
}))
const attempt = (n: number, passed: boolean, thread: object[] = []) =>
  ({ attempt: n, general: [], chat: true, questions: questions(thread), result: { passed, score: 2.5, max: 4, stars: passed ? 1 : 0, xp: 25, questions: results } })
const view = (attempts: object[], more: object = {}) => ({
  repo: 'acme/parcel-tracker', pr: 42, state: 'passed', head_sha: '4f1c2ab'.padEnd(40, '0'), debt: false, detail: '',
  attempt: attempts.length, bypassed: null, tip_cap: 3, stats: { streak: 0, best: 0, xp: 0 }, exam: null, attempts, ...more,
})
const passed = view([attempt(1, true, [turn({})])])

async function openPage(page: Page, shown: object, width = 1280) {
  await page.setViewportSize({ width, height: 800 })
  await page.route(API, (route) => route.fulfill({ json: shown }))
  await page.goto(PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.evaluate('document.fonts.ready')
}

const heading = (page: Page, n: number, of = 1) => page.getByRole('heading', { name: `Question ${n} of attempt ${of}`, exact: true })
const item = (page: Page, n: number) => page.getByRole('listitem').filter({ has: heading(page, n) })
const summary = (page: Page, n: number) => item(page, n).locator('summary')
const isOpen = (page: Page, n: number) => item(page, n).locator('details').evaluate((el) => (el as HTMLDetailsElement).open)
const message = (page: Page, n: number) => item(page, n).getByRole('textbox', { name: 'Message about this question' })
const css = (of: Locator, property: string) => of.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property)
const sideways = (page: Page) => page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')

/** What is in front at the corners and the middle of an element: whether each point is the element's own, and on screen. */
const isInFront = (of: Locator) => of.evaluate((el) => {
  const { left, right, top, bottom } = el.getBoundingClientRect()
  const points = [[left + 1, top + 1], [right - 1, top + 1], [left + 1, bottom - 1], [right - 1, bottom - 1], [(left + right) / 2, (top + bottom) / 2]]
  return points.every(([x, y]) => {
    const front = document.elementFromPoint(x!, y!)
    return front !== null && (el.contains(front) || front.contains(el))
  })
})

/** The colour behind an element: its own background, or the nearest one that isn't transparent. */
const background = (of: Locator) => of.evaluate((el) => {
  for (let at: Element | null = el; at; at = at.parentElement) {
    const colour = getComputedStyle(at).backgroundColor
    if (colour !== 'rgba(0, 0, 0, 0)') return colour
  }
  throw new Error('no background')
})

const MARKS = {
  light: { '1 / 1': ['#dcf2ec', '#115e4c'], '0.5 / 1': ['#fbeccb', '#7c4a03'], '0 / 1': ['#fbe3e7', '#942339'] },
  dark: { '1 / 1': ['#12322b', '#7fe0c4'], '0.5 / 1': ['#35290f', '#f0c766'], '0 / 1': ['#3a1a23', '#f8abb9'] },
}
for (const colorScheme of ['light', 'dark'] as const) {
  test(`each mark has its own colours, an icon and its points, and the results can be read, in ${colorScheme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme })
    await openPage(page, passed)
    await page.mouse.move(0, 0)
    const measured: string[] = []
    const others = await page.evaluate(() => {
      const style = getComputedStyle(document.documentElement)
      return ['running', 'waiting', 'failed', 'parked', 'diff-add', 'diff-del'].flatMap((name) => ['bg', 'fg'].map((part) => style.getPropertyValue(`--color-${name}-${part}`)))
    })
    expect(others.filter(Boolean)).toHaveLength(others.length)
    const taken = await Promise.all(others.map((colour) => rgb(page, colour)))
    for (const [points, [back, text]] of Object.entries(MARKS[colorScheme])) {
      const marks = page.getByText(points, { exact: true })
      await expect(marks).toHaveCount(2)   // two rows, or a card and "To review"
      for (const mark of await marks.all()) {
        await expect(mark).toBeVisible()
        const colours = [await rgb(page, await css(mark, 'background-color')), await rgb(page, await css(mark, 'color'))]
        expect(colours).toEqual([await rgb(page, back!), await rgb(page, text!)])
        for (const colour of colours) expect(taken).not.toContainEqual(colour)
        const icon = mark.locator('svg[aria-hidden="true"]')
        await expect(icon).toBeVisible()
        expect(await rgb(page, await css(icon, 'stroke'))).toEqual(colours[1])
        expect((await icon.boundingBox())!.width).toBeGreaterThanOrEqual(12)
        const ratio = contrast(colours[0]!, colours[1]!)   // of the icon too
        measured.push(`${points} ${ratio.toFixed(2)}`)
        expect(ratio).toBeGreaterThanOrEqual(4.5)
      }
    }

    await summary(page, 1).click()
    await page.mouse.move(0, 0)
    const texts = {
      verdict: page.getByRole('heading', { name: 'Passed' }), score: page.getByText(/^Attempt 1 · Score 2.5 \/ 4/), link: page.locator('main a').first(),
      'To review': page.getByRole('heading', { name: 'To review' }), 'Full marks': page.getByRole('heading', { name: 'Full marks' }),
      'card heading': heading(page, 2), 'row heading': heading(page, 1), 'row prompt': page.getByText('step 1?'),
      'card concept': item(page, 2).getByText(CONCEPTS[1]!), 'row concept': summary(page, 1).getByText(CONCEPTS[0]!),
      title: item(page, 2).getByText('Explanation', { exact: true }), feedback: item(page, 2).getByText(PARTS.feedback),
      assisted: summary(page, 1).getByText('assisted'), bypassed: item(page, 3).getByText('bypassed', { exact: true }),
      'row arrow': summary(page, 1).locator('svg').first(),
    }
    for (const [name, text] of Object.entries(texts)) {
      const ratio = contrast(await rgb(page, await background(text)), await rgb(page, await css(text, 'color')))
      measured.push(`${name} ${ratio.toFixed(2)}`)
      expect(ratio, name).toBeGreaterThanOrEqual(4.5)
    }
    await summary(page, 5).hover()
    expect(contrast(await rgb(page, await background(summary(page, 5))), await rgb(page, await css(heading(page, 5), 'color')))).toBeGreaterThanOrEqual(4.5)
    info.annotations.push({ type: 'contrast', description: `${colorScheme}: ${[...new Set(measured)].join(', ')}` })
  })
}

for (const width of [1280, 390]) {
  test(`each "To review" link moves to its own attempt's question, which nothing covers, at ${width}px`, async ({ page }) => {
    await openPage(page, view([attempt(1, false), attempt(2, true)]), width)
    await page.getByRole('button', { name: /^Attempt 1 · / }).click()
    const links = page.locator('main').getByRole('link')
    await expect(links).toHaveText(['Question 2 of attempt 1', 'Question 4 of attempt 1', 'Question 2 of attempt 2', 'Question 4 of attempt 2'])
    for (const [of, n] of [[2, 4], [1, 2], [2, 2], [1, 4]] as const) {
      const link = page.getByRole('link', { name: `Question ${n} of attempt ${of}`, exact: true })
      expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44)
      for (const press of [() => link.click(), () => link.press('Enter')]) {
        await press()
        await expect(heading(page, n, of)).toBeFocused()
        await expect(heading(page, n, of)).toBeInViewport({ ratio: 1 })
        await expect.poll(() => isInFront(heading(page, n, of))).toBe(true)
      }
      await expect(page.getByRole('link', { name: `Question ${n} of attempt ${of}` })).toHaveCount(1)
    }
    expect(await sideways(page)).toBe(0)
  })

  test(`a row shows its marks while closed, and opens from its whole width and from the keyboard, at ${width}px`, async ({ page }) => {
    const requests: string[] = []
    await openPage(page, passed, width)
    // the app's nav still polls its own lists
    page.on('request', (request) => { if (request.url().includes('/api/exam/') || request.method() !== 'GET') requests.push(request.url()) })
    for (const n of [1, 5]) {
      const [at, row] = [(await summary(page, n).boundingBox())!, (await item(page, n).boundingBox())!]
      expect(at.height).toBeGreaterThanOrEqual(44)
      expect(at.width).toBe(row.width)
      expect(await isOpen(page, n)).toBe(false)
      await expect(summary(page, n).getByText('1 / 1', { exact: true })).toBeVisible()
    }
    await expect(summary(page, 1).getByText('assisted')).toBeVisible()
    await expect(page.getByText('The second one.')).toBeHidden()
    expect(await sideways(page)).toBe(0)

    // the mark stays at the right of the first line, beside a name that wraps
    for (const of of [summary(page, 5), item(page, 4).locator('> div').first(), page.getByRole('listitem').filter({ has: page.getByRole('link', { name: 'Question 4' }) })]) {
      const concept = (await of.getByText(/parcel/i).last().boundingBox())!
      const mark = (await of.getByText(/^[\d.]+ \/ 1$/).boundingBox())!
      const at = (await of.boundingBox())!
      expect(concept.x + concept.width).toBeLessThanOrEqual(mark.x)
      expect(at.x + at.width - (mark.x + mark.width)).toBeLessThanOrEqual(4)
      expect(mark.height).toBe(24)
    }

    const arrow = summary(page, 1).locator('svg').first().locator('..')
    const turned = () => css(arrow, 'rotate')
    expect(await turned()).toBe('none')
    await page.locator('main').getByRole('button', { name: 'Ask', exact: true }).last().focus()   // the one before the rows
    await page.evaluate('scrollTo(0, 0)')
    for (const [key, open] of [['Tab', false], ['Enter', true], ['Space', false], ['Enter', true], ['Escape', true]] as const) {
      await page.keyboard.press(key)
      await expect(summary(page, 1)).toBeFocused()
      expect(await isOpen(page, 1)).toBe(open)
      await expect.poll(turned).toBe(open ? '90deg' : 'none')
      expect(await summary(page, 1).evaluate((el) => {
        const { outlineStyle, outlineWidth } = getComputedStyle(el)
        const { top, left, right } = el.getBoundingClientRect()
        return [outlineStyle, outlineWidth, top >= 4, left >= 4, right + 4 <= innerWidth]
      })).toEqual(['solid', '2px', true, true, true])
      expect(await isInFront(summary(page, 1))).toBe(true)
    }
    await expect(item(page, 1).getByText('The second one.')).toBeVisible()
    await page.keyboard.press('Tab')
    await expect(item(page, 1).getByRole('button', { name: 'Ask', exact: true })).toBeFocused()
    for (const part of [heading(page, 1), summary(page, 1).getByText('1 / 1')]) {
      const before = await isOpen(page, 1)
      await part.click()
      expect(await isOpen(page, 1)).toBe(!before)
      await expect(summary(page, 1)).toBeFocused()
    }
    expect(requests).toEqual([])
  })
}

test('a row keeps its unsent message, and a reply it follows while closed, each time it closes and opens', async ({ page }) => {
  let streams = 0
  let release = () => {}
  const released = new Promise<void>((resolve) => { release = resolve })
  await page.route(`${API}/turns/t1/stream`, async (route) => {
    streams += 1
    await released
    await route.fulfill({ contentType: 'text/event-stream', body: 'data: {"delta":"The second one."}\n\ndata: {"status":"done"}\n\n' })
  })
  const running = [turn({ text: '', status: 'running' })]
  let fail = false
  await openPage(page, view([attempt(1, true, running)]))
  await page.route(API, (route) => (fail ? route.fulfill({ status: 500, json: { detail: 'state unreadable' } }) : route.fallback()))
  await expect.poll(() => streams).toBe(1)
  await summary(page, 1).click()
  await item(page, 1).getByRole('button', { name: 'Ask', exact: true }).click()
  await message(page, 1).fill('And the first?')
  await summary(page, 1).click()
  await expect(message(page, 1)).toBeHidden()
  await summary(page, 1).click()
  await expect(message(page, 1)).toHaveValue('And the first?')
  await summary(page, 1).click()
  fail = true   // so the reply is only kept on the page
  release()
  await expect(page.getByText("Couldn't refresh.")).toBeVisible()
  for (const open of [true, false, true]) {
    await summary(page, 1).click()
    expect(await isOpen(page, 1)).toBe(open)
    await expect(item(page, 1).getByText('The second one.')).toHaveCount(1)
    await expect(item(page, 1).getByText('The second one.')).toBeVisible({ visible: open })
  }
  await expect(message(page, 1)).toHaveValue('And the first?')
  expect(streams).toBe(1)
})

/** A drag across the text of an element, as a hand does it. */
async function drag(page: Page, of: Locator) {
  await of.scrollIntoViewIfNeeded()
  const { x, y, width, height } = (await of.boundingBox())!
  await page.mouse.move(x + 1, y + height / 2)
  await page.mouse.down()
  await page.mouse.move(x + width - 1, y + height / 2, { steps: 5 })
  await page.mouse.up()
}

test('a selection in an open row is quoted, its top gives no quote, and closing the row keeps what was typed after one', async ({ page }) => {
  await openPage(page, passed)
  for (const n of [1, 5]) {
    await summary(page, n).getByText('Question', { exact: false }).first().dblclick()   // opens and closes it
    await drag(page, summary(page, n).getByText(CONCEPTS[n - 1]!))
    expect(await page.evaluate('getSelection().toString()')).toBe('')
    if (!await isOpen(page, n)) await summary(page, n).click()
    await expect(message(page, n)).toHaveCount(0)
  }
  const drawer = page.getByRole('complementary', { name: 'General chat' })
  await expect(drawer).toBeHidden()

  const prompt = item(page, 1).getByText('Why does the importer do step 1?')
  await prompt.click({ clickCount: 3 })
  await expect(message(page, 1)).toHaveValue('> Why does the importer do step 1?\n\n')
  await expect(message(page, 1)).toBeVisible()
  await message(page, 1).pressSequentially('Why not later?')
  const typed = await message(page, 1).inputValue()
  expect(typed).toContain('Why not later?')
  for (const key of ['Escape', 'Enter']) {
    await (key === 'Escape' ? message(page, 1) : summary(page, 1)).press(key)
    expect(await isOpen(page, 1)).toBe(key === 'Escape')
  }
  await summary(page, 1).click()
  await expect(message(page, 1)).toHaveValue(typed)
  await summary(page, 1).click()
  await summary(page, 1).click()
  await expect(message(page, 1)).toHaveValue(typed)
  await expect(drawer).toBeHidden()

  // in general chat, Escape closes the chat, and not the row
  await page.getByRole('button', { name: 'Chat', exact: true }).click()
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()
  expect(await isOpen(page, 1)).toBe(true)
})

test('a card with no Ask ends at its last part, and a thread with no Ask is as far from the part above it as the others', async ({ page }) => {
  await openPage(page, view([{ ...attempt(1, true), chat: false, questions: questions().map((q, i) => (i === 1 ? { ...q, thread: [turn({})] } : q)) }]))
  const diff = (n: number) => item(page, n).getByRole('group', { name: 'Diff' })
  const box = async (of: Locator) => (await of.boundingBox())!
  const [last, card] = [await box(diff(4)), await box(item(page, 4))]
  expect(card.y + card.height - last.y - last.height).toBe(24 + 1)   // its padding and border
  const [above, thread] = [await box(diff(2)), await box(item(page, 2).getByText('Which scan?').locator('..'))]
  expect(thread.y - above.y - above.height).toBe(16)
})

test('what the state says is as wide as the questions, at each width of the page', async ({ page }) => {
  await openPage(page, view([attempt(1, false)], { state: 'generating' }))
  for (const width of [1280, 1000, 960, 959, 390]) {
    await page.setViewportSize({ width, height: 800 })
    const [state, card] = [(await page.getByRole('status').locator('div > div').boundingBox())!, (await item(page, 2).boundingBox())!]
    expect([state.x, state.width], `${width}px`).toEqual([card.x, card.width])
  }
})
