import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { examView, keptAttempt, keptQuestion, openExam, question } from '../../test/exam'
import { clear, draftOf, NEW_EXAM, open, openExamPage, q1, RESTORED, store, URL_PATH } from '../../test/examDraft'
import { server } from '../../test/msw-server'

// What each state says, and the one status region that says it (exam-page-redesign requirements 10 and 14). Every exam
// here is made up.
const closed = (state: string, more: object = {}) => examView([], { state, exam: null, ...more })
const graded = (attempt: number, passed: boolean) =>
  keptAttempt(attempt, [keptQuestion({ id: 'q1', type: 'text', prompt: `Why ${attempt}?` })], { passed, score: 0, max: 1, questions: [] })
const ungraded = (attempt: number) => ({ ...graded(attempt, false), result: null })
const FOLLOW_UP = 'This will be a follow-up on the concepts you missed.'
const region = () => screen.getByRole('status')
const failing = () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 })
const gone = () => HttpResponse.json({ detail: 'no exam' }, { status: 404 })
const openPage = (view: object) => openExamPage(() => HttpResponse.json(view as Record<string, never>), /^Exam for/)

describe('a state without questions', () => {
  it.each([
    ['new', 'Exam requested', "The server hasn't read the pull request yet."],
    ['skipped', 'Exam skipped', "The owner's skip label is on this pull request."],
    ['disabled', 'Exams are off', "This repository's config turns exams off."],
  ])('%s has its heading and its sentence', async (state, title, sentence) => {
    await openPage(closed(state, { attempt: 0, head_sha: null }))
    expect(screen.getByRole('heading', { level: 2, name: title })).toBeVisible()
    expect(screen.getByText(sentence)).toBeVisible()
    expect(region().textContent).toBe(title + sentence)
  })

  it.each<[string, object[], boolean]>([
    ['with no submitted attempt', [], false],
    ['after a fail', [graded(1, false)], true],
    ['after two fails', [graded(1, false), graded(2, false)], true],
    ['when the latest attempt passed', [graded(1, false), graded(2, true)], false],
    ['when the latest attempt has no result', [graded(1, false), ungraded(2)], false],
    ['when the only attempt has no result', [ungraded(1)], false],
  ])('says whether a follow-up is being generated %s', async (_, attempts, followUp) => {
    await openPage(closed('generating', { attempt: attempts.length, attempts }))
    expect(screen.getByText('Generating the exam…')).toBeVisible()
    expect(screen.queryAllByText(/follow-up/i).map((el) => el.textContent)).toEqual(followUp ? [FOLLOW_UP] : [])
  })

  it.each(['grading', 'open', 'passed', 'error', 'new'])('says nothing about a follow-up after a fail while it is %s', async (state) => {
    await openPage(closed(state, { attempt: 2, attempts: [graded(1, false)] }))
    expect(screen.queryByText(/follow-up/i)).not.toBeInTheDocument()
  })
})

// also one that is the name of a built-in property
it.each(['paused', 'constructor'])('shows the page, and says nothing, in the state %s, which it does not know', async (state) => {
  const { refresh } = await openExamPage(() => HttpResponse.json(open))
  await refresh({ ...open, state, exam: null, attempts: [{ ...graded(1, false), general: [] }] })
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Exam for jesdi/general-skills #240')
  expect(screen.getByRole('button', { name: 'Chat' })).toBeVisible()
  expect(region()).toBeEmptyDOMElement()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
})

describe('the status region', () => {
  it('is the same one through loading, every state and a gone exam, and says each once', async () => {
    const { refresh, refreshWith } = await openExamPage(gone, /There is no exam/)
    const same = region()
    const view = (state: string, more: object = {}) => closed(state, { attempts: [graded(1, false)], ...more })
    const shown: [object, string][] = [
      [closed('new'), "Exam requestedThe server hasn't read the pull request yet."],
      [closed('generating', { attempt: 0 }), 'Generating the exam…'],
      [open, 'The exam is open.'],
      [closed('grading'), 'Grading your answers…'],
      [view('generating'), `Generating the exam…${FOLLOW_UP}`],
      [view('passed'), 'The exam status is posted as success.'],
      [view('passed', { debt: true }), 'The results are ready.'],
      [view('error', { detail: 'the grader failed' }), ''],
    ]
    for (const [next, text] of shown) {
      await refresh(next as Record<string, never>)
      expect(region()).toBe(same)
      expect(same.textContent).toBe(text)
    }
    await refresh(closed('grading', { debt: true }))
    await refreshWith(gone)
    expect(region()).toBe(same)
    expect(same.textContent).toMatch(/^The exam debt for .* is cleared\. Its learning records are kept\.$/)
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('is on the page while the exam loads, and reads only what is added', async () => {
    await openExamPage(() => new Promise(() => {}) as never, 'loading exam…')
    expect(region().textContent).toBe('loading exam…')
    expect(region()).toHaveAttribute('aria-atomic', 'false')   // a status is read whole without this, so each notice would repeat the state
  })

  it.each([
    ['a failed first load', failing, 'exam unavailable: state unreadable'],
    ['no exam', gone, /^There is no exam for/],
    ['a failed exam', () => HttpResponse.json(closed('error', { detail: 'the grader failed' })), 'the grader failed'],
  ])('leaves %s to an alert', async (_, respond, text) => {
    await openExamPage(respond, text)
    expect(screen.getByRole('alert')).toHaveTextContent(text)
    expect(region()).toBeEmptyDOMElement()
  })

  it('has the text of each notice once, and none of their buttons', async () => {
    store(draftOf({ q1: 2 }))
    const { refreshWith, refresh } = await openExamPage()
    await refreshWith(failing)
    for (const text of [RESTORED, "Couldn't refresh. Your answers are still here."]) expect(within(region()).getByText(text)).toBe(screen.getByText(text))
    expect(within(region()).queryByRole('button')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Try again' })).toHaveAccessibleDescription("Couldn't refresh. Your answers are still here.")
    expect(clear()).toHaveAccessibleDescription(RESTORED)
    await refresh({ ...open, head_sha: 'b'.repeat(40) })
    expect(region().textContent).toBe(`The exam is open.${NEW_EXAM}`)
  })

  it('has a new notice when a second exam takes the place of answers', async () => {
    const { refresh } = await openExamPage()
    const notices = []
    for (const sha of ['b', 'c']) {
      await userEvent.click(screen.getByRole('radio', { name: 'the head SHA' }))
      await refresh({ ...open, head_sha: sha.repeat(40) })
      notices.push(screen.getByText(NEW_EXAM))
    }
    expect(notices[1]).not.toBe(notices[0])   // so it is announced again
    await refresh({ ...open, head_sha: 'c'.repeat(40), detail: 'read again' })
    expect(screen.getByText(NEW_EXAM)).toBe(notices[1])
  })

  it('has none of a reply, whose error is an alert without its button', async () => {
    const stored = { id: 't0', kind: 'question', message: 'Why?', text: '', status: 'failed', error: 'the reply stopped' }
    let stream!: ReadableStreamDefaultController
    server.use(
      http.post(`${URL_PATH}/turns`, () => HttpResponse.json({ id: 't1' }, { status: 202 })),
      http.get(`${URL_PATH}/turns/t1/stream`, () =>
        new HttpResponse(new ReadableStream({ start: (c) => { stream = c } }), { headers: { 'Content-Type': 'text/event-stream' } })),
    )
    await openExamPage(() => HttpResponse.json({ ...open, exam: openExam([{ ...q1, thread: [stored] }, question({ id: 'q2', type: 'text', prompt: 'Why?' })]) }))
    expect(screen.getByRole('alert').textContent).toBe('the reply stopped')
    await userEvent.click(screen.getAllByRole('button', { name: /^Tip/ })[1]!)
    for (const delta of ['The second', ' one.']) stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ delta })}\n\n`))
    expect((await screen.findByText('The second one.')).closest('[role], [aria-live]')).toBeNull()
    expect(region().textContent).toBe('The exam is open.')
  })
})
