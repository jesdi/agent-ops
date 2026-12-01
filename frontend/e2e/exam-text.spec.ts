import { expect, test, type Locator, type Page } from '@playwright/test'

// Code and diffs on the exam page (exam-page-redesign requirements 4, 7, 9 and 13). Every exam response is routed here, and
// made up. What they look like, how they scroll and what a real selection quotes are measured.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const SHA = '4f1c2ab'.padEnd(40, '0')
const LONG_LINE = `const route = ${'planRoute(parcel, courier, depot) ?? '.repeat(6)}null`
const FENCED = `def scan(parcel):\n\n    store(parcel)\n    ${LONG_LINE}\n`
const PROMPT = `What do \`retry()\` and __init__ do to List<int>?\nAnd on this line?\n\n\n- a  b\n\`\`\`py\n${FENCED}\`\`\`\n\nWhy is it stored ![x](https://example.com/x.png) first?`
const OPTION = 'Call `retry()`'
const HUNK = [
  'diff --git a/scan.sql b/scan.sql', '--- a/scan.sql', '+++ b/scan.sql', '@@ -1,4 +1,4 @@ scans', ' select parcel', '', '--- comment',
  `+  ${LONG_LINE}`, '+', ' from scans', '',
].join('\n')
const ADDED = [7, 8]
const REMOVED = [6]

const question = <T extends object>(q: T) => ({ tips: 0, tips_left: 3, assisted: false, thread: [], ...q })
const reply = { id: 't1', kind: 'question', message: 'Is a scan ever lost?', text: `It depends:\n\`\`\`ts\n${LONG_LINE}\n\`\`\``, status: 'done', error: null }
const base = { repo: 'acme/parcel-tracker', pr: 42, head_sha: SHA, debt: false, detail: 'attempt 1', attempt: 1, bypassed: null, tip_cap: 3 }
const open = {
  ...base, state: 'open', attempts: [],
  exam: {
    version: 1, repo: 'acme/parcel-tracker', pr: 42, head_sha: SHA, chat: true, general: [],
    questions: [
      question({ id: 'q1', type: 'choice', prompt: PROMPT, options: [OPTION, 'Wait'], thread: [reply] }),
      question({ id: 'q2', type: 'text', prompt: PROMPT }),
      question({ id: 'q3', type: 'text', prompt: 'Why is the parcel stored first?' }),
    ],
  },
}
const WRITTEN = '![x](https://example.com/x.png)\n[y](https://example.com/y)\n\n\n- z'
const graded = {
  ...base, state: 'passed', exam: null,
  attempts: [{
    attempt: 1, general: [], chat: true,
    questions: ['q1', 'q2'].map((id) => question({ id, type: 'text', prompt: PROMPT, tips_left: null })),
    result: { passed: true, score: 1, max: 2, questions: ['q1', 'q2'].map((id) => ({ id, concept: 'scans', points: 0.5, explanation: WRITTEN, feedback: WRITTEN, hunk: HUNK })) },
  }],
}

async function openPage(page: Page, view: object, width = 1280) {
  await page.setViewportSize({ width, height: 800 })
  await page.route(API, (route) => route.fulfill({ json: view }))
  await page.goto(PAGE)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await page.evaluate('document.fonts.ready')
}

const codeBox = (page: Page) => page.getByRole('group', { name: 'Code', exact: true })
const diffBox = (page: Page) => page.getByRole('group', { name: 'Diff', exact: true })
const css = (of: Locator, property: string) => of.evaluate((el, name) => getComputedStyle(el).getPropertyValue(name), property)
const height = async (of: Locator) => (await of.boundingBox())!.height

test('only code in a prompt looks like code, and the rest is as written, with its spaces and line breaks', async ({ page }) => {
  await openPage(page, open)
  const prompt = page.locator('#question-1-1-prompt')
  expect(await prompt.evaluate((el) => el.textContent)).toBe(PROMPT.replace('`retry()`', 'retry()').replace('```py\n', '').replace('```\n', ''))
  for (const code of [prompt.getByText('retry()', { exact: true }), codeBox(page).first()]) {
    expect(await css(code, 'font-family')).toContain('monospace')
    expect(await css(code, 'background-color')).not.toBe(await css(prompt, 'background-color'))
  }
  expect(await css(prompt, 'font-family')).not.toContain('monospace')
  // 2 lines, 2 blank ones, a list line, the box with a margin above and below it, a blank line and the last line
  const line = parseFloat(await css(prompt, 'line-height'))
  expect(await height(prompt)).toBeCloseTo(7 * line + await height(codeBox(page).first()) + 2 * 8, 0)
  expect(await codeBox(page).first().evaluate((el) => {
    const style = getComputedStyle(el)
    return (el.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)) / parseFloat(style.lineHeight)
  })).toBeCloseTo(4, 1)
  await expect(page.locator('label').first()).toHaveText(OPTION)
})

test('the prompt, with its code, names its answer, also in the browser itself', async ({ page, context }) => {
  await openPage(page, open)
  const name = /^What do retry\(\) and __init__ do to List<int>\? And on this line\? .*store\(parcel\).* Why is it stored .* first\?$/
  await expect(page.getByRole('textbox', { name }).first()).toBeVisible()
  await expect(page.getByRole('radiogroup', { name })).toBeVisible()
  const client = await context.newCDPSession(page)
  const { nodes } = await client.send('Accessibility.getFullAXTree')
  const named = (role: string) => nodes.filter((n) => n.role?.value === role).map((n) => (n.name?.value as string).replace(/\s+/g, ' '))
  expect(named('radiogroup')).toEqual([expect.stringMatching(name)])
  expect(named('textbox')[0]).toMatch(name)
  expect(named('group').filter((n) => n === 'Code')).toHaveLength(2)
})

test('images and links appear as written, with no request', async ({ page }) => {
  const requests: string[] = []
  page.on('request', (r) => requests.push(r.url()))
  await page.route(/example\.com/, (route) => route.abort())
  await openPage(page, graded)
  const written = page.getByText('[y](https://example.com/y)')
  await expect(written).toHaveCount(4)
  for (const text of await written.all()) {
    expect(await text.evaluate((el) => (el as HTMLElement).innerText)).toBe(WRITTEN)
    expect(await height(text)).toBeCloseTo(5 * parseFloat(await css(text, 'line-height')), 0)
  }
  expect(await page.locator('main :is(img, a)').count()).toBe(0)
  await page.evaluate("fetch('/favicon.svg?last')")   // anything the page asked for while it showed the text came before this
  await expect.poll(() => requests.some((url) => url.endsWith('?last'))).toBe(true)
  expect(requests.filter((url) => url.includes('example.com'))).toEqual([])
})

/** A colour as sRGB numbers, whichever way the browser writes it. */
const rgb = (page: Page, colour: string) => page.evaluate((value) => {
  const context = document.createElement('canvas').getContext('2d')!
  context.fillStyle = value
  context.fillRect(0, 0, 1, 1)
  return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3)
}, colour)

const luminance = (colour: number[]) => {
  const [r, g, b] = colour.map((c) => (c / 255 <= 0.04045 ? c / 255 / 12.92 : ((c / 255 + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!
}
const contrast = (a: number[], b: number[]) => {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x)
  return (light! + 0.05) / (dark! + 0.05)
}

const DIFF = {
  light: { add: ['#e3f5ea', '#14532d'], del: ['#fce9eb', '#841f31'] },
  dark: { add: ['#12291d', '#a7ecc1'], del: ['#34191e', '#f9bac2'] },
}
for (const colorScheme of ['light', 'dark'] as const) {
  test(`only added and removed lines have the diff colours, and all text is readable, in ${colorScheme}`, async ({ page }, info) => {
    await page.emulateMedia({ colorScheme })
    await openPage(page, graded)
    const diff = diffBox(page).first()
    expect(await diff.evaluate((el) => el.textContent)).toBe(HUNK)
    const surface = await css(diff, 'background-color')
    const measured: string[] = []
    for (const [i, line] of (await diff.locator('span').all()).entries()) {
      const colours = [await css(line, 'background-color'), await css(line, 'color')]
      const look = ADDED.includes(i) ? 'add' : REMOVED.includes(i) ? 'del' : null
      if (look) {
        expect([await rgb(page, colours[0]!), await rgb(page, colours[1]!)]).toEqual(await Promise.all(DIFF[colorScheme][look].map((c) => rgb(page, c))))
      } else {
        expect(colours[0]).toBe('rgba(0, 0, 0, 0)')
      }
      const ratio = contrast(await rgb(page, look ? colours[0]! : surface), await rgb(page, colours[1]!))
      measured.push(`${look ?? 'plain'} ${ratio.toFixed(2)}`)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
      // one row each, as wide as the longest line, also the empty ones
      expect(await line.evaluate((el) => [el.clientHeight / parseFloat(getComputedStyle(el).lineHeight), el.clientWidth === el.parentElement!.clientWidth])).toEqual([1, true])
    }
    expect(measured).toHaveLength(HUNK.split('\n').length - 1)
    for (const code of [codeBox(page).first(), page.locator('#question-1-1-prompt code')]) {
      const ratio = contrast(await rgb(page, await css(code, 'background-color')), await rgb(page, await css(code, 'color')))
      measured.push(`code ${ratio.toFixed(2)}`)
      expect(ratio).toBeGreaterThanOrEqual(4.5)
    }
    info.annotations.push({ type: 'contrast', description: `${colorScheme}: ${[...new Set(measured)].join(', ')}` })
  })
}

/** Whether the page, the box or its ring is where it should not be: the ring is 4px outside the box. */
const focusedBox = (of: Locator) => of.evaluate((el) => {
  const { top, bottom, left, right } = el.getBoundingClientRect()
  const ring = getComputedStyle(el)
  const bar = [...document.querySelectorAll('button')].find((b) => b.textContent === 'Chat')!.parentElement!.getBoundingClientRect()
  let clipped = false
  for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
    const { overflowX, overflowY } = getComputedStyle(up)
    const box = up.getBoundingClientRect()
    if (overflowX + overflowY !== 'visiblevisible' && (left - 4 < box.left || right + 4 > box.right || top - 4 < box.top || bottom + 4 > box.bottom)) clipped = true
  }
  return {
    focused: document.activeElement === el, clipped, ring: ring.outlineStyle !== 'none' && parseFloat(ring.outlineWidth) >= 2,
    shown: top - 4 >= 0 && bottom + 4 <= bar.top && left - 4 >= 0 && right + 4 <= innerWidth,
    upDown: el.scrollHeight - el.clientHeight,
  }
})

for (const [kind, view] of [['Code', open], ['Diff', graded]] as const) {
  test(`at 390px long lines scroll in their own "${kind}" box, from the keyboard, and the page stays where it is`, async ({ page }) => {
    await openPage(page, view, 390)
    const sideways = () => page.evaluate('document.documentElement.scrollWidth - document.documentElement.clientWidth')
    expect(await sideways()).toBe(0)
    const boxes = page.getByRole('group', { name: kind, exact: true })
    await expect(boxes).toHaveCount(2)
    for (const at of await boxes.all()) {
      expect(await at.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeGreaterThan(300)
      for (const key of ['Tab', 'Shift+Tab']) {
        // from the control next to it, with the box out of view
        await at.focus()
        await page.keyboard.press(key === 'Tab' ? 'Shift+Tab' : 'Tab')
        await page.evaluate(`scrollTo(0, ${key === 'Tab' ? 0 : 1e6})`)
        await page.keyboard.press(key)
        await expect(at).toBeFocused()
        expect(await focusedBox(at)).toEqual({ focused: true, clipped: false, ring: true, shown: true, upDown: 0 })
      }
      const scrollY = await page.evaluate('scrollY')
      await page.keyboard.press('ArrowRight')
      await expect.poll(() => at.evaluate((el) => el.scrollLeft)).toBeGreaterThan(0)
      await at.evaluate((el) => { el.scrollLeft = el.scrollWidth })
      // to a word at its far end, as a search on the page would
      await at.evaluate((el) => { (el.querySelector('span') ?? el).scrollIntoView({ block: 'nearest', inline: 'nearest' }) })
      await at.evaluate((el) => { el.blur(); el.focus() })
      expect(await page.evaluate('scrollY')).toBe(scrollY)
      expect(await sideways()).toBe(0)
    }
  })
}

test('long inline code wraps at 390px, and stays as wide as the code boxes', async ({ page }) => {
  const prompt = `Why \`${'parcelTrackerCourierRetryBackoffPolicy'.repeat(3)}\`?\n\`\`\`\nretry()\n\`\`\``
  await openPage(page, { ...open, exam: { ...open.exam, questions: [question({ id: 'q1', type: 'text', prompt })] } }, 390)
  const edges = (of: Locator) => of.evaluate((el) => [...el.getClientRects()].map((r) => r.right))
  const answer = (await edges(page.getByRole('textbox')))[0]!
  expect(await edges(codeBox(page))).toEqual([answer])
  const rows = await edges(page.locator('main code'))
  expect(rows.length).toBeGreaterThan(2)
  expect(Math.max(...rows) + 1).toBeLessThanOrEqual(answer)   // its border is 1px outside it
})

test('code in a chat reply looks as before: it wraps, and takes no focus', async ({ page }) => {
  await openPage(page, open, 390)
  const code = page.getByRole('listitem').filter({ hasText: reply.message }).locator('pre').last()
  await expect(code).toHaveText(LONG_LINE)
  const look = await code.evaluate((el) => {
    const style = getComputedStyle(el)
    return ['white-space', 'overflow-wrap', 'overflow-x', 'padding', 'margin', 'font-size', 'line-height', 'font-weight', 'border-width', 'border-radius', 'tab-size']
      .map((property) => style.getPropertyValue(property))
  })
  expect(look).toEqual(['pre-wrap', 'anywhere', 'visible', '8px', '0px', '12px', '16px', '400', '1px', '4px', '4'])
  expect(await css(code, 'background-color')).toBe(await css(page.locator('body'), 'background-color'))
  expect(await code.evaluate((el) => [el.scrollWidth - el.clientWidth, el.tabIndex, el.role])).toEqual([0, -1, null])
})

/** Selects what `of` holds with the mouse: a drag from before its first character to the end of its last line. */
async function drag(page: Page, of: Locator) {
  await of.scrollIntoViewIfNeeded()
  const [from, to] = await of.evaluate((el) => {
    const rows: DOMRect[] = []
    const texts = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    for (let text = texts.nextNode(); text; text = texts.nextNode()) {
      const range = document.createRange()
      range.selectNodeContents(text)
      rows.push(...[...range.getClientRects()].filter((r) => r.width > 0))
    }
    const [first, last] = [rows[0]!, rows.at(-1)!]
    return [[first.left + 1, first.top + first.height / 2], [last.right + 4, last.top + last.height / 2]]
  }) as [[number, number], [number, number]]
  await page.mouse.move(...from)
  await page.mouse.down()
  await page.mouse.move(...to, { steps: 5 })
  await page.mouse.up()
}

const SHORT = '@@ -1,3 +1,4 @@ scans\n select parcel\n\n--- comment\n+\torder  by at\n+\n from scans\n'
test('a selection in a code box or a diff quotes its exact text', async ({ page }) => {
  const code = 'def scan(parcel):\n\n    store(parcel)  # `once`\n\treturn'
  const view = { ...graded, attempts: [{ ...graded.attempts[0], questions: [question({ id: 'q1', type: 'text', prompt: `Why?\n\`\`\`\n${code}\n\`\`\`` })],
    result: { passed: true, score: 0.5, max: 1, questions: [{ id: 'q1', concept: 'scans', points: 0.5, hunk: SHORT }] } }] }
  await openPage(page, view)
  const message = page.getByRole('textbox', { name: 'Message about this question' })
  for (const [box, text] of [[codeBox(page), code], [diffBox(page), SHORT.trim()]] as const) {
    await drag(page, box)
    expect(await page.evaluate("getSelection().toString().trim()")).toBe(text)
    await expect(message).toHaveValue(`> ${text}\n\n`)
  }
})
