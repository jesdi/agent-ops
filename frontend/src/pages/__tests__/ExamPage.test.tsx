import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Link, Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../../test/render'
import { server } from '../../test/msw-server'
import { onPhone } from '../../test/viewport'
import { examView, keptAttempt, keptQuestion, openExam, question, SHA } from '../../test/exam'
import { ExamPage } from '../ExamPage'

const URL_PATH = '/api/exam/jesdi/general-skills/240'

const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: ['the head SHA', 'the base SHA', 'the merge SHA'] })
const q2 = question({ id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?' })
const open = examView([q1, q2])
/** A kept question for each question of a result, its prompt named after its concept. */
const keptFor = (result: { questions: { id: string; concept: string }[] }) =>
  result.questions.map((r) => keptQuestion({ id: r.id, type: 'text', prompt: `About ${r.concept}?` }))

function renderExam() {
  return renderWithProviders(<Routes>
    <Route path="/exam/:owner/:name/:pr" element={<ExamPage />} />
  </Routes>, { route: '/exam/jesdi/general-skills/240' })
}
const serve = (body: JsonBodyType, status = 200) => server.use(http.get(URL_PATH, () => HttpResponse.json(body, { status })))
const submit = () => screen.getByRole('button', { name: /submit/i })

async function answerAll() {
  await userEvent.click(await screen.findByRole('radio', { name: 'the base SHA' }))
  await userEvent.type(screen.getByRole('textbox', { name: q2.prompt }), 'Because main may have moved.')
}

describe('exam page', () => {
  it('shows every prompt, radios for choice and a text area for free text, none preselected', async () => {
    serve(open)
    renderExam()
    expect(await screen.findByText(q1.prompt)).toBeInTheDocument()
    expect(screen.getByText(q2.prompt)).toBeInTheDocument()
    const radios = screen.getAllByRole('radio')
    expect(radios.map((r) => (r as HTMLInputElement).labels?.[0]?.textContent)).toEqual(q1.options)
    radios.forEach((r) => expect(r).not.toBeChecked())
    expect(screen.getAllByRole('textbox')).toHaveLength(1)
  })

  it('keeps submit disabled until every question is answered, then sends the attempt, head SHA and answers once', async () => {
    serve(open)
    const bodies: unknown[] = []
    server.use(http.post(`${URL_PATH}/answers`, async ({ request }) => {
      bodies.push(await request.json())
      return HttpResponse.json({ ...open, state: 'grading', exam: null }, { status: 202 })
    }))
    renderExam()
    await screen.findByText(q1.prompt)
    expect(submit()).toBeDisabled()
    await userEvent.click(screen.getByRole('radio', { name: 'the base SHA' }))
    expect(submit()).toBeDisabled()
    await userEvent.type(screen.getByRole('textbox'), 'Because main may have moved.')
    expect(submit()).toBeEnabled()
    await userEvent.dblClick(submit())
    await waitFor(() => expect(bodies).toHaveLength(1))
    expect(bodies[0]).toEqual({ attempt: 1, head_sha: SHA, answers: { q1: 1, q2: 'Because main may have moved.' } })
  })

  it('says it is generating or grading and refreshes by itself until the state changes', async () => {
    let calls = 0
    server.use(http.get(URL_PATH, () => {
      calls += 1
      return HttpResponse.json(calls < 2 ? { ...open, state: 'generating', exam: null } : open)
    }))
    renderExam()
    expect(await screen.findByText(/generating/i)).toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(await screen.findByText(q1.prompt, {}, { timeout: 9000 })).toBeInTheDocument()
    expect(calls).toBeGreaterThan(1)
  }, 12000)

  it('says grading is under way while the state is grading', async () => {
    serve({ ...open, state: 'grading', exam: null, attempts: [keptAttempt(1, [keptQuestion(q1), keptQuestion(q2)], null)] })
    renderExam()
    expect(await screen.findByText(/grading/i)).toBeInTheDocument()
    expect(screen.getByText(q1.prompt)).toBeInTheDocument()
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /submit/i })).not.toBeInTheDocument()
  })

  it('after a pass shows the score and that exam is posted', async () => {
    serve({
      ...open, state: 'passed', exam: null,
      attempts: [keptAttempt(1, [], { passed: true, score: 9, max: 10, questions: [] })],
    })
    renderExam()
    expect(await screen.findByText(/\b9\b.*\b10\b/)).toBeInTheDocument()
    expect(screen.getByText(/passed/i)).toBeInTheDocument()
    expect(screen.getByText(/exam.*(posted|success)/i)).toBeInTheDocument()
  })

  it('after a pass of a debt exam does not say a status is posted', async () => {
    serve({
      ...open, debt: true, state: 'passed', exam: null,
      attempts: [keptAttempt(1, [], { passed: true, score: 9, max: 10, questions: [] })],
    })
    renderExam()
    expect(await screen.findByText(/\b9\b.*\b10\b/)).toBeInTheDocument()
    expect(screen.getByText(/passed/i)).toBeInTheDocument()
    expect(screen.queryByText(/posted|success/i)).not.toBeInTheDocument()
  })

  it('says the debt is cleared, not that there is no exam, once a graded debt exam is gone', async () => {
    let calls = 0
    server.use(http.get(URL_PATH, () => {
      calls += 1
      return calls < 2
        ? HttpResponse.json({ ...open, debt: true, state: 'grading', exam: null })
        : HttpResponse.json({ detail: 'exam not found' }, { status: 404 })
    }))
    renderExam()
    expect(await screen.findByText(/grading/i)).toBeInTheDocument()
    expect(await screen.findByText(/debt.*cleared/i, {}, { timeout: 9000 })).toBeInTheDocument()
    expect(screen.queryByText(/no exam for/i)).not.toBeInTheDocument()
    expect(screen.queryByText(/posted|success/i)).not.toBeInTheDocument()
    const seen = calls
    await new Promise((r) => setTimeout(r, 3500))
    expect(calls).toBe(seen)   // a gone exam is not polled again
  }, 16000)

  it('after a fail shows each miss with its explanation and hunk, then the follow-up questions', async () => {
    const hunk1 = '@@ -10,3 +10,4 @@ lease\n+assert owner == me'
    const hunk2 = '@@ -40,2 +40,3 @@ base\n+recheck_base(sha)'
    const followUp = question({ id: 'q3', type: 'choice', prompt: 'Who owns the lease after a restart?', options: ['the old runner', 'the new runner'] })
    const result = {
      passed: false, score: 7, max: 10,
      questions: [
        { id: 'q0', concept: 'lease-expiry', points: 1 },
        { id: 'q1', concept: 'lease-ownership', points: 0, explanation: 'The lease belongs to the runner that took it.', hunk: hunk1 },
        { id: 'q2', concept: 'base-sha-recheck', points: 0.5, explanation: 'Main can move between grading and merge.', hunk: hunk2 },
      ],
    }
    serve({ ...open, attempt: 2, detail: 'attempt 2, 1 question', exam: openExam([followUp]), attempts: [keptAttempt(1, keptFor(result), result)] })
    renderExam()
    await userEvent.click(await screen.findByRole('button', { name: /^Attempt 1 · Failed/ }))
    expect(screen.getByText('The lease belongs to the runner that took it.')).toBeVisible()
    expect(screen.getByText('Main can move between grading and merge.')).toBeVisible()
    expect(screen.getByText(/assert owner == me/)).toBeVisible()
    expect(screen.getByText(/recheck_base\(sha\)/)).toBeVisible()
    expect(screen.getByText(followUp.prompt)).toBeInTheDocument()
    expect(screen.getAllByRole('radio')).toHaveLength(2)
    const miss = screen.getByText('The lease belongs to the runner that took it.')
    const followUpNode = screen.getByText(followUp.prompt)
    expect(miss.compareDocumentPosition(followUpNode) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('shows the grader feedback under a partial free-text question explanation, and none on a choice or passed one', async () => {
    const result = {
      passed: false, score: 2.5, max: 4,
      questions: [
        { id: 'q1', concept: 'lease-ownership', points: 0, explanation: 'The lease belongs to the runner that took it.', hunk: '@@ -1 +1 @@\n+x' },
        { id: 'q5', concept: 'token-growth', points: 0.5, explanation: 'The token only ever grows.', hunk: '@@ -2 +2 @@\n+y', feedback: 'misses that the token only grows' },
        { id: 'q6', concept: 'base-sha-recheck', points: 1 },
      ],
    }
    serve({ ...open, state: 'open', exam: null, attempts: [keptAttempt(1, keptFor(result), result)] })
    renderExam()
    const feedback = await screen.findByText(/misses that the token only grows/)
    const explanation = screen.getByText('The token only ever grows.')
    expect(explanation.compareDocumentPosition(feedback) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.getAllByText(/misses that/)).toHaveLength(1)
    expect(screen.getByText('The lease belongs to the runner that took it.')).toBeInTheDocument()
  })

  it('shows the grader feedback of a partial question on a passed attempt', async () => {
    const result = {
      passed: true, score: 4.5, max: 5,
      questions: [
        { id: 't1', concept: 'token-growth', points: 0.5, explanation: 'The token only ever grows.', hunk: '@@ -2 +2 @@\n+y', feedback: 'misses that the token only grows' },
        { id: 'c1', concept: 'lease-ownership', points: 1 },
      ],
    }
    serve({ ...open, state: 'passed', exam: null, attempts: [keptAttempt(1, keptFor(result), result)] })
    renderExam()
    expect(await screen.findByText(/misses that the token only grows/)).toBeInTheDocument()
    expect(screen.getByText('The token only ever grows.')).toBeInTheDocument()
  })

  it('on a 409 says the exam changed and reloads it', async () => {
    const reloaded = { ...open, head_sha: 'b'.repeat(40), attempt: 1, exam: openExam([{ ...q2, id: 'q9', prompt: 'A brand new question?' }]) }
    let gets = 0
    server.use(
      http.get(URL_PATH, () => HttpResponse.json(gets++ === 0 ? open : reloaded)),
      http.post(`${URL_PATH}/answers`, () => HttpResponse.json({ detail: 'exam changed' }, { status: 409 })),
    )
    renderExam()
    await answerAll()
    await userEvent.click(submit())
    expect(await screen.findByText(/exam (has )?changed/i)).toBeInTheDocument()
    expect(await screen.findByText('A brand new question?')).toBeInTheDocument()
    expect(screen.queryByText(q1.prompt)).not.toBeInTheDocument()
  })

  it('shows the detail on error', async () => {
    serve({ ...open, state: 'error', exam: null, detail: 'the grading session timed out' })
    renderExam()
    expect(await screen.findByText(/the grading session timed out/)).toBeInTheDocument()
  })

  it('says there is no exam for the PR on a 404', async () => {
    serve({ detail: 'no exam' }, 404)
    renderExam()
    expect(await screen.findByText(/no exam for/i)).toBeInTheDocument()
  })

  it('says the exam is unavailable on another failure', async () => {
    serve({ detail: 'state unreadable' }, 500)
    renderExam()
    expect(await screen.findByText(/exam unavailable/i)).toBeInTheDocument()
  })

  it('shows why a submission failed when it was not a conflict, and keeps the answers', async () => {
    serve(open)
    server.use(http.post(`${URL_PATH}/answers`, () => HttpResponse.json({ detail: 'answers rejected' }, { status: 422 })))
    renderExam()
    await answerAll()
    await userEvent.click(submit())
    expect(await screen.findByRole('alert')).toHaveTextContent('answers rejected')
    expect(screen.queryByText(/exam (has )?changed/i)).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'the base SHA' })).toBeChecked()
  })

  it('marks a debt exam as debt', async () => {
    serve({ ...open, debt: true })
    renderExam()
    expect(await screen.findByText(/\bdebt\b/i)).toBeInTheDocument()
  })

  it('does not mark a normal exam as debt', async () => {
    serve(open)
    renderExam()
    await screen.findByText(q1.prompt)
    expect(screen.queryByText(/\bdebt\b/i)).not.toBeInTheDocument()
  })

  it('is usable by keyboard alone at phone width', async () => {
    onPhone()
    serve(open)
    server.use(http.post(`${URL_PATH}/answers`, () => HttpResponse.json({ ...open, state: 'grading', exam: null }, { status: 202 })))
    renderExam()
    const group = await screen.findByRole('radiogroup', { name: q1.prompt })
    expect(within(group).getAllByRole('radio')).toHaveLength(3)
    await userEvent.tab()
    await userEvent.keyboard('{ArrowDown}')
    expect(screen.getByRole('radio', { name: 'the base SHA' })).toBeChecked()
    await userEvent.tab()   // a choice question's Check, then each question's Tip, Ask and Bypass buttons follow its answer
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.keyboard('Because main may have moved.')
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.tab()
    await userEvent.tab()
    expect(submit()).toHaveFocus()
    await userEvent.keyboard('{Enter}')
    expect(await screen.findByText(/grading/i)).toBeInTheDocument()
  })
})

describe('exam page refresh', () => {
  const SAME = "Couldn't refresh."
  const ANSWERS = "Couldn't refresh. Your answers are still here."
  const tryAgain = () => screen.getByRole('button', { name: 'Try again' })
  const unreadable = () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 })
  const gone = () => HttpResponse.json({ detail: 'no exam' }, { status: 404 })
  /** A background refresh: the tab is shown again. */
  const refresh = () => act(() => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
  /** Serves whatever `respond` returns now, and counts the reads. */
  function serveNow(respond: () => Response) {
    const api = { respond, reads: 0 }
    server.use(http.get(URL_PATH, () => { api.reads += 1; return api.respond() }))
    return api
  }
  const pause = (ms: number) => act(() => new Promise((r) => setTimeout(r, ms)))

  it.each([
    ['a 500', unreadable],
    ['a network error', () => HttpResponse.error()],
  ])('keeps the answers, the unsent message and the open thread when a refresh gets %s, until Try again succeeds', async (_, failure) => {
    const api = serveNow(() => HttpResponse.json(open))
    renderExam()
    await answerAll()
    await userEvent.click(screen.getAllByRole('button', { name: 'Ask' })[0]!)
    await userEvent.type(screen.getByRole('textbox', { name: 'Message about this question' }), 'Is it the head?')
    const expectKept = () => {
      expect(screen.getByRole('radio', { name: 'the base SHA' })).toBeChecked()
      expect(screen.getByRole('textbox', { name: q2.prompt })).toHaveValue('Because main may have moved.')
      expect(screen.getByRole('textbox', { name: 'Message about this question' })).toHaveValue('Is it the head?')
    }

    api.respond = failure
    refresh()
    expect(await screen.findByText(ANSWERS)).toBeInTheDocument()
    expectKept()
    await userEvent.click(tryAgain())
    await waitFor(() => expect(api.reads).toBe(3))
    await pause(50)
    expect(screen.getByText(ANSWERS)).toBeInTheDocument()   // a Try again that fails changes nothing
    expectKept()

    api.respond = () => HttpResponse.json(open)
    await userEvent.click(tryAgain())
    await waitFor(() => expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument())
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument()
    expectKept()
  })

  it('says only that it could not refresh while grading, and polls again once Try again succeeds', async () => {
    const grading = () => HttpResponse.json({ ...open, state: 'grading', exam: null })
    const api = serveNow(grading)
    renderExam()
    await screen.findByText('Grading your answers…')
    api.respond = unreadable
    refresh()
    expect(await screen.findByText(SAME)).toBeInTheDocument()   // an exact match: no sentence about answers
    expect(screen.getByText('Grading your answers…')).toBeInTheDocument()
    const failed = api.reads
    await pause(3500)
    expect(api.reads).toBe(failed)   // polling stops after an error, as before

    api.respond = grading
    await userEvent.click(tryAgain())
    await waitFor(() => expect(screen.queryByText(SAME)).not.toBeInTheDocument())
    const resumed = api.reads
    await waitFor(() => expect(api.reads).toBeGreaterThan(resumed), { timeout: 5000 })
  }, 16000)

  /** The exam page in an app with another page and another exam, where a view counts as fresh for 1 second, as in main.tsx. */
  function renderApp() {
    const app = renderWithProviders(<>
      <Link to="/exam/jesdi/general-skills/240">this exam</Link>
      <Link to="/exam/jesdi/general-skills/241">other exam</Link>
      <Link to="/away">away</Link>
      <Routes>
        <Route path="/exam/:owner/:name/:pr" element={<ExamPage />} />
        <Route path="/away" element={<p>elsewhere</p>} />
      </Routes>
    </>, { route: '/away' })
    app.queryClient.setDefaultOptions({ queries: { retry: false, staleTime: 1000 } })
  }
  const go = (name: string) => userEvent.click(screen.getByRole('link', { name }))
  /** A read the test answers when it wants to. */
  function held() {
    let answer!: (r: Response) => void
    const response = new Promise<Response>((resolve) => { answer = resolve })
    return { respond: () => response, answer }
  }
  function serveReads(...reads: (() => Response | Promise<Response>)[]) {
    const api = { reads: 0 }
    server.use(http.get(URL_PATH, () => reads[Math.min(api.reads++, reads.length - 1)]!()))
    return api
  }
  const other = { ...examView([question({ id: 'o1', type: 'text', prompt: 'A question of the other exam?' })]), pr: 241 }
  const newer = () => HttpResponse.json(examView([{ ...q2, prompt: 'A newer question?' }]))

  it.each([
    ['another page', async () => { await go('away'); await screen.findByText('elsewhere') }],
    ['another exam', async () => { await go('other exam'); await screen.findByText('A question of the other exam?') }],
    ['another exam before it loads', async () => { await go('other exam') }],
  ])('waits for a new read when it comes back within 1 second from %s', async (_, leave) => {
    const second = held()
    const api = serveReads(() => HttpResponse.json(open), second.respond)
    server.use(http.get('/api/exam/jesdi/general-skills/241', () => HttpResponse.json(other)))
    renderApp()
    await go('this exam')
    await screen.findByText(q1.prompt)
    await leave()
    await go('this exam')
    expect(screen.getByText('loading exam…')).toBeInTheDocument()
    await waitFor(() => expect(api.reads).toBe(2))
    await pause(50)
    expect(screen.getByText('loading exam…')).toBeInTheDocument()
    expect(screen.queryByText(q1.prompt)).not.toBeInTheDocument()
    second.answer(newer())
    expect(await screen.findByText('A newer question?')).toBeInTheDocument()
  })

  it('shows the first-load error, not the exam of an earlier visit, when its own first read fails', async () => {
    const third = held()
    serveReads(() => HttpResponse.json(open), unreadable, third.respond)
    renderApp()
    await go('this exam')
    await screen.findByText(q1.prompt)
    await go('away')
    await go('this exam')
    expect(await screen.findByText('exam unavailable: state unreadable')).toBeInTheDocument()
    expect(screen.queryByText(q1.prompt)).not.toBeInTheDocument()
    expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument()
    await go('away')
    await go('this exam')
    expect(screen.getByText('loading exam…')).toBeInTheDocument()   // nor the error of an earlier visit
    third.answer(newer())
    expect(await screen.findByText('A newer question?')).toBeInTheDocument()
  })

  it('does not take a read an earlier visit started for its own', async () => {
    const [first, second] = [held(), held()]
    const api = serveReads(first.respond, second.respond)
    renderApp()
    await go('this exam')
    await waitFor(() => expect(api.reads).toBe(1))
    await go('away')
    await go('this exam')
    await waitFor(() => expect(api.reads).toBe(2))
    first.answer(HttpResponse.json(open))
    await pause(50)
    expect(screen.getByText('loading exam…')).toBeInTheDocument()
    second.answer(newer())
    expect(await screen.findByText('A newer question?')).toBeInTheDocument()
  })

  it('still says the debt is cleared when the exam an earlier visit read is gone', async () => {
    serveReads(() => HttpResponse.json({ ...open, debt: true }), gone)
    renderApp()
    await go('this exam')
    await screen.findByText(q1.prompt)
    await go('away')
    await go('this exam')
    expect(await screen.findByText('The exam debt for jesdi/general-skills#240 is cleared. Its learning records are kept.')).toBeInTheDocument()
  })

  it('keeps waiting for its own read when a submission of an earlier visit is accepted meanwhile', async () => {
    const [second, submission] = [held(), held()]
    const api = serveReads(() => HttpResponse.json(open), second.respond)
    server.use(http.post(`${URL_PATH}/answers`, submission.respond))
    renderApp()
    await go('this exam')
    await answerAll()
    await userEvent.click(submit())
    await go('away')
    await go('this exam')
    await waitFor(() => expect(api.reads).toBe(2))
    submission.answer(HttpResponse.json({ ...open, state: 'grading', exam: null }, { status: 202 }))
    await pause(50)
    expect(screen.getByText('loading exam…')).toBeInTheDocument()
    second.answer(HttpResponse.json({ ...open, state: 'grading', exam: null }))
    expect(await screen.findByText('Grading your answers…')).toBeInTheDocument()
  })

  it.each([
    ['a debt exam', true, 'The exam debt for jesdi/general-skills#240 is cleared. Its learning records are kept.'],
    ['another exam', false, 'There is no exam for jesdi/general-skills#240.'],
  ])('says %s is gone, and stops polling, when a refresh gets a 404', async (_, debt, message) => {
    const api = serveNow(() => HttpResponse.json({ ...open, debt, state: 'grading', exam: null }))
    renderExam()
    await screen.findByText('Grading your answers…')
    api.respond = gone
    refresh()
    expect(await screen.findByText(message)).toBeInTheDocument()
    expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument()
    const seen = api.reads
    await pause(3500)
    expect(api.reads).toBe(seen)
  }, 8000)

  it('does not bring a gone exam back when a later refresh fails, only when one succeeds', async () => {
    const api = serveNow(() => HttpResponse.json(open))
    renderExam()
    await screen.findByText(q1.prompt)
    api.respond = gone
    refresh()
    await screen.findByText(/there is no exam for/i)
    api.respond = unreadable
    refresh()
    expect(await screen.findByText('exam unavailable: state unreadable')).toBeInTheDocument()
    expect(screen.queryByText(q1.prompt)).not.toBeInTheDocument()
    api.respond = newer
    refresh()
    expect(await screen.findByText('A newer question?')).toBeInTheDocument()
  })

  it('does not say the exam was reloaded after a refused bypass until the reload succeeds', async () => {
    const api = serveNow(() => HttpResponse.json(open))
    server.use(http.post(`${URL_PATH}/bypass`, () => HttpResponse.json({ detail: 'exam changed' }, { status: 409 })))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    renderExam()
    await answerAll()
    api.respond = unreadable
    await userEvent.click(screen.getAllByRole('button', { name: 'Bypass' })[0]!)
    confirm.mockRestore()
    expect(await screen.findByText(ANSWERS)).toBeInTheDocument()
    expect(screen.queryByText(/it was reloaded/)).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'the base SHA' })).toBeChecked()
    api.respond = () => HttpResponse.json(open)
    await userEvent.click(tryAgain())
    expect(await screen.findByText('The exam has changed; it was reloaded.')).toBeInTheDocument()
    expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument()
    expect(screen.getByRole('radio', { name: 'the base SHA' })).toBeChecked()
  })
})
