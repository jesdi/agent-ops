import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Link, Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { renderWithProviders } from '../../test/render'
import { server } from '../../test/msw-server'
import { examView, keptAttempt, keptQuestion, openExam, question } from '../../test/exam'
import { ExamPage } from '../ExamPage'

// Which exam the unsent answers belong to (exam-page-redesign requirement 12): the same repo, PR, attempt, head SHA and
// questions (their order, and each one's id, type, prompt and options). Every exam here is made up.
const URL_PATH = '/api/exam/jesdi/general-skills/240'
const NEW_EXAM = "This is a new exam. Your earlier answers weren't carried over."

const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: ['the head SHA', 'the base SHA', 'the merge SHA'] })
const q2 = question({ id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?' })
const open = examView([q1, q2])

/** The exam page, its reads answered with the last view served. */
async function openExamPage() {
  const api = { respond: (): Response => HttpResponse.json(open), reads: 0 }
  server.use(http.get(URL_PATH, () => { api.reads += 1; return api.respond() }))
  renderWithProviders(<>
    <Link to="/exam/jesdi/general-skills/241">other PR</Link>
    <Routes><Route path="/exam/:owner/:name/:pr" element={<ExamPage />} /></Routes>
  </>, { route: '/exam/jesdi/general-skills/240' })
  await screen.findByText(q1.prompt)
  /** A background refresh (the tab is shown again) that gets `respond`'s response, once the page has taken it in. */
  const refreshWith = async (respond: () => Response) => {
    api.respond = respond
    const reads = api.reads
    act(() => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
    await waitFor(() => expect(api.reads).toBe(reads + 1))
    await act(() => new Promise((r) => setTimeout(r, 50)))
  }
  return { api, refreshWith, refresh: (view: JsonBodyType) => refreshWith(() => HttpResponse.json(view)) }
}

const answerBox = () => screen.getByRole('textbox', { name: q2.prompt })
const askBox = () => screen.queryByRole('textbox', { name: 'Message about this question' })
const submit = () => screen.getByRole('button', { name: 'Submit answers' })

async function answerAll() {
  await userEvent.click(screen.getByRole('radio', { name: 'the merge SHA' }))
  await userEvent.type(answerBox(), 'Because main may have moved.')
}
async function askUnsent() {
  await userEvent.click(screen.getAllByRole('button', { name: 'Ask' })[0]!)
  await userEvent.type(askBox()!, 'Is it the head?')
}
function expectAnswers() {
  expect(screen.getByRole('radio', { name: 'the merge SHA' })).toBeChecked()
  expect(answerBox()).toHaveValue('Because main may have moved.')
  expect(submit()).toBeEnabled()
}
/** No answer is selected or typed, in any box on the page. */
function expectEmpty() {
  screen.queryAllByRole('radio').forEach((radio) => expect(radio).not.toBeChecked())
  screen.queryAllByRole('textbox').forEach((box) => expect(box).toHaveValue(''))
  expect(submit()).toBeDisabled()
}
const expectNotice = () => expect(screen.getByRole('status')).toHaveTextContent(NEW_EXAM)
const expectNoNotice = () => expect(screen.queryByText(/new exam/i)).not.toBeInTheDocument()

describe('exam page answers', () => {
  it.each([
    ['its questions in another order', examView([q2, q1])],
    ['another question', examView([q1, q2, question({ id: 'q3', type: 'text', prompt: 'Who holds the lease?' })])],
    ['one question fewer', examView([q1])],
    ['a question with another id', examView([{ ...q1, id: 'q9' }, q2])],
    ['a question of another type', examView([q1, { ...q2, type: 'choice' }])],
    ['a question with an edited prompt', examView([{ ...q1, prompt: 'Which SHA does the lease not compare?' }, q2])],
    ['an edited option', examView([{ ...q1, options: ['the head SHA', 'the base SHA', 'the tree SHA'] }, q2])],
    ['another option', examView([{ ...q1, options: [...q1.options, 'the tree SHA'] }, q2])],
    ['its options in another order', examView([{ ...q1, options: ['the merge SHA', 'the base SHA', 'the head SHA'] }, q2])],
    ['another head SHA', { ...open, head_sha: 'b'.repeat(40) }],
    ['another attempt', { ...open, attempt: 2 }],
  ])('do not move to an exam with %s, and the page says so', async (_, other) => {
    const { refresh } = await openExamPage()
    await answerAll()
    await askUnsent()
    await refresh(other)
    expectEmpty()
    expect(askBox()).not.toBeInTheDocument()
    expectNotice()
  })

  const other = examView([{ ...q1, options: [...q1.options].reverse() }, q2])
  const waiting = { ...open, exam: null }
  const BETWEEN: [string, () => Response][] = [
    ['generating', () => HttpResponse.json({ ...waiting, state: 'generating', head_sha: null, attempt: 0 })],
    ['new', () => HttpResponse.json({ ...waiting, state: 'new' })],
    ['error', () => HttpResponse.json({ ...waiting, state: 'error', detail: 'the checkout failed' })],
    ['gone (a 404)', () => HttpResponse.json({ detail: 'no exam' }, { status: 404 })],
  ]

  it.each(BETWEEN)('do not move to a different exam that opens after the exam is %s, and only then the page says so', async (_, between) => {
    const { refresh, refreshWith } = await openExamPage()
    await answerAll()
    await refreshWith(between)
    expect(screen.queryByText(q1.prompt)).not.toBeInTheDocument()
    expectNoNotice()
    await refresh(other)
    expectEmpty()
    expectNotice()
  })

  it.each(BETWEEN)('are still there, with no notice, when the same exam opens again after it is %s', async (_, between) => {
    const { refresh, refreshWith } = await openExamPage()
    await answerAll()
    await refreshWith(between)
    expect(screen.queryByText(q1.prompt)).not.toBeInTheDocument()
    await refresh({ ...open, detail: 'attempt 1, open again' })
    expectAnswers()
    expectNoNotice()
  })

  const kept1 = keptQuestion(q1)
  const kept2 = keptQuestion(q2)
  const grading = { ...waiting, state: 'grading', attempts: [keptAttempt(1, [kept1, kept2], null)] }
  const failed = keptAttempt(1, [kept1, kept2], { passed: false, score: 0, max: 2, questions: [] })
  const q3 = question({ id: 'q1', type: 'choice', prompt: 'Who owns the lease after a restart?', options: ['the old runner', 'the new runner'] })
  const followUp = (attempts: object[], attempt = 2) => ({ ...examView([q3]), attempt, attempts })
  const submitGets = (response: () => Response) => server.use(http.post(`${URL_PATH}/answers`, response))

  it('say nothing in the follow-up of the attempt that was submitted', async () => {
    const { refresh } = await openExamPage()
    submitGets(() => HttpResponse.json(grading, { status: 202 }))
    await answerAll()
    await userEvent.click(submit())
    await screen.findByText('Grading your answers…')
    await refresh(followUp([failed]))
    expectEmpty()
    expectNoNotice()
  })

  it('say nothing in the follow-up of an attempt whose response was lost', async () => {
    const { refresh } = await openExamPage()
    submitGets(() => HttpResponse.error())
    await answerAll()
    await userEvent.click(submit())
    await screen.findByRole('alert')
    await refresh({ ...followUp([failed]), head_sha: 'b'.repeat(40) })   // the head can change once it is submitted
    expectEmpty()
    expectNoNotice()
  })

  it('say nothing in a restarted exam, which no longer lists the attempt seen as submitted', async () => {
    const { refresh } = await openExamPage()
    await answerAll()
    await refresh(grading)
    await refresh(other)
    expectEmpty()
    expectNoNotice()
  })

  it.each([
    ['the same number and other questions', keptAttempt(1, [kept1], null), 2],
    ['the same questions and another number', keptAttempt(2, [kept1, kept2], null), 3],
  ])('are unsent when the submitted attempt has %s', async (_, submitted, attempt) => {
    const { refresh } = await openExamPage()
    await answerAll()
    await refresh(followUp([submitted], attempt))
    expectEmpty()
    expectNotice()
  })

  const reply = { id: 't1', kind: 'tip', message: '', text: 'Look at what the lease stores.', status: 'done', error: null }
  it.each([
    ['a new tip', examView([{ ...q1, tips: 1, tips_left: 2, assisted: true, thread: [reply] }, q2])],
    ['a chat reply', examView([q1, { ...q2, thread: [{ ...reply, kind: 'question', message: 'why?' }] }])],
    ['a reply in the general chat', { ...open, exam: openExam([q1, q2], { general: [{ ...reply, kind: 'general' }] }) }],
    ['an assisted mark', examView([{ ...q1, assisted: true }, q2])],
    ['a bypassed question', { ...open, bypassed: 'q1' }],
    ['no options as null instead of missing', examView([q1, { ...q2, options: null }])],
  ])('stay, with the unsent message and no notice, when a refresh of the same exam brings %s', async (_, view) => {
    const { refresh } = await openExamPage()
    await answerAll()
    await askUnsent()
    const box = answerBox()
    await refresh(view)
    expectAnswers()
    expect(answerBox()).toBe(box)   // the form did not remount
    expect(askBox()).toHaveValue('Is it the head?')
    expectNoNotice()
  })

  it.each([
    ['never had any', async () => {}],
    ['had only an unsent message', askUnsent],
    ['had one that was emptied', async () => {
      await userEvent.type(answerBox(), 'M')
      await userEvent.clear(answerBox())
    }],
  ])('need no notice when the exam %s', async (_, use) => {
    const { refresh } = await openExamPage()
    await use()
    await refresh(other)
    expectEmpty()
    expectNoNotice()
    await refresh({ ...waiting, state: 'generating' })
    await refresh(open)
    expectEmpty()
    expectNoNotice()
  })

  it('had by the old exam are mentioned while the new one is open, whatever its own answers, and only then', async () => {
    const { refresh, refreshWith } = await openExamPage()
    await userEvent.type(answerBox(), 'M')   // one answer is enough
    await refresh(other)
    await answerAll()
    await refresh({ ...other, detail: 'attempt 1, read again' })
    expectAnswers()
    expectNotice()
    await refreshWith(() => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 }))
    expect(screen.getByText(NEW_EXAM)).toBeInTheDocument()
    expectAnswers()
    await refresh({ ...waiting, state: 'error', detail: 'the checkout failed' })
    expectNoNotice()
    await refresh(other)
    expectAnswers()
    expectNotice()
    await userEvent.clear(answerBox())
    await refresh(grading)
    expectNoNotice()
  })

  it('had by an exam before the last one are not mentioned again', async () => {
    const { refresh } = await openExamPage()
    await answerAll()
    await refresh(other)
    expectNotice()
    await refresh(open)   // `other` had none, and the answers given up for it do not come back
    expectEmpty()
    expectNoNotice()
  })

  it('do not move to the same questions of another PR', async () => {
    await openExamPage()
    server.use(http.get('/api/exam/jesdi/general-skills/241', () => HttpResponse.json({ ...open, pr: 241 })))
    await answerAll()
    await userEvent.click(screen.getByRole('link', { name: 'other PR' }))
    await screen.findByText('Exam for jesdi/general-skills #241')
    expectEmpty()
    expectNoNotice()
  })

  it('stay when a submit gets a 409 and the exam is still the same', async () => {
    const { api } = await openExamPage()
    submitGets(() => HttpResponse.json({ detail: 'exam changed' }, { status: 409 }))
    await answerAll()
    await userEvent.click(submit())
    expect(await screen.findByText('The exam has changed; it was reloaded.')).toBeInTheDocument()
    await waitFor(() => expect(api.reads).toBe(2))
    await act(() => new Promise((r) => setTimeout(r, 50)))
    expectAnswers()
    expectNoNotice()
  })
})
