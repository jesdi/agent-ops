import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Route, Routes } from 'react-router'
import { describe, expect, it } from 'vitest'
import { renderWithProviders } from '../../test/render'
import { server } from '../../test/msw-server'
import { examView, keptAttempt, keptQuestion, openExam, question, SHA } from '../../test/exam'
import { ExamPage } from '../ExamPage'

// The general chat, selection quotes, the threads of submitted attempts, the assisted mark on a result, and a running
// turn found by a reload (pr-exam-host-assist requirements 2, 4, 10, 11 and 12).
const URL_PATH = '/api/exam/jesdi/general-skills/240'

const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: ['the head SHA', 'the base SHA'] })
const q5 = question({ id: 'q5', type: 'text', prompt: 'Why does the token only grow?' })
const open = examView([q1, q5])
const k1 = keptQuestion(q1)
const k5 = keptQuestion(q5)
const general = { id: 'g1', kind: 'general', message: 'what is the riskiest change?', text: 'The lease expiry.', status: 'done', error: null }

function renderExam() {
  return renderWithProviders(<Routes>
    <Route path="/exam/:owner/:name/:pr" element={<ExamPage />} />
  </Routes>, { route: '/exam/jesdi/general-skills/240' })
}
const serve = (body: JsonBodyType) => server.use(http.get(URL_PATH, () => HttpResponse.json(body)))
const questionOf = (prompt: string) => screen.getByText(prompt).closest('li') as HTMLElement
const drawer = () => screen.getByRole('complementary', { name: /general chat/i })

function sse() {
  const enc = new TextEncoder()
  let ctl!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({ start: (c) => { ctl = c } })
  return {
    response: () => new HttpResponse(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
    send: (event: unknown) => ctl.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`)),
    end: () => ctl.close(),
  }
}

function startTurns(bodies: unknown[], id = 'g2') {
  server.use(http.post(`${URL_PATH}/turns`, async ({ request }) => {
    bodies.push(await request.json())
    return HttpResponse.json({ id }, { status: 202 })
  }))
}

function select(node: Node) {
  act(() => {
    const range = document.createRange()
    range.selectNodeContents(node)
    const selection = document.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    document.dispatchEvent(new Event('selectionchange'))
  })
}

describe('exam page general chat', () => {
  it('opens a drawer that shows the stored general chat and sends a general turn', async () => {
    serve({ ...open, exam: openExam([q1, q5], { general: [general] }) })
    const bodies: unknown[] = []
    startTurns(bodies)
    const events = sse()
    server.use(http.get(`${URL_PATH}/turns/g2/stream`, () => events.response()))
    renderExam()
    await screen.findByText(q5.prompt)
    expect(screen.queryByRole('complementary', { name: /general chat/i })).not.toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^chat$/i }))
    expect(within(drawer()).getByText('The lease expiry.')).toBeInTheDocument()
    await userEvent.type(within(drawer()).getByRole('textbox', { name: /message/i }), 'and the second riskiest?')
    await userEvent.click(within(drawer()).getByRole('button', { name: /^send$/i }))
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'general', message: 'and the second riskiest?' }]))
    expect(within(drawer()).getByRole('textbox', { name: /message/i })).toHaveValue('')
    events.send({ delta: 'The retry budget.' })
    expect(await within(drawer()).findByText(/The retry budget\./)).toBeInTheDocument()
    events.end()
  })

  it('is a bottom sheet below md and a drawer on the right from md', async () => {
    serve(open)
    renderExam()
    await screen.findByText(q5.prompt)
    const page = screen.getByRole('main').parentElement!
    expect(page).not.toHaveClass('md:pr-(--exam-drawer)')
    await userEvent.click(screen.getByRole('button', { name: /^chat$/i }))
    expect(drawer()).toHaveClass('fixed', 'inset-x-0', 'bottom-0', 'md:inset-y-0', 'md:left-auto', 'md:w-(--exam-drawer)')
    expect(page).toHaveClass('md:pr-(--exam-drawer)')   // on a wide screen the page gives the open drawer its width
  })

  it('keeps a message that was refused, to send again', async () => {
    serve(open)
    server.use(http.post(`${URL_PATH}/turns`, () => HttpResponse.json({ detail: 'unavailable: usage limit' }, { status: 429 })))
    renderExam()
    await screen.findByText(q5.prompt)
    await userEvent.click(within(questionOf(q5.prompt)).getByRole('button', { name: /^ask$/i }))
    await userEvent.type(within(questionOf(q5.prompt)).getByRole('textbox', { name: /message/i }), 'why?')
    await userEvent.click(within(questionOf(q5.prompt)).getByRole('button', { name: /^send$/i }))
    expect(await within(questionOf(q5.prompt)).findByText('unavailable: usage limit')).toBeInTheDocument()
    expect(within(questionOf(q5.prompt)).getByRole('textbox', { name: /message/i })).toHaveValue('why?')
  })
})

describe('general chat focus', () => {
  const chatButton = () => screen.getByRole('button', { name: 'Chat' })   // fails if there is more than one
  const close = () => within(drawer()).getByRole('button', { name: 'Close' })
  const isOpen = () => screen.queryByRole('complementary', { name: 'General chat' }) !== null
  /** An error page whose only chat takes no more messages. */
  const readOnly = { ...open, state: 'error', detail: 'generation failed', exam: null, attempts: [keptAttempt(1, [k5], null, { chat: false, general: [general] })] }
  const box = () => within(drawer()).getByRole('textbox', { name: 'Message to the general chat' })

  it.each<[string, JsonBodyType, () => HTMLElement]>([
    ['its message box', open, box],
    ['Close when it is read-only, on the error page', readOnly, close],
  ])('moves from its button to %s, and back with Escape or Close', async (_, view, first) => {
    serve(view)
    renderExam()
    const button = await screen.findByRole('button', { name: 'Chat' })
    const leave = [() => userEvent.keyboard('{Escape}'), () => userEvent.click(close())]
    for (const press of leave) {
      await userEvent.click(button)
      expect(first()).toHaveFocus()
      expect(button).toHaveAttribute('aria-expanded', 'true')
      await press()
      expect(isOpen()).toBe(false)
      expect(chatButton()).toBe(button)
      expect(button).toHaveFocus()
    }
    expect(screen.queryByRole('navigation', { name: 'Questions' }) !== null).toBe(view === open)
  })

  it('moves to the first message box when there is more than one', async () => {
    serve({ ...open, attempt: 2, attempts: [keptAttempt(1, [k1], { passed: false, score: 0, max: 1, questions: [] })] })
    renderExam()
    await userEvent.click(await screen.findByRole('button', { name: 'Chat' }))
    expect(within(drawer()).getByRole('textbox', { name: 'Message to the general chat of attempt 1' })).toHaveFocus()
  })

  it('and the selection stay where they are when selected text opens it; Escape in it then goes to its button', async () => {
    serve(open)
    renderExam()
    const answer = await screen.findByRole('textbox', { name: q5.prompt })
    answer.focus()
    select(screen.getByRole('heading', { level: 1 }).firstChild!)
    expect(box()).toHaveValue('> Exam for\n\n')
    expect(answer).toHaveFocus()
    expect(document.getSelection()!.toString()).toBe('Exam for ')
    await userEvent.keyboard('{Escape}')   // not in the chat
    expect(isOpen()).toBe(true)
    expect(answer).toHaveFocus()
    box().focus()
    await userEvent.keyboard('{Escape}')
    expect(isOpen()).toBe(false)
    expect(chatButton()).toHaveFocus()
    await userEvent.click(chatButton())
    expect(box()).toHaveValue('> Exam for\n\n')
  })

  it('stays in it when Escape cancels what an input method is composing', async () => {
    serve(open)
    renderExam()
    await userEvent.click(await screen.findByRole('button', { name: 'Chat' }))
    // Safari ends the composition first, so only the key code says that the key was for the input method
    for (const composing of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(box(), { key: 'Escape', ...composing })
      expect(isOpen()).toBe(true)
      expect(box()).toHaveFocus()
    }
    await userEvent.keyboard('{Escape}')
    expect(isOpen()).toBe(false)
  })

  it('stays on the same button when the exam closes', async () => {
    let current: JsonBodyType = open
    server.use(http.get(URL_PATH, () => HttpResponse.json(current)))
    server.use(http.post(`${URL_PATH}/answers`, () => {
      current = { ...open, state: 'grading', exam: null, attempts: [keptAttempt(1, [k1, k5], null)] }
      return HttpResponse.json(current, { status: 202 })
    }))
    renderExam()
    const button = await screen.findByRole('button', { name: 'Chat' })
    await userEvent.click(screen.getByRole('radio', { name: 'the base SHA' }))
    await userEvent.type(screen.getByRole('textbox', { name: q5.prompt }), 'It only grows.')
    await userEvent.click(screen.getByRole('button', { name: 'Submit answers' }))
    act(() => button.focus())
    await screen.findByText('Grading your answers…')
    expect(chatButton()).toBe(button)
    expect(button).toHaveFocus()
  })
})

describe('exam page selection quotes', () => {
  it('pre-fills the thread of the question a selection is in, and the general chat for one in the header', async () => {
    serve(open)
    renderExam()
    await screen.findByText(q1.prompt)
    select(screen.getByText(q1.prompt).firstChild!)
    expect(within(questionOf(q1.prompt)).getByRole('textbox', { name: /message/i })).toHaveValue(`> ${q1.prompt}\n\n`)
    expect(within(questionOf(q5.prompt)).queryByRole('textbox', { name: /message/i })).not.toBeInTheDocument()
    select(screen.getByRole('heading', { level: 1 }).firstChild!)
    expect(within(drawer()).getByRole('textbox', { name: /message/i })).toHaveValue('> Exam for\n\n')
  })

  it('quotes nothing for a selection inside the general chat, or an empty one', async () => {
    serve({ ...open, exam: openExam([q1, q5], { general: [general] }) })
    renderExam()
    await screen.findByText(q5.prompt)
    await userEvent.click(screen.getByRole('button', { name: /^chat$/i }))
    select(within(drawer()).getByText('The lease expiry.').firstChild!)
    act(() => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')) })
    expect(within(drawer()).getByRole('textbox', { name: /message/i })).toHaveValue('')
  })

  it('pre-fills the thread of a graded question from a selection in its result', async () => {
    const explanation = 'The token only ever grows.'
    serve({
      ...open, state: 'passed', exam: null,
      attempts: [keptAttempt(1, [k1, k5], { passed: true, score: 1.5, max: 2, questions: [
        { id: 'q1', concept: 'lease', points: 1 },
        { id: 'q5', concept: 'token', points: 0.5, explanation, hunk: '@@ -1 +1 @@\n+y', feedback: 'misses that it grows' },
      ] })],
    })
    renderExam()
    select((await screen.findByText(explanation)).firstChild!)
    expect(within(questionOf(q5.prompt)).getByRole('textbox', { name: /message/i })).toHaveValue(`> ${explanation}\n\n`)
  })
})

describe('exam page threads of submitted attempts', () => {
  it('asks why in the failed attempt 1 thread while attempt 2 is open, and sends attempt 1', async () => {
    serve({
      ...open, attempt: 2, exam: openExam([{ ...q5, prompt: 'Who may grow the token?' }]),
      attempts: [keptAttempt(1, [k1, k5], { passed: false, score: 1, max: 2, questions: [
        { id: 'q1', concept: 'lease', points: 1 },
        { id: 'q5', concept: 'token', points: 0, explanation: 'It only grows.', hunk: '@@', feedback: 'misses that the token only grows' },
      ] })],
    })
    const bodies: unknown[] = []
    startTurns(bodies, 't1')
    renderExam()
    await userEvent.click(await screen.findByRole('button', { name: /^Attempt 1 · Failed/ }))
    const failed = questionOf(q5.prompt)
    expect(within(failed).getByText('misses that the token only grows')).toBeInTheDocument()
    expect(within(failed).queryByRole('button', { name: /tip/i })).not.toBeInTheDocument()
    await userEvent.click(within(failed).getByRole('button', { name: /^ask$/i }))
    await userEvent.type(within(failed).getByRole('textbox', { name: /message/i }), 'why was I wrong?')
    await userEvent.click(within(failed).getByRole('button', { name: /^send$/i }))
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'question', question: 'q5', message: 'why was I wrong?' }]))
  })

  it('keeps the question threads of a passed attempt, with Ask', async () => {
    const asked = { ...k5, thread: [{ id: 't1', kind: 'question', message: 'why?', text: 'Because it grows.', status: 'done', error: null }] }
    serve({
      ...open, state: 'passed', exam: null,
      attempts: [keptAttempt(1, [k1, asked], { passed: true, score: 2, max: 2, questions: [
        { id: 'q1', concept: 'lease', points: 1 }, { id: 'q5', concept: 'token', points: 1 }] })],
    })
    renderExam()
    await screen.findByText(q5.prompt)
    expect(within(questionOf(q5.prompt)).getByText('Because it grows.')).toBeInTheDocument()
    expect(within(questionOf(q5.prompt)).getByRole('button', { name: /^ask$/i })).toBeEnabled()
  })

  it.each([true, false])('marks an assisted question on a graded result (passed: %s), full points included', async (passed) => {
    serve({
      ...open, state: passed ? 'passed' : 'generating', exam: null,
      attempts: [keptAttempt(1, [k1, k5], { passed, score: 1, max: 2, questions: [
        { id: 'q1', concept: 'lease', points: 1, help: 'assisted' }, { id: 'q5', concept: 'token', points: 0, explanation: 'x', hunk: '@@' }] })],
    })
    renderExam()
    await screen.findByText(q1.prompt)
    expect(within(questionOf(q1.prompt)).getByText(/assisted/)).toBeInTheDocument()
    expect(within(questionOf(q5.prompt)).queryByText(/assisted/)).not.toBeInTheDocument()
  })

  it('shows an attempt whose questions were not kept by its result, with no chat', async () => {
    const lost = keptQuestion({ id: 'q1', type: 'text', prompt: 'lease-ownership: this question was not kept.' })
    serve({
      ...open, state: 'passed', exam: null,
      attempts: [keptAttempt(1, [lost], { passed: true, score: 1, max: 1, questions: [
        { id: 'q1', concept: 'lease-ownership', points: 1, help: 'assisted' }] }, { chat: false })],
    })
    renderExam()
    await screen.findByText(lost.prompt)
    const q = within(questionOf(lost.prompt))
    expect(q.getByText('assisted')).toBeInTheDocument()
    expect(q.getByText('1 / 1')).toBeInTheDocument()
    expect(q.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /^chat$/i })).not.toBeInTheDocument()
  })

  it('keeps the general chat of a failed attempt open to messages after its follow-up opens', async () => {
    const earlier = { ...general, id: 'g0', text: 'The lease, in attempt 1.' }
    serve({
      ...open, attempt: 2, exam: openExam([{ ...q5, prompt: 'Who may grow the token?' }]),
      attempts: [keptAttempt(1, [k1, k5], { passed: false, score: 1, max: 2, questions: [
        { id: 'q1', concept: 'lease', points: 1 }, { id: 'q5', concept: 'token', points: 0, explanation: 'x', hunk: '@@' }] },
      { general: [earlier] })],
    })
    const bodies: unknown[] = []
    startTurns(bodies, 't1')
    renderExam()
    await screen.findByText('Who may grow the token?')
    await userEvent.click(screen.getByRole('button', { name: /^chat$/i }))
    expect(within(drawer()).getByText('The lease, in attempt 1.')).toBeInTheDocument()
    await userEvent.type(within(drawer()).getByRole('textbox', { name: /attempt 1/i }), 'why did I fail?')
    await userEvent.click(within(drawer()).getAllByRole('button', { name: /^send$/i })[0]!)
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'general', message: 'why did I fail?' }]))
    expect(within(drawer()).getByRole('textbox', { name: /attempt 2/i })).toHaveValue('')
  })
})

describe('exam page running turn found by a reload', () => {
  it('watches the stream of a running turn, then reads the stored reply', async () => {
    const running = { id: 't9', kind: 'tip', message: 'hint', text: '', status: 'running', error: null }
    let current: object = examView([q1, { ...q5, tips: 0, tips_left: 2, thread: [running] }])
    server.use(http.get(URL_PATH, () => HttpResponse.json(current)))
    const events = sse()
    server.use(http.get(`${URL_PATH}/turns/t9/stream`, () => events.response()))
    renderExam()
    await screen.findByText(q5.prompt)
    events.send({ delta: 'Part one. ' })
    expect(await within(questionOf(q5.prompt)).findByText(/Part one\./)).toBeInTheDocument()
    expect(within(questionOf(q5.prompt)).getByRole('button', { name: /^tip 0 \/ 3$/i })).toBeDisabled()   // a running tip is not had yet
    current = examView([q1, { ...q5, tips: 1, tips_left: 2, assisted: true, thread: [{ ...running, status: 'done', text: 'Part one. Part two.' }] }])
    events.send({ status: 'done' })
    events.end()
    expect(await within(questionOf(q5.prompt)).findByText('Part one. Part two.')).toBeInTheDocument()
    expect(within(questionOf(q5.prompt)).getByRole('button', { name: /^tip 1 \/ 3$/i })).toBeEnabled()
  })
})
