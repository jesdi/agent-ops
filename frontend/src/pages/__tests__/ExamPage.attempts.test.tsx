import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { examView, keptAttempt, keptQuestion, openExam, question, SHA } from '../../test/exam'
import { openExamPage, URL_PATH } from '../../test/examDraft'
import { server } from '../../test/msw-server'

// Earlier attempts as rows that start closed (exam-page-redesign requirements 3 and 8), and their threads, which stay
// mounted (11). Every exam here is made up.
const turn = (more: object = {}) => ({ id: 't1', kind: 'question', message: 'Which scan?', text: 'The second one.', status: 'done', error: null, ...more })
/** Attempt `n`'s questions: 1 was missed, 2 has full marks and 3 was bypassed. `of` tells a restarted exam's apart. */
const questionsOf = (n: number, of = '', threads: object[][] = []) =>
  [1, 2, 3].map((i) => keptQuestion({ id: `q${i}`, type: 'text', prompt: `Why ${n}.${i}${of}?`, thread: threads[i - 1] ?? [] }))
const resultOf = (n: number, of: string, passed: boolean) => ({ passed, score: n === 1 ? 3 : 4, max: 5, questions: [
  { id: 'q1', concept: `retry-backoff-${n}${of}`, points: 0, explanation: `Explanation ${n}${of}`, feedback: `Feedback ${n}${of}`, hunk: `@@ -1 +1 @@\n+hunk ${n}${of}` },
  { id: 'q2', concept: `full-${n}${of}`, points: 1 },
  { id: 'q3', concept: `bypassed-${n}${of}`, help: 'bypassed' },
] })
type Options = { of?: string; passed?: boolean; threads?: object[][] }
const graded = (n: number, { of = '', passed = false, threads }: Options = {}) => keptAttempt(n, questionsOf(n, of, threads), resultOf(n, of, passed))
const ungraded = (n: number) => keptAttempt(n, questionsOf(n), null)

const view = (state: string, attempt: number, attempts: object[], more: object = {}) => examView([], { state, attempt, exam: null, attempts, ...more })
const generating = (...attempts: object[]) => view('generating', attempts.length, attempts)
const followUp = (...attempts: object[]) =>
  view('open', attempts.length + 1, attempts, { exam: openExam([question({ id: 'q1', type: 'choice', prompt: 'Why again?', options: ['one', 'two'] })]) })
/** Each stage after attempt 1 failed and its follow-up opened. */
const stages = (first: object = graded(1)): [string, ReturnType<typeof view>][] => [
  ['open', followUp(first)],
  ['graded', view('grading', 2, [first, ungraded(2)])],
  ['passed', view('passed', 2, [first, graded(2, { passed: true })])],
]
const openPage = (shown: object) => openExamPage(() => HttpResponse.json(shown as Record<string, never>), /^Exam for/)

const row = (n = 1) => screen.getByRole('button', { name: new RegExp(`^Attempt ${n} · `) })
const rows = () => screen.queryAllByRole('button', { name: /^Attempt \d/ })
const isOpen = (n = 1) => row(n).getAttribute('aria-expanded') === 'true'
const heading = (n: number, of = 1) => screen.getByRole('heading', { name: `Question ${n} of attempt ${of}` })
const cardOf = (prompt: string) => within(screen.getByText(prompt).closest('li') as HTMLElement)
/** What attempt `n` holds: shown, or still on the page but hidden from everyone. */
function expectShown(n: number, shown: boolean) {
  for (const text of [`Explanation ${n}`, `Feedback ${n}`, `Why ${n}.1?`, `+hunk ${n}`]) {
    for (const el of screen.getAllByText(text)) expect(el.matches('[hidden] *')).toBe(!shown)
  }
  for (const concept of ['retry-backoff', 'full', 'bypassed']) {
    for (const el of screen.getAllByText(new RegExp(`${concept}-${n}`))) expect(el.matches('[hidden] *')).toBe(!shown)
  }
  expect(screen.queryAllByRole('heading', { name: new RegExp(`of attempt ${n}$`) }).length > 0).toBe(shown)
  expect(screen.queryAllByRole('link', { name: new RegExp(`of attempt ${n}$`) }).length > 0).toBe(shown)
  expect(screen.queryAllByRole('button', { description: new RegExp(`of attempt ${n}$`) }).length > 0).toBe(shown)
}
const precedes = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
function expectUniqueIds() {
  const ids = [...document.querySelectorAll('[id]')].map((el) => el.id)
  expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([])
}

/** The streams of the turns the page follows, each until `send`s end it. */
function serveStreams() {
  const streams: ReadableStreamDefaultController[] = []
  const bodies: unknown[] = []
  server.use(
    http.post(`${URL_PATH}/turns`, async ({ request }) => {
      bodies.push(await request.json())
      return HttpResponse.json({ id: 't1' }, { status: 202 })
    }),
    http.get(`${URL_PATH}/turns/t1/stream`, () =>
      new HttpResponse(new ReadableStream({ start: (c) => { streams.push(c) } }), { headers: { 'Content-Type': 'text/event-stream' } })),
  )
  const send = (event: object) => act(() => streams[0]!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)))
  return { streams, bodies, send }
}
const failing = () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 })

describe('earlier attempts', () => {
  it('expands a failed attempt while its follow-up is generated, then starts each stage as a closed row', async () => {
    const { refresh } = await openPage(generating(graded(1)))
    expect(rows()).toEqual([])
    expectShown(1, true)
    for (const [stage, shown] of stages()) {
      await refresh(shown)
      expect(row()).toHaveAccessibleName('Attempt 1 · Failed · Score 3 / 5 Review')
      expect(row()).not.toHaveAccessibleDescription()
      expect([stage, isOpen()]).toEqual([stage, false])
      expectShown(1, false)
      expectUniqueIds()

      await userEvent.click(row())
      expect(isOpen()).toBe(true)
      expect(row()).toHaveFocus()
      expectShown(1, true)
      expect(screen.getByText('Attempt 1 · Score 3 / 5 · bypassed: bypassed-1')).toBeVisible()
      expect(cardOf('Why 1.1?').getByRole('button', { name: 'Ask' })).toBeVisible()
      expect(document.getElementById(screen.getByRole('link', { name: 'Question 1 of attempt 1' }).getAttribute('href')!.slice(1))).toBe(heading(1))
      await refresh({ ...shown, detail: 'read again' })   // in the same stage
      expect(isOpen()).toBe(true)
      expect(row()).toHaveFocus()
    }
  })

  it.each([
    ["the question's row while the attempt stays open", view('passed', 1, [graded(1, { passed: true })]), () => heading(2).closest('summary')],
    ["the attempt's row when it closes too", followUp(graded(1)), () => row()],
  ])('takes focus from a question that gets full marks to %s', async (_, shown, target) => {
    const { refresh } = await openPage(view('grading', 1, [ungraded(1)]))
    act(() => cardOf('Why 1.2?').getByRole('button', { name: 'Ask' }).focus())
    await refresh(shown)
    expect(target()).toHaveFocus()
  })

  it.each(stages())('starts closed on a first read while its follow-up is %s', async (_, shown) => {
    await openPage(shown)
    expect(isOpen()).toBe(false)
    expectShown(1, false)
  })

  it('come before the questions of the follow-up, all closed, oldest first, whose options look the same', async () => {
    await openPage(followUp(graded(1), graded(2)))
    const form = screen.getByText('Why again?')
    expect(rows()).toEqual([row(1), row(2)])
    expect([precedes(row(2), form), isOpen(1), isOpen(2)]).toEqual([true, false, false])
    expectShown(1, false)
    expectShown(2, false)
    const options = screen.getAllByRole('radio').map((radio) => radio.closest('label')!.className)
    expect(new Set(options).size).toBe(1)
    await userEvent.click(row(2))
    expect([isOpen(1), isOpen(2)]).toEqual([false, true])
    expectShown(1, false)
    expectShown(2, true)
    expectUniqueIds()
  })

  it('are closed but for the latest graded one while a third attempt is generated, and with it later too', async () => {
    const { refresh } = await openPage(generating(graded(1), graded(2)))
    expect(rows()).toEqual([row(1)])
    expect(precedes(row(1), heading(1, 2))).toBe(true)
    expectShown(1, false)
    expectShown(2, true)
    await refresh(view('grading', 3, [graded(1), graded(2), ungraded(3)]))
    expect(rows()).toEqual([row(1), row(2)])
    expect(heading(1, 3)).toBeVisible()
    for (const n of [1, 2]) expectShown(n, false)
    await refresh(view('passed', 3, [graded(1), graded(2), graded(3, { passed: true })]))
    expect(rows()).toEqual([row(1), row(2)])
    for (const n of [1, 2]) expectShown(n, false)
    expectShown(3, true)
  })

  it('start closed again after a stage came in between, also an error, which shows none', async () => {
    const [, open] = stages()[0]!
    const [, grading] = stages()[1]!
    const { refresh } = await openPage(open)
    for (const between of [grading, view('error', 2, [graded(1)], { detail: 'the grader failed' })]) {
      await userEvent.click(row())
      await refresh(between)
      if (between !== grading) {
        expect(screen.getByText('the grader failed')).toBeInTheDocument()
        expect(rows()).toEqual([])
        expect(screen.queryByText('Explanation 1')).not.toBeInTheDocument()
      }
      await refresh(open)
      expect(isOpen()).toBe(false)
      expectShown(1, false)
    }
    // a later follow-up is another stage, although both are open and nothing was read in between
    await userEvent.click(row())
    await refresh(followUp(graded(1), graded(2)))
    expect([isOpen(1), isOpen(2)]).toEqual([false, false])
  })

  it('that are opened stay open through a failed refresh, and Try again', async () => {
    const { refreshWith, api } = await openPage(followUp(graded(1)))
    await userEvent.click(row())
    await refreshWith(failing)
    expect(screen.getByText(/Couldn't refresh/)).toBeInTheDocument()
    expectShown(1, true)
    api.respond = () => HttpResponse.json(followUp(graded(1)))
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText(/Couldn't refresh/)).not.toBeInTheDocument())
    expectShown(1, true)
  })

  it('say "Passed" as served, whatever the score, and only their number when no result is served', async () => {
    const { refresh } = await openPage(followUp(graded(1, { passed: true }), ungraded(2)))
    expect(row(1)).toHaveAccessibleName('Attempt 1 · Passed · Score 3 / 5 Review')
    expect(screen.getByRole('button', { name: 'Attempt 2 Review' })).toHaveAttribute('aria-expanded', 'false')
    expect(document.body.textContent).not.toMatch(/undefined|null|NaN/)
    await refresh(followUp(graded(1)))
    expect(row(1)).toHaveAccessibleName('Attempt 1 · Failed · Score 3 / 5 Review')
  })
})

describe('an earlier attempt after a restart', () => {
  it('starts closed when the old one with its number was open, with no state in between', async () => {
    const { refresh } = await openPage(followUp(graded(1)))
    await userEvent.click(row())
    expectShown(1, true)
    await refresh(followUp(graded(1, { of: '-new' })))
    expect(isOpen()).toBe(false)
    for (const text of ['Explanation 1-new', /retry-backoff-1-new/]) {
      for (const el of screen.getAllByText(text)) expect(el.matches('[hidden] *')).toBe(true)
    }
    expect(screen.queryByText('Explanation 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('heading', { name: /of attempt 1/ })).not.toBeInTheDocument()
  })

  it.each([
    ['in a closed row', () => followUp(graded(1)), () => followUp(graded(1, { of: '-new' }))],
    ['in an expanded attempt', () => generating(graded(1)), () => generating(graded(1, { of: '-new' }))],
  ])('has no reply or unsent message of the old one %s, on the same head', async (_, old, restarted) => {
    const { streams, send } = serveStreams()
    const { api, refresh } = await openPage(old())
    if (rows().length) await userEvent.click(row())
    const card = cardOf('Why 1.1?')
    await userEvent.click(card.getByRole('button', { name: 'Ask' }))
    await userEvent.type(card.getByRole('textbox'), 'Which scan?')
    await userEvent.click(card.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    await userEvent.type(card.getByRole('textbox'), 'And the first?')
    api.respond = failing
    send({ delta: 'The second one.' })
    send({ status: 'done' })
    act(() => streams[0]!.close())
    await screen.findByText(/Couldn't refresh/)
    expect(screen.getByText('The second one.')).toBeVisible()   // kept, as it isn't saved yet

    await refresh(restarted())
    for (const text of ['The second one.', 'Which scan?', 'And the first?']) expect(screen.queryByText(text)).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  })
})

describe('the threads of an earlier attempt', () => {
  it('keep following a reply through each stage, with the row closed, and show it there once', async () => {
    const { streams, bodies, send } = serveStreams()
    const { refresh } = await openPage(generating(graded(1)))
    const card = cardOf('Why 1.1?')
    await userEvent.click(card.getByRole('button', { name: 'Ask' }))
    const box = card.getByRole('textbox')
    await userEvent.type(box, 'Which scan?')
    await userEvent.click(card.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'question', question: 'q1', message: 'Which scan?' }])
    await userEvent.type(box, 'And the first?')

    const running = graded(1, { threads: [[turn({ text: '', status: 'running' })]] })
    for (const [i, [, shown]] of stages(running).entries()) {
      await refresh(shown)
      expect(isOpen()).toBe(false)
      send({ delta: `part ${i}. ` })
      await waitFor(() => expect(screen.getByText(new RegExp(`part ${i}\\.$`)).matches('[hidden] *')).toBe(true))
    }
    const done = stages(graded(1, { threads: [[turn({ text: 'part 0. part 1. part 2.' })]] }))[2]![1]
    server.use(http.get(URL_PATH, () => HttpResponse.json(done)))
    send({ status: 'done' })
    act(() => streams[0]!.close())
    await userEvent.click(row())
    await waitFor(() => expect(card.getByRole('button', { name: 'Send' })).toBeEnabled())
    expect(screen.getAllByText('part 0. part 1. part 2.')).toHaveLength(1)
    expect(screen.getByText('part 0. part 1. part 2.')).toBeVisible()
    expect(card.getByRole('textbox')).toBe(box)
    expect(box).toHaveValue('And the first?')
    expect(streams).toHaveLength(1)   // it was never followed a second time
  })

  it('keep a reply when the follow-up opened with a view from before its message, and the refresh after it fails', async () => {
    const { streams, send } = serveStreams()
    const { api, refresh } = await openPage(generating(graded(1)))
    const card = cardOf('Why 1.1?')
    await userEvent.click(card.getByRole('button', { name: 'Ask' }))
    await userEvent.type(card.getByRole('textbox'), 'Which scan?')
    await userEvent.click(card.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    await refresh(followUp(graded(1)))   // read before the console had the message
    api.respond = failing
    send({ delta: 'The second one.' })
    send({ status: 'done' })
    act(() => streams[0]!.close())
    await screen.findByText(/Couldn't refresh/)
    expect(isOpen()).toBe(false)
    await userEvent.click(row())
    expect(screen.getAllByText('Which scan?')).toHaveLength(1)
    expect(screen.getByText('The second one.')).toBeVisible()
    await refresh(followUp(graded(1, { threads: [[turn()]] })))
    expect(isOpen()).toBe(true)
    expect(screen.getAllByText('Which scan?')).toHaveLength(1)
    expect(screen.getByText('The second one.')).toBeVisible()
  })

  it('follow a reply in a row that was never opened, in the row of a full-mark question too', async () => {
    const { streams, send } = serveStreams()
    await openPage(followUp(graded(1, { threads: [[], [turn({ text: '', status: 'running' })]] })))
    await waitFor(() => expect(streams).toHaveLength(1))
    send({ delta: 'The second' })
    expect((await screen.findByText('The second')).matches('[hidden] *')).toBe(true)
    await userEvent.click(row())
    const inner = heading(2).closest('details')!
    expect(inner.open).toBe(false)
    await userEvent.click(inner.querySelector('summary')!)
    expect([isOpen(), inner.open]).toEqual([true, true])
    expect(screen.getByText('The second')).toBeVisible()
    await userEvent.click(row())
    expect([isOpen(), inner.open]).toEqual([false, true])
    await userEvent.click(row())
    await userEvent.click(inner.querySelector('summary')!)
    expect([isOpen(), inner.open]).toEqual([true, false])
    expect(streams).toHaveLength(1)
  })
})
