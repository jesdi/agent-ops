import { expect, test, type Page, type Route } from '@playwright/test'

// The exam page in its own states and failures (exam-page-redesign). Every exam response is routed here, and made up.
const PAGE = '/exam/acme/parcel-tracker/42'
const API = '**/api/exam/acme/parcel-tracker/42'
const SHA = '4f1c2ab'.padEnd(40, '0')
const Q1 = 'What happens to a parcel whose scan arrives twice?'
const Q2 = 'Why is the parcel stored before the courier is called?'
const question = (q: object) => ({ tips: 0, tips_left: 3, assisted: false, thread: [], ...q })
const view = {
  repo: 'acme/parcel-tracker', pr: 42, state: 'open', head_sha: SHA, debt: false, detail: 'attempt 1, 2 questions',
  attempt: 1, bypassed: null, attempts: [], tip_cap: 3,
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
