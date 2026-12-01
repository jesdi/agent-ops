import { act, cleanup, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { keptAttempt, keptQuestion, openExam } from '../../test/exam'
import {
  URL_PATH, q1, q2, open, openExamPage, submit, answerAll, expectAnswers, expectEmpty,
  expectNotice, expectNoNotice, RESTORED, ANSWERS, draftOf, store, stored, expectNotRestored,
} from '../../test/examDraft'
import { server } from '../../test/msw-server'

// What becomes of a draft once its answers are submitted (exam-page-redesign requirements 12 and 17). Every exam here is
// made up.
const grading = { ...open, exam: null, state: 'grading', attempts: [keptAttempt(1, [keptQuestion(q1), keptQuestion(q2)], null)] }

describe('exam page draft after Submit', () => {
  const kept = [keptQuestion(q1), keptQuestion(q2)]
  const failed = keptAttempt(1, kept, { passed: false, score: 0, max: 2, questions: [] })
  const passed = keptAttempt(1, kept, { passed: true, score: 2, max: 2, questions: [] })
  const newSha = { head_sha: 'b'.repeat(40) }
  const followUp = { ...open, attempt: 2, detail: 'attempt 2', attempts: [failed] }   // the same questions again
  const SUBMITTED: [string, object, string | RegExp][] = [
    ['grading', grading, 'Grading your answers…'],
    ['grading, on another head', { ...grading, ...newSha }, 'Grading your answers…'],
    ['generating the follow-up', { ...grading, state: 'generating', attempts: [failed] }, 'Generating the exam…'],
    ['passed', { ...grading, state: 'passed', attempts: [passed] }, /status is posted/],
    ['passed, on another head', { ...grading, ...newSha, state: 'passed', attempts: [passed] }, /status is posted/],
    ['an error', { ...grading, state: 'error', detail: 'the grader failed' }, 'the grader failed'],
    ['an open follow-up', followUp, 'Submit answers'],
    ['an open follow-up, on another head', { ...followUp, ...newSha }, 'Submit answers'],
    ['an open third attempt', { ...followUp, attempt: 3, attempts: [failed, keptAttempt(2, [keptQuestion(q2)], failed.result)] }, 'Submit answers'],
  ]
  it.each(SUBMITTED)('of a submitted attempt is deleted, with no notice, by a first read that shows it: %s', async (_, view, shown) => {
    store(draftOf(ANSWERS))
    const { refresh } = await openExamPage(() => HttpResponse.json(view as JsonBodyType), shown)
    expect(localStorage).toHaveLength(0)
    expectNoNotice()
    expectNotRestored()
    await refresh({ ...followUp, detail: 'attempt 2, read again' })
    expectEmpty()
    expectNoNotice()
    expectNotRestored()
    expect(localStorage).toHaveLength(0)
  })

  it.each(SUBMITTED)('of a submitted attempt that another tab saves again is deleted, with no notice, by the next read, even of the same view: %s', async (_, view, shown) => {
    const { refresh } = await openExamPage(() => HttpResponse.json(view as JsonBodyType), shown)
    store(draftOf(ANSWERS))
    await refresh(view as JsonBodyType)
    expect(localStorage).toHaveLength(0)
    expectNoNotice()
    expectNotRestored()
  })

  it('of a submitted attempt that another tab saves over this one gives way to the answers to the follow-up', async () => {
    const { refresh } = await openExamPage(() => HttpResponse.json(followUp), 'Submit answers')
    await answerAll()
    store(draftOf({ q1: 0 }))
    await refresh(followUp)
    expectAnswers()
    expectNoNotice()
    expect(stored()).toEqual(draftOf(ANSWERS, { attempt: 2 }))
  })

  it.each([
    ['other questions', [keptQuestion({ ...q1, prompt: 'Who holds the lease?' }), keptQuestion(q2)]],
    ['its options in another order', [keptQuestion({ ...q1, options: [...q1.options].reverse() }), keptQuestion(q2)]],
  ])('is not submitted by an attempt with its number and %s: a closed exam keeps it, and the next one to open says so', async (_, others) => {
    const attempts = [{ ...failed, questions: others }]
    store(draftOf(ANSWERS))
    const { refresh } = await openExamPage(() => HttpResponse.json({ ...grading, state: 'generating', attempts }), 'Generating the exam…')
    await refresh({ ...grading, attempts })
    expect(stored()).toEqual(draftOf(ANSWERS))
    expectNoNotice()
    await refresh({ ...followUp, attempts })
    expectEmpty()
    expectNotice()
    expect(localStorage).toHaveLength(0)
  })

  const REFUSALS: [string, () => Response][] = [
    ['a 422', () => HttpResponse.json({ detail: 'answers rejected' }, { status: 422 })],
    ['a 500', () => HttpResponse.json({ detail: 'grader unavailable' }, { status: 500 })],
    ['a network error', () => HttpResponse.error()],
  ]
  /** Submits every answer, which gets `response`: the page says so, and keeps the answers and the draft. */
  async function refusedWith(response: () => Response) {
    server.use(http.post(`${URL_PATH}/answers`, response))
    await answerAll()
    await userEvent.click(submit())
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expectAnswers()
    expect(stored()).toEqual(draftOf(ANSWERS))
  }

  it.each(REFUSALS)('and the answers are kept after a submit that gets %s, by a refresh of the same exam, and by a reload', async (_, response) => {
    const { refresh } = await openExamPage()
    await refusedWith(response)
    await refresh({ ...open, detail: 'attempt 1, read again' })
    expectAnswers()
    expect(stored()).toEqual(draftOf(ANSWERS))
    cleanup()
    await openExamPage()
    expectAnswers()
    expect(screen.getByText(RESTORED)).toBeInTheDocument()
    expect(stored()).toEqual(draftOf(ANSWERS))
  })

  it('and the answers are kept after a submit that gets a 409, when the exam is still the same', async () => {
    const { api } = await openExamPage()
    await refusedWith(() => HttpResponse.json({ detail: 'exam changed' }, { status: 409 }))
    await waitFor(() => expect(api.reads).toBe(2))
    await act(() => new Promise((r) => setTimeout(r, 50)))
    expect(screen.getByText('The exam has changed; it was reloaded.')).toBeInTheDocument()
    expectAnswers()
    expectNoNotice()
    expect(stored()).toEqual(draftOf(ANSWERS))
  })

  it.each(SUBMITTED)('is deleted, with no notice, after its response was lost, once a read shows the attempt as submitted: %s', async (_, view) => {
    const { refresh } = await openExamPage()
    await refusedWith(() => HttpResponse.error())
    await refresh(view as JsonBodyType)
    expect(localStorage).toHaveLength(0)
    await refresh({ ...followUp, detail: 'attempt 2, read again' })
    expectEmpty()
    expectNoNotice()
    expect(localStorage).toHaveLength(0)
  })

  it('is deleted once its response was lost and the page reloaded, with nothing in the follow-up', async () => {
    await openExamPage()
    await refusedWith(() => HttpResponse.error())
    cleanup()
    const { refresh } = await openExamPage(() => HttpResponse.json(grading), 'Grading your answers…')
    expect(localStorage).toHaveLength(0)
    await refresh(followUp)
    expectEmpty()
    expectNoNotice()
    expectNotRestored()
  })
})

/** A value the test gives when it wants to. */
function later<T>() {
  let give!: (value: T) => void
  const promise = new Promise<T>((resolve) => { give = resolve })
  return { promise, give }
}

describe('a read that started before the 202 and ends after it', () => {
  const pause = (ms = 50) => act(() => new Promise((r) => setTimeout(r, ms)))
  let sent = later<Response>()
  beforeEach(() => {
    sent = later<Response>()
    server.use(http.post(`${URL_PATH}/answers`, () => sent.promise))
    store(draftOf(ANSWERS))
  })
  afterEach(() => { vi.restoreAllMocks() })
  const accept = async () => {
    sent.give(HttpResponse.json(grading, { status: 202 }))
    await pause()
  }
  function expectGrading() {
    expect(screen.getByText('Grading your answers…')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Submit answers' })).not.toBeInTheDocument()
    expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument()
    expectNoNotice()
    expect(localStorage).toHaveLength(0)
  }
  /** Serves each read in turn with a response the test gives. The first one is the open exam. */
  async function openHeld(count: number) {
    const { api, refreshWith } = await openExamPage()
    const reads = Array.from({ length: count }, () => later<Response>())
    server.use(http.get(URL_PATH, () => reads[api.reads++ - 1]!.promise))
    return { api, reads, refresh: () => refreshWith(api.respond) }
  }

  it.each<[string, () => Response]>([
    ['the open exam', () => HttpResponse.json({ ...open, detail: 'attempt 1, read before the 202' })],
    ['a 500', () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 })],
    ['a 404', () => HttpResponse.json({ detail: 'no exam' }, { status: 404 })],
  ])('changes nothing when it brings %s: a new read takes its place, then polling goes on', async (_, older) => {
    const { api, reads, refresh } = await openHeld(3)
    await refresh()
    await userEvent.click(submit())
    await accept()
    expectGrading()
    reads[0]!.give(older())
    await pause()
    expectGrading()
    expect(api.reads).toBe(3)
    reads[1]!.give(HttpResponse.json(grading))
    await pause()
    expectGrading()
    await waitFor(() => expect(api.reads).toBe(4), { timeout: 5000 })
    reads[2]!.give(HttpResponse.json({ ...open, attempt: 2, attempts: grading.attempts }))
    await screen.findByRole('button', { name: 'Submit answers' })
    expectEmpty()
    expectNoNotice()
    expect(localStorage).toHaveLength(0)
  }, 10000)

  it('has nothing to take its place when there is none: polling alone reads the exam', async () => {
    const { api, reads } = await openHeld(1)
    await userEvent.click(submit())
    await accept()
    expectGrading()
    expect(api.reads).toBe(1)
    await waitFor(() => expect(api.reads).toBe(2), { timeout: 5000 })
    reads[0]!.give(HttpResponse.json(grading))
  }, 10000)

  it('changes nothing when it is the refresh after a 409', async () => {
    const { api, reads } = await openHeld(2)
    sent.give(HttpResponse.json({ detail: 'exam changed' }, { status: 409 }))
    await userEvent.click(submit())
    await waitFor(() => expect(api.reads).toBe(2))
    sent = later<Response>()
    await userEvent.click(submit())
    await accept()
    reads[0]!.give(HttpResponse.json({ ...open, detail: 'attempt 1, read before the 202' }))
    await pause()
    expectGrading()
    expect(api.reads).toBe(3)
    reads[1]!.give(HttpResponse.json(grading))
    await pause()
  })

  it('changes nothing when it is the refresh after a chat reply, which stays, once, and leaves the chat free', async () => {
    const reply = { id: 't1', kind: 'general', message: 'Is it the head?', text: 'Look at what the lease stores.', status: 'done', error: null }
    const expectReply = () => {
      expect(screen.getAllByText(reply.message, { selector: 'p' })).toHaveLength(1)
      expect(screen.getAllByText(reply.text)).toHaveLength(1)
    }
    const { api, reads } = await openHeld(2)
    server.use(
      http.post(`${URL_PATH}/turns`, () => HttpResponse.json({ id: 't1' }, { status: 202 })),
      http.get(`${URL_PATH}/turns/t1/stream`, () => new HttpResponse(`data: {"delta":"${reply.text}"}\n\ndata: {"status":"done"}\n\n`)),
    )
    await userEvent.click(screen.getByRole('button', { name: 'Chat' }))
    const box = () => screen.getByRole('textbox', { name: 'Message to the general chat' })
    await userEvent.type(box(), reply.message)
    await userEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(api.reads).toBe(2))

    await userEvent.click(submit())
    await accept()   // its view was made before the reply was saved
    reads[0]!.give(HttpResponse.json({ ...open, exam: openExam([q1, q2], { general: [reply] }) }))
    await pause()
    expectGrading()
    expectReply()
    await userEvent.type(box(), 'And after that?')
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(api.reads).toBe(3)
    reads[1]!.give(HttpResponse.json({ ...grading, attempts: [{ ...grading.attempts[0]!, general: [reply] }] }))
    await pause()
    expectGrading()
    expectReply()
    expect(box()).toHaveValue('And after that?')
  })

  it.each<[string, () => Response, () => void]>([
    ['the exam', () => HttpResponse.json(grading), expectGrading],
    ['a 500', () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 }), () => {
      expect(screen.getByText('exam unavailable: state unreadable')).toBeInTheDocument()
      expect(screen.queryByText('Grading your answers…')).not.toBeInTheDocument()
    }],
  ])("is not shown when it is a new visit's first one: the visit waits for the read that takes its place, which brings %s", async (_, replaced, expectShown) => {
    const { api, reads } = await openHeld(2)
    server.use(http.get('/api/exam/jesdi/general-skills/241', () => HttpResponse.json({ ...open, pr: 241 })))
    await userEvent.click(submit())
    await userEvent.click(screen.getByRole('link', { name: 'other PR' }))
    await screen.findByText('Exam for jesdi/general-skills #241')
    await userEvent.click(screen.getByRole('link', { name: 'this PR' }))
    await waitFor(() => expect(api.reads).toBe(2))
    await accept()
    const otherTabs = draftOf({ q1: 0 })
    store(otherTabs)   // the 202 shows its attempt as submitted, but this visit hasn't read that
    reads[0]!.give(HttpResponse.json({ ...open, detail: 'attempt 1, read before the 202' }))
    await pause()
    expect(screen.getByText('loading exam…')).toBeInTheDocument()
    expect(stored()).toEqual(otherTabs)
    expect(api.reads).toBe(3)
    reads[1]!.give(replaced())
    await pause()
    expectShown()
  })

  // Both responses can be here already, and a read can ignore its abort signal. Each order of the two, at each step in between:
  it.each(Array.from({ length: 31 }, (_, i) => i - 15))('changes nothing when its response comes %i steps after the 202, and it cannot be aborted', async (steps) => {
    await openExamPage()
    const [older, accepted] = [later<unknown>(), later<unknown>()]
    const bodies = [older.promise]
    const fetched = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      const json = () => (init?.method === 'POST' ? accepted.promise : bodies.shift() ?? new Promise(() => {}))
      return { ok: true, json } as Response
    })
    act(() => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
    await waitFor(() => expect(fetched).toHaveBeenCalledTimes(1))
    await userEvent.click(submit())
    expect(fetched).toHaveBeenCalledTimes(2)
    const give = [() => older.give({ ...open, detail: 'attempt 1, read before the 202' }), () => accepted.give(grading)]
    if (steps > 0) give.reverse()
    await act(async () => {
      give[0]!()
      for (let i = 0; i < Math.abs(steps); i += 1) await Promise.resolve()
      give[1]!()
      await new Promise((r) => setTimeout(r, 20))
    })
    expectGrading()
  })
})
