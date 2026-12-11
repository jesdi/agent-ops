import { expect, test, type Page } from '@playwright/test'

// Checking a choice answer against the fake API, then a pass with its stars and XP. The fake locks q1 ("the base SHA" is
// right), keeps the streak, and grades a submit with q2 bypassed as a pass of 1 / 1: 3 stars and 10 XP.
const PAGE = '/exam/jesdi/general-skills/240'
const Q1 = 'Which SHA does the lease compare?'
const Q2 = 'Why is the base SHA rechecked before merging?'
const questionOf = (page: Page, prompt: string) => page.locator('li', { hasText: prompt }).last()

test.beforeEach(async ({ request }) => {
  await request.post('/__control__/reset')
})

test('a checked answer is locked and explained, and a pass shows its stars and XP', async ({ page }) => {
  page.on('dialog', (dialog) => dialog.accept())
  await page.goto(PAGE)
  const q1 = questionOf(page, Q1)
  await expect(q1.getByRole('button', { name: 'Check' })).toBeDisabled()
  await q1.getByRole('radio', { name: 'the base SHA' }).check()
  await q1.getByRole('button', { name: 'Check' }).click()
  await expect(q1.getByText('Correct', { exact: true })).toBeVisible()
  await expect(q1.getByText(/The lease records the base SHA/)).toBeVisible()
  await expect(q1.getByRole('group', { name: 'Diff' })).toContainText('+    lease.sha = pr.base_sha')
  await expect(q1.getByRole('radio')).toHaveCount(0)
  await expect(q1.getByRole('listitem').filter({ hasText: 'the base SHA, your answer, right answer' })).toBeVisible()
  for (const name of ['Check', /^tip/i, 'Bypass']) await expect(q1.getByRole('button', { name })).toHaveCount(0)
  await expect(page.getByText('Streak 1 · Best 1 · 0 XP')).toBeVisible()

  await questionOf(page, Q2).getByRole('button', { name: 'Bypass' }).click()
  await page.getByRole('button', { name: 'Submit answers' }).click()
  await expect(page.getByRole('img', { name: '3 of 3 stars' })).toBeVisible({ timeout: 15000 })
  await expect(page.getByText('+10 XP')).toBeVisible()
  await expect(page.getByText('Streak 1 · Best 1 · 10 XP')).toBeVisible()
})

for (const reducedMotion of ['no-preference', 'reduce'] as const) {
  test(`a pass brings its stars in unless motion is reduced (${reducedMotion})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion })
    page.on('dialog', (dialog) => dialog.accept())
    await page.goto(PAGE)
    await questionOf(page, Q2).getByRole('button', { name: 'Bypass' }).click()
    await page.getByRole('radio', { name: 'the base SHA' }).check()
    await page.getByRole('button', { name: 'Submit answers' }).click()
    const star = page.getByRole('img', { name: '3 of 3 stars' }).locator('svg').first()
    await expect(star).toBeVisible({ timeout: 15000 })
    const animation = await star.evaluate((el) => getComputedStyle(el).animationName)
    expect(animation).toBe(reducedMotion === 'reduce' ? 'none' : 'star-in')
  })
}
