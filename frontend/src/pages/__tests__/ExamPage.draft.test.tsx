import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Link, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../../test/render'
import { server } from '../../test/msw-server'
import { examView, keptAttempt, keptQuestion, openExam, question } from '../../test/exam'
import { ExamPage } from '../ExamPage'

// Which exam the unsent answers belong to (exam-page-redesign requirement 12): the same repo, PR, attempt, head SHA and
// questions (their order, and each one's id, type, prompt and options). Then the draft of them this browser stores (15 to
// 18), put there as the design documents it. Every exam here is made up.
const URL_PATH = '/api/exam/jesdi/general-skills/240'
const NEW_EXAM = "This is a new exam. Your earlier answers weren't carried over."

const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: ['the head SHA', 'the base SHA', 'the merge SHA'] })
const q2 = question({ id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?' })
const open = examView([q1, q2])

/** The exam page, its reads answered with the last view served: first `first`, once it shows `shown`. */
async function openExamPage(first = (): Response => HttpResponse.json(open), shown: string | RegExp = q1.prompt) {
  const api = { respond: first, reads: 0 }
  server.use(http.get(URL_PATH, () => { api.reads += 1; return api.respond() }))
  renderWithProviders(<>
    <Link to="/exam/jesdi/general-skills/240">this PR</Link>
    <Link to="/exam/jesdi/general-skills/241">other PR</Link>
    <Routes><Route path="/exam/:owner/:name/:pr" element={<ExamPage />} /></Routes>
  </>, { route: '/exam/jesdi/general-skills/240' })
  await screen.findByText(shown)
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

const KEY = 'agent-ops:exam-draft:v1:jesdi/general-skills#240'
const RESTORED = 'Draft restored from this browser'
const questions = [
  ['q1', 'choice', 'Which SHA does the lease compare?', ['the head SHA', 'the base SHA', 'the merge SHA']],
  ['q2', 'text', 'Why is the base SHA rechecked before merging?', null],
]
const ANSWERS = { q1: 2, q2: 'Because main may have moved.' }

/** A draft of `open`, as stored, unless `more` says otherwise. */
const draftOf = (answers: object, more: object = {}) => ({ attempt: 1, head_sha: 'a'.repeat(40), questions, answers, ...more })
const store = (draft: object, key = KEY) => localStorage.setItem(key, JSON.stringify(draft))
const stored = (key = KEY): unknown => JSON.parse(localStorage.getItem(key) ?? 'null')
const clear = () => screen.getByRole('button', { name: 'Clear' })
const expectNotRestored = () => {
  expect(screen.queryByText(RESTORED)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
}

describe('exam page draft', () => {
  it('is saved on each change, with the identity of its exam', async () => {
    await openExamPage()
    expect(localStorage).toHaveLength(0)
    await userEvent.click(screen.getByRole('radio', { name: 'the head SHA' }))
    expect(stored()).toEqual(draftOf({ q1: 0 }))
    await userEvent.type(answerBox(), 'It')
    expect(stored()).toEqual(draftOf({ q1: 0, q2: 'It' }))
    await askUnsent()
    expect(stored()).toEqual(draftOf({ q1: 0, q2: 'It' }))
    expect(localStorage).toHaveLength(1)
    expectNotRestored()
  })

  it('is restored with a notice, until Clear empties every answer and deletes it', async () => {
    store(draftOf(ANSWERS))
    await openExamPage()
    expectAnswers()
    expect(screen.getByText(RESTORED)).toHaveAttribute('role', 'status')
    expectNoNotice()
    expect(stored()).toEqual(draftOf(ANSWERS))
    await userEvent.click(clear())
    expectEmpty()
    expectNotRestored()
    expect(localStorage).toHaveLength(0)
    cleanup()
    await openExamPage()
    expectEmpty()
    expectNotRestored()
  })

  it('is deleted once its last answer is emptied', async () => {
    store(draftOf({ q2: 'M' }))
    await openExamPage()
    await userEvent.clear(answerBox())
    expect(localStorage).toHaveLength(0)
    cleanup()
    await openExamPage()
    expectEmpty()
    expectNotRestored()
  })

  const reversed = examView([{ ...q1, options: [...q1.options].reverse() }, q2])
  const reversedQuestions = [['q1', 'choice', q1.prompt, ['the merge SHA', 'the base SHA', 'the head SHA']], questions[1]]
  const newHead = { ...open, head_sha: 'b'.repeat(40) }
  it.each([
    ['another head SHA', newHead],
    ['another attempt', { ...open, attempt: 2 }],
    ['its options in another order', reversed],
    ['its questions in another order', examView([q2, q1])],
    ['another prompt', examView([q1, { ...q2, prompt: 'Who holds the lease?' }])],
    ['another type', examView([q1, { ...q2, type: 'choice' }])],
  ])('is deleted, and the page says so, when the open exam has %s', async (_, view) => {
    store(draftOf(ANSWERS))
    await openExamPage(() => HttpResponse.json(view))
    expectEmpty()
    expectNotice()
    expectNotRestored()
    expect(localStorage).toHaveLength(0)
  })

  it('is deleted with the answers on the page when a refresh brings other questions for the same attempt and SHA', async () => {
    const { refresh } = await openExamPage()
    await userEvent.click(screen.getByRole('radio', { name: 'the merge SHA' }))
    expect(stored()).toEqual(draftOf({ q1: 2 }))
    await refresh(reversed)
    expectEmpty()
    expectNotice()
    expect(localStorage).toHaveLength(0)
  })

  it('restored for the last exam has no notice or Clear in the next one', async () => {
    store(draftOf(ANSWERS))
    const { refresh } = await openExamPage()
    await refresh(reversed)
    expectEmpty()
    expectNotice()
    expectNotRestored()
  })

  it.each([
    ['PR 43 of the repo', 'agent-ops:exam-draft:v1:jesdi/general-skills#43'],
    ['PR 2401 of the repo', `${KEY}1`],
    ['PR 240 of another repo', 'agent-ops:exam-draft:v1:jesdi/billing#240'],
  ])('of %s is neither restored, deleted nor replaced', async (_, key) => {
    store(draftOf({ q1: 1 }), key)
    const { refresh } = await openExamPage()
    expectEmpty()
    expectNotRestored()
    expectNoNotice()
    await answerAll()
    await refresh(reversed)
    expect(stored(key)).toEqual(draftOf({ q1: 1 }))
    expect(localStorage).toHaveLength(1)
  })

  it('that another tab saves for the same exam does not change this page, and stays until an edit here', async () => {
    const { refresh } = await openExamPage()
    await answerAll()
    store(draftOf({ q1: 0 }))
    await refresh(open)
    expectAnswers()
    await refresh({ ...open, detail: 'attempt 1, read again' })
    expectAnswers()
    expectNotRestored()
    expect(stored()).toEqual(draftOf({ q1: 0 }))
    await userEvent.type(answerBox(), '!')
    expect(stored()).toEqual(draftOf({ q1: 2, q2: 'Because main may have moved.!' }))
  })

  it.each([
    ['the same view', open],
    ['a new tip', examView([{ ...q1, tips: 1, tips_left: 2, assisted: true }, q2])],
  ])('that another tab saves for a different exam is replaced with the answers on this page by a refresh with %s', async (_, view) => {
    const { refresh } = await openExamPage()
    await answerAll()
    store(draftOf({ q1: 0 }, { questions: reversedQuestions }))
    await refresh(view)
    expectAnswers()
    expectNoNotice()
    expectNotRestored()
    expect(stored()).toEqual(draftOf(ANSWERS))
  })

  it('that another tab saves for a different exam is deleted, with no notice, when this page has no answers', async () => {
    const { refresh } = await openExamPage()
    store(draftOf(ANSWERS, { head_sha: 'b'.repeat(40) }))
    await refresh(open)
    expectEmpty()
    expectNoNotice()
    expect(localStorage).toHaveLength(0)
  })

  it('that another tab already saved for the new exam stays, and is not restored here', async () => {
    const { refresh } = await openExamPage()
    await answerAll()
    store(draftOf({ q1: 0 }, { questions: reversedQuestions }))
    await refresh(reversed)
    expectEmpty()
    expectNotice()
    expect(stored()).toEqual(draftOf({ q1: 0 }, { questions: reversedQuestions }))
  })

  const closed = (state: string, more: object = {}) => () => HttpResponse.json({ ...open, exam: null, state, ...more })
  const FIRST: [string, () => Response, string | RegExp][] = [
    ['generating', closed('generating', { attempt: 0, head_sha: null }), 'Generating the exam…'],
    ['new', closed('new'), /Exam for/],
    ['skipped', closed('skipped'), /Exam for/],
    ['disabled', closed('disabled'), /Exam for/],
    ['grading, with no attempt', closed('grading'), 'Grading your answers…'],
    ['passed, with no attempt', closed('passed'), /status is posted/],
    ['an error', closed('error', { detail: 'the checkout failed' }), 'the checkout failed'],
    ['a 500', () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 }), /exam unavailable/],
    ['a network error', () => HttpResponse.error(), /exam unavailable/],
    ['a 404', () => HttpResponse.json({ detail: 'no exam' }, { status: 404 }), /There is no exam/],
  ]
  it.each(FIRST)('is unchanged by a first read that gets %s, and restored if the same exam opens later', async (_, first, shown) => {
    store(draftOf(ANSWERS))
    const { refresh } = await openExamPage(first, shown)
    expect(stored()).toEqual(draftOf(ANSWERS))
    expectNotRestored()
    await refresh(open)
    expectAnswers()
    expect(screen.getByText(RESTORED)).toBeInTheDocument()
  })

  it('is deleted, and the page says so, if a different exam opens after a first read in another state', async () => {
    store(draftOf(ANSWERS))
    const { refresh } = await openExamPage(closed('generating'), 'Generating the exam…')
    expectNoNotice()
    await refresh(reversed)
    expectEmpty()
    expectNotice()
    expect(localStorage).toHaveLength(0)
  })

  it('is restored once a visit: one saved by another tab while the exam was closed is not', async () => {
    const { refreshWith, refresh } = await openExamPage()
    await refreshWith(closed('generating'))
    store(draftOf(ANSWERS))
    await refresh(open)
    expectEmpty()
    expectNotRestored()
    expect(stored()).toEqual(draftOf(ANSWERS))
  })

  it.each([
    ['for the new exam', draftOf({ q1: 0 }, { questions: reversedQuestions })],
    ['for the cached exam', draftOf(ANSWERS)],
  ])('%s is unchanged by a view cached by an earlier visit, until this visit has read the exam', async (_, draft) => {
    const { api } = await openExamPage()
    server.use(http.get('/api/exam/jesdi/general-skills/241', () => HttpResponse.json({ ...open, pr: 241 })))
    await userEvent.click(screen.getByRole('link', { name: 'other PR' }))
    await screen.findByText('Exam for jesdi/general-skills #241')
    store(draft)
    let release = () => {}
    const released = new Promise<void>((resolve) => { release = resolve })
    server.use(http.get(URL_PATH, async () => { await released; return HttpResponse.json(reversed) }))
    await userEvent.click(screen.getByRole('link', { name: 'this PR' }))
    await act(() => new Promise((r) => setTimeout(r, 50)))
    expect(screen.getByText('loading exam…')).toBeInTheDocument()
    expect(stored()).toEqual(draft)
    release()
    await screen.findByText('Exam for jesdi/general-skills #240')
    expect(api.reads).toBe(1)
    if (draft.questions === questions) {
      expectEmpty()
      expectNotice()
      expect(localStorage).toHaveLength(0)
    } else {
      expect(screen.getByRole('radio', { name: 'the merge SHA' })).toBeChecked()
      expectNoNotice()
      expect(stored()).toEqual(draft)
    }
  })

  const four = { ...q1, options: [...q1.options, 'the tree SHA'] }
  const fourOpen = () => HttpResponse.json(examView([four, q2]))
  const fourDraft = (answers: object) => draftOf(answers, { questions: [['q1', 'choice', q1.prompt, four.options], questions[1]] })
  const sentAnswers = () => {
    const sent: string[] = []
    server.use(http.post(`${URL_PATH}/answers`, async ({ request }) => {
      sent.push(await request.text())
      return HttpResponse.json(grading, { status: 202 })
    }))
    return sent
  }
  const grading = { ...open, exam: null, state: 'grading', attempts: [keptAttempt(1, [keptQuestion(q1), keptQuestion(q2)], null)] }

  it.each([[4], [-1], [1.5], ['1'], [''], [null], [true], [[1]], [{ 0: 1 }]])('with %j for a question of 4 options restores only its valid answers', async (answer) => {
    store(fourDraft({ q1: answer, q2: 'M' }))
    const sent = sentAnswers()
    await openExamPage(fourOpen)
    screen.getAllByRole('radio').forEach((radio) => expect(radio).not.toBeChecked())
    expect(answerBox()).toHaveValue('M')
    expect(screen.getByText(RESTORED)).toBeInTheDocument()
    expect(submit()).toBeDisabled()
    await userEvent.click(screen.getByRole('radio', { name: 'the head SHA' }))
    await userEvent.click(submit())
    await screen.findByText('Grading your answers…')
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0]!)).toEqual({ attempt: 1, head_sha: 'a'.repeat(40), answers: { q1: 0, q2: 'M' } })
  })

  it.each([[0, 'the head SHA'], [3, 'the tree SHA']])('with option %i of 4 selects it', async (answer, name) => {
    store(fourDraft({ q1: answer }))
    await openExamPage(fourOpen)
    expect(screen.getByRole('radio', { name })).toBeChecked()
  })

  it('never submits answers to unknown questions', async () => {
    store(draftOf({ ...ANSWERS, q9: 0, toString: 'x' }))
    const sent = sentAnswers()
    await openExamPage()
    expectAnswers()
    await userEvent.click(submit())
    await screen.findByText('Grading your answers…')
    expect(JSON.parse(sent[0]!)).toEqual({ attempt: 1, head_sha: 'a'.repeat(40), answers: ANSWERS })
  })

  it.each([
    ['an option that does not exist', { q1: 3 }],
    ['a number as text', { q2: 1 }],
    ['an unknown question', { q9: 0 }],
  ])('whose only answer is %s is not restored, and has no notice', async (_, answers) => {
    store(draftOf(answers))
    await openExamPage()
    expectEmpty()
    expectNotRestored()
    expectNoNotice()
  })

  it('keeps the answer to the bypassed question, but Submit leaves it out', async () => {
    const sent = sentAnswers()
    const bypassed = () => HttpResponse.json({ ...open, bypassed: 'q1' })
    await openExamPage(bypassed)
    await answerAll()
    expect(stored()).toEqual(draftOf(ANSWERS))
    cleanup()
    await openExamPage(bypassed)
    expectAnswers()
    await userEvent.click(submit())
    await screen.findByText('Grading your answers…')
    expect(JSON.parse(sent[0]!)).toEqual({ attempt: 1, head_sha: 'a'.repeat(40), answers: { q2: ANSWERS.q2 } })
  })

  const other = { head_sha: 'b'.repeat(40) }   // with a valid shape, each of these would bring the new-exam notice
  it.each([
    ['not JSON', '{"attempt": 1'],
    ['empty', ''],
    ['null', 'null'],
    ['a number', '1'],
    ['a string', '"draft"'],
    ['a list', '[]'],
    ['an empty object', '{}'],
    ['nested too deep', '['.repeat(200_000)],
    ...Object.entries({
      'without an attempt': draftOf(ANSWERS, { ...other, attempt: undefined }),
      'with text as its attempt': draftOf(ANSWERS, { ...other, attempt: '1' }),
      'with part of an attempt': draftOf(ANSWERS, { ...other, attempt: 1.5 }),
      'with no head SHA': draftOf(ANSWERS, { head_sha: null }),
      'with an empty head SHA': draftOf(ANSWERS, { head_sha: '' }),
      'without questions': draftOf(ANSWERS, { questions: undefined }),
      'with an object as its questions': draftOf(ANSWERS, { questions: {} }),
      'with a question that is null': draftOf(ANSWERS, { questions: [null] }),
      'with a question that is text': draftOf(ANSWERS, { questions: ['q1q1'] }),
      'with a question cut short': draftOf(ANSWERS, { questions: [['q1', 'text', 'Why?']] }),
      'with a question that is too long': draftOf(ANSWERS, { questions: [['q1', 'text', 'Why?', null, 1]] }),
      'with a number as a question id': draftOf(ANSWERS, { questions: [[1, 'text', 'Why?', null]] }),
      'with text as its options': draftOf(ANSWERS, { questions: [['q1', 'choice', 'Which?', 'ab']] }),
      'with a number as an option': draftOf(ANSWERS, { questions: [['q1', 'choice', 'Which?', ['a', 1]]] }),
      'without answers': draftOf(ANSWERS, { ...other, answers: undefined }),
      'with null as its answers': draftOf(ANSWERS, { ...other, answers: null }),
      'with text as its answers': draftOf(ANSWERS, { ...other, answers: 'a' }),
      'with a list of answers': draftOf(ANSWERS, { ...other, answers: ['a'] }),
      'with no answers': draftOf({}, other),
      'with only empty answers': draftOf({ q1: '', q2: null, q3: true, q4: {} }, other),
    }).map(([name, draft]): [string, string] => [name, JSON.stringify(draft)]),
  ])('that is %s counts as no draft, and the next edit replaces it', async (_, text) => {
    localStorage.setItem(KEY, text)
    const { refresh } = await openExamPage()
    expectEmpty()
    expectNotRestored()
    expectNoNotice()
    await refresh(open)
    expectNoNotice()
    await answerAll()
    expect(stored()).toEqual(draftOf(ANSWERS))
  })

  /** Submits every answer; the returned function brings the 202. */
  async function submitting() {
    let release = () => {}
    const released = new Promise<void>((resolve) => { release = resolve })
    server.use(http.post(`${URL_PATH}/answers`, async () => { await released; return HttpResponse.json(grading, { status: 202 }) }))
    await answerAll()
    await userEvent.click(submit())
    return async () => {
      release()
      await act(() => new Promise((r) => setTimeout(r, 50)))
    }
  }

  it('is deleted by a 202, with the edits made while the answers were sent', async () => {
    await openExamPage()
    const accept = await submitting()
    await userEvent.type(answerBox(), ' Or not.')
    expect(stored()).toEqual(draftOf({ q1: 2, q2: 'Because main may have moved. Or not.' }))
    await accept()
    expect(screen.getByText('Grading your answers…')).toBeInTheDocument()
    expect(localStorage).toHaveLength(0)
  })

  it('that another tab saved for a different exam is kept by a 202', async () => {
    await openExamPage()
    const accept = await submitting()
    const draft = draftOf({ q1: 0 }, { questions: reversedQuestions })
    store(draft)
    await accept()
    expect(screen.getByText('Grading your answers…')).toBeInTheDocument()
    expect(stored()).toEqual(draft)
  })

  it('of the exam now on the page is kept by a 202 for the one before it', async () => {
    const { refresh } = await openExamPage()
    const accept = await submitting()
    await refresh(reversed)
    await userEvent.click(screen.getByRole('radio', { name: 'the head SHA' }))
    const draft = draftOf({ q1: 2 }, { questions: reversedQuestions })
    expect(stored()).toEqual(draft)
    await accept()
    expect(stored()).toEqual(draft)
  })

  it('is deleted by a 202 that arrives after leaving the page', async () => {
    await openExamPage()
    const accept = await submitting()
    server.use(http.get('/api/exam/jesdi/general-skills/241', () => HttpResponse.json({ ...open, pr: 241 })))
    await userEvent.click(screen.getByRole('link', { name: 'other PR' }))
    await screen.findByText('Exam for jesdi/general-skills #241')
    expect(stored()).toEqual(draftOf(ANSWERS))
    await accept()
    expect(localStorage).toHaveLength(0)
  })
})

describe('question ids that are names of built-in properties', () => {
  const questions = ['constructor', '__proto__', 'toString'].map((id) => question({ id, type: 'text', prompt: `What is ${id}?` }))
  const TEXTS = '{"constructor":"M","__proto__":"M","toString":"M"}'
  const boxes = () => screen.getAllByRole('textbox')

  it('need an answer, which is submitted and restored like any other', async () => {
    const sent: string[] = []
    server.use(http.post(`${URL_PATH}/answers`, async ({ request }) => {
      sent.push(await request.text())
      return HttpResponse.json({ detail: 'grader unavailable' }, { status: 500 })
    }))
    const view = () => HttpResponse.json(examView(questions))
    await openExamPage(view, 'What is constructor?')
    for (const box of boxes()) {
      expect(submit()).toBeDisabled()
      await userEvent.type(box, 'M')
    }
    await userEvent.click(submit())
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(sent).toEqual([`{"attempt":1,"head_sha":"${'a'.repeat(40)}","answers":${TEXTS}}`])
    cleanup()
    await openExamPage(view, 'What is constructor?')
    boxes().forEach((box) => expect(box).toHaveValue('M'))
    expect(submit()).toBeEnabled()
  })

  it('are not answered by a draft that answers only another question', async () => {
    store({
      ...draftOf({ answer: 'x', constructor: 'M' }),
      questions: questions.map((q) => [q.id, 'text', q.prompt, null]),
    })
    await openExamPage(() => HttpResponse.json(examView(questions)), 'What is constructor?')
    expect(boxes().map((box) => (box as HTMLTextAreaElement).value)).toEqual(['M', '', ''])
    expect(submit()).toBeDisabled()
  })
})

describe('exam page without storage', () => {
  const uncaught = vi.fn()   // an error in an event handler doesn't reach the page, only the window
  beforeEach(() => { window.addEventListener('error', uncaught) })
  afterEach(() => {
    vi.restoreAllMocks()
    window.removeEventListener('error', uncaught)
    expect(uncaught).not.toHaveBeenCalled()
  })

  const denied = () => { throw new DOMException('The operation is insecure.', 'SecurityError') }
  const full = () => { throw new DOMException('The quota has been exceeded.', 'QuotaExceededError') }
  it.each<[string, () => void]>([
    ['reading the localStorage property throws', () => vi.spyOn(window, 'localStorage', 'get').mockImplementation(denied)],
    ['localStorage is null', () => vi.spyOn(window, 'localStorage', 'get').mockReturnValue(null as unknown as Storage)],
    ['every read throws', () => vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denied)],
    ['every write throws', () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denied)],
    ['it is full', () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(full)],
    ['every deletion throws', () => vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(denied)],
  ])('shows no error, keeps the answers over a refresh and sends the same submission when %s', async (_, breakStorage) => {
    const errors = vi.spyOn(console, 'error')
    breakStorage()
    const sent: unknown[] = []
    server.use(http.post(`${URL_PATH}/answers`, async ({ request }) => {
      sent.push(await request.json())
      return HttpResponse.json({ ...open, exam: null, state: 'grading' }, { status: 202 })
    }))
    const { refresh } = await openExamPage()
    expectEmpty()
    await userEvent.type(answerBox(), 'M')
    await userEvent.clear(answerBox())
    await answerAll()
    await refresh({ ...open, detail: 'attempt 1, read again' })
    expectAnswers()
    expectNotRestored()
    expectNoNotice()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await userEvent.click(submit())
    await screen.findByText('Grading your answers…')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(sent).toEqual([{ attempt: 1, head_sha: 'a'.repeat(40), answers: ANSWERS }])
    expect(errors).not.toHaveBeenCalled()
  })

  it("still opens the exam, with the new-exam notice, when deleting another exam's draft throws", async () => {
    store(draftOf(ANSWERS, { head_sha: 'b'.repeat(40) }))
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(denied)
    await openExamPage()
    expectEmpty()
    expectNotice()
  })

  it('keeps Clear working when a deletion throws', async () => {
    store(draftOf(ANSWERS))
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(denied)
    await openExamPage()
    await userEvent.click(clear())
    expectEmpty()
    expectNotRestored()
  })
})
