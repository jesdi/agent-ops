import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { renderWithProviders } from '../../test/render'
import { server } from '../../test/msw-server'
import { examView, keptAttempt, keptQuestion, question, SHA } from '../../test/exam'
import { ExamPage } from '../ExamPage'

// Interface under test:
//   a choice question of the open attempt has a "Check" button, enabled once an option is picked, that sends
//   POST /api/exam/jesdi/general-skills/240/check {attempt, head_sha, question, answer}, answered with the exam view;
//   a checked question has `checked` {answer, correct, correct_answer, explanation, hunk} and `tips_left` null: its
//   options are locked, it shows Correct or Incorrect, the right answer when missed, the explanation and the hunk, and
//   it has no Check, Tip or Bypass; the outline counts it as ready and says how many were correct;
//   the view's `stats` {streak, best, xp} shows under the title once there is any; a result has `stars` and `xp`.
const URL_PATH = '/api/exam/jesdi/general-skills/240'
const OPTIONS = ['the head SHA', 'the base SHA']
const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: OPTIONS })
const q2 = question({ id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?' })
const KEY = { correct_answer: 1, explanation: 'The lease holds the `base` SHA.', hunk: '@@ -1 +1 @@\n-head\n+base' }
const open = examView([q1, q2])
const checkedAs = (answer: number, stats = { streak: 1, best: 1, xp: 0 }) => examView([
  { ...q1, tips_left: null, checked: { answer, correct: answer === 1, ...KEY } }, q2,
], { stats })

function renderExam() {
  return renderWithProviders(<Routes>
    <Route path="/exam/:owner/:name/:pr" element={<ExamPage />} />
  </Routes>, { route: '/exam/jesdi/general-skills/240' })
}
const serve = (body: JsonBodyType) => server.use(http.get(URL_PATH, () => HttpResponse.json(body)))
const card = () => screen.getByText(q1.prompt).closest('li') as HTMLElement
const checkButton = () => within(card()).queryByRole('button', { name: 'Check' })
const outline = () => screen.getByRole('navigation', { name: 'Questions' })

describe('checking a choice answer', () => {
  it('is enabled once an option is picked, sends it, and shows the verdict with the key in place of Tip and Bypass', async () => {
    serve(open)
    const bodies: unknown[] = []
    server.use(http.post(`${URL_PATH}/check`, async ({ request }) => {
      bodies.push(await request.json())
      return HttpResponse.json(checkedAs(1))
    }))
    renderExam()
    await screen.findByText(q1.prompt)
    expect(checkButton()).toBeDisabled()
    expect(within(screen.getByText(q2.prompt).closest('li')!).queryByRole('button', { name: 'Check' })).toBeNull()
    await userEvent.click(screen.getByRole('radio', { name: 'the base SHA' }))
    await userEvent.click(checkButton()!)
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, question: 'q1', answer: 1 }]))
    expect(await within(card()).findByText('Correct')).toBeInTheDocument()
    await waitFor(() => expect(within(card()).getByText('Correct')).toHaveFocus())   // the verdict takes the focus Check had
    expect(within(card()).getByText('base')).toBeInTheDocument()   // the explanation's code
    expect(within(card()).getByRole('group', { name: 'Diff' })).toHaveTextContent('+base')
    expect(within(card()).queryAllByRole('radio')).toEqual([])
    expect(within(card()).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['the head SHA', 'the base SHA, your answer, right answer'])
    for (const name of ['Check', 'Tip 0 / 3', 'Bypass']) expect(within(card()).queryByRole('button', { name })).toBeNull()
    expect(within(card()).getByRole('button', { name: 'Ask' })).toBeInTheDocument()
    expect(within(outline()).getByText('1 / 2 answered · 1 correct')).toBeInTheDocument()
    expect(within(outline()).getByRole('link', { name: 'Question 1 Correct' })).toBeInTheDocument()
    expect(screen.getByText('Streak 1 · Best 1 · 0 XP')).toBeInTheDocument()
  })

  it('shows a wrong answer, and marks the right one', async () => {
    serve(checkedAs(0, { streak: 0, best: 3, xp: 40 }))
    renderExam()
    await screen.findByText(q1.prompt)
    expect(within(card()).getByText('Incorrect')).toBeInTheDocument()
    expect(within(card()).getAllByRole('listitem').map((li) => li.textContent)).toEqual(['the head SHA, your answer', 'the base SHA, right answer'])
    expect(within(outline()).getByText('1 / 2 answered · 0 correct')).toBeInTheDocument()
    expect(screen.getByText('Streak 0 · Best 3 · 40 XP')).toBeInTheDocument()
  })

  it('reloads the exam when the check is refused', async () => {
    serve(open)
    server.use(http.post(`${URL_PATH}/check`, () => HttpResponse.json({ detail: 'locked' }, { status: 409 })))
    renderExam()
    await screen.findByText(q1.prompt)
    await userEvent.click(screen.getByRole('radio', { name: 'the head SHA' }))
    await userEvent.click(checkButton()!)
    expect(await screen.findByText('The exam has changed; it was reloaded.')).toBeInTheDocument()
  })

  it('says nothing of stats before the first check or grade', async () => {
    serve(open)
    renderExam()
    await screen.findByText(q1.prompt)
    expect(screen.queryByText(/XP/)).toBeNull()
  })
})

describe('a graded attempt', () => {
  const graded = (passed: boolean, stars: number, xp: number) => examView([], {
    state: passed ? 'passed' : 'generating', exam: null,
    attempts: [keptAttempt(1, [keptQuestion(q1)], { passed, score: 2, max: 2, stars, xp, questions: [{ id: 'q1', concept: 'lease', points: 1 }] })],
  })

  it('shows its stars and XP in a banner when it passed', async () => {
    serve(graded(true, 3, 30))
    renderExam()
    const stars = await screen.findByRole('img', { name: '3 of 3 stars' })
    expect(screen.getByText('+30 XP')).toBeInTheDocument()
    expect(stars.parentElement).toHaveClass('bg-mark-full-bg')
  })

  it('shows no star and no banner when it failed', async () => {
    serve(graded(false, 0, 20))
    renderExam()
    const stars = await screen.findByRole('img', { name: '0 of 3 stars' })
    expect(screen.getByText('+20 XP')).toBeInTheDocument()
    expect(stars.parentElement).not.toHaveClass('bg-mark-full-bg')
  })
})
