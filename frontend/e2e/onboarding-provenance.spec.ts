import { expect, test } from '@playwright/test'

// #267: values the operator supplies read "Entered by you", never a bare "you" or "Not inspected yet".

test('a typed gate command reads as entered by the operator', async ({ page }) => {
  await page.goto('/onboarding/new')
  await page.getByLabel('Gate command', { exact: true }).fill('make gate')
  await expect(page.getByText('Entered by you', { exact: true })).toBeVisible()
  await expect(page.getByText('you', { exact: true })).toHaveCount(0)
})

test('a board the operator typed shows the operator as its source in proposal review', async ({ page }) => {
  const board = { owner: 'example', number: 4 }
  await page.route('**/api/onboarding/analytics', route => route.fulfill({ json: {
    project: 'analytics', status: 'open', request_revision: 'request-typed', edit_mode: 'repositories',
    request: { repos: ['example/analytics'], board, commands: [{ setup_cmd: null, gate_cmd: 'make gate', verify_cmd: null, services: null }] },
    proposal: { name: 'analytics', paused: true, board, repositories: [{
      name: 'analytics', repo: 'example/analytics', github_id: 202, clone_path: '/repos/analytics', worktrees_path: '/worktrees/analytics',
      setup_cmd: '', gate_cmd: 'make gate', verify_cmd: '', services: [],
    }] },
    inspection: { repositories: [] },
    can_confirm: true, revision: 'proposal-typed', confirmed_revision: '', awaiting: 'confirm', notice: '', pending: [], pr_url: '', updated_at: '',
    steps: [{ name: 'resolve', state: 'verified', detail: '', link: '', since: '' }],
  } }))
  await page.goto('/onboarding/projects/analytics')
  await page.getByRole('button', { name: 'Review proposal', exact: true }).click()
  const review = page.getByRole('region', { name: 'Review proposal', exact: true })
  const boardBlock = review.getByText('example/4', { exact: true }).locator('..')
  await expect(boardBlock.getByText('Entered by you', { exact: true })).toBeVisible()
  await expect(boardBlock.getByText('Not inspected yet', { exact: true })).toHaveCount(0)
})
