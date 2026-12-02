import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { examView, keptAttempt, keptQuestion, openExam, question, SHA } from '../../test/exam'
import { openExamPage, URL_PATH } from '../../test/examDraft'
import { server } from '../../test/msw-server'

// The result of a graded attempt: its summary, its open cards and its full-mark rows (exam-page-redesign requirements 5, 6
// and 9, and the attempt being graded of 3). Every exam here is made up.
type Result = { id: string; concept: string; points?: number | null; [field: string]: unknown }
type Attempt = Parameters<typeof keptAttempt>

const CONCEPTS = ['duplicate-scan', 'store-before-update', 'retry-backoff', 'event-ordering', 'two-workers']
const ids = CONCEPTS.map((_, i) => `q${i + 1}`)
const kept = (more: Record<string, object> = {}) => ids.map((id) => keptQuestion({ id, type: 'text', prompt: `Why ${id}?`, ...more[id] }))
/** The results of the five questions: 1 point each, unless `more` says otherwise. */
const results = (more: Record<string, object> = {}): Result[] => ids.map((id, i) => ({ id, concept: CONCEPTS[i]!, points: 1, ...more[id] }))
const why = (id: string) => ({ explanation: `Explanation of ${id}`, feedback: `Feedback on ${id}`, hunk: `@@ -1 +1 @@\n+hunk of ${id}` })
/** A view with attempt 1 graded; a failed one's follow-up is being generated. */
const graded = (result: object, more: object = {}, questions: Attempt[1] = kept(), attempt: Attempt[3] = {}) => {
  const full = { passed: true, score: 5, max: 5, questions: results(), ...result }
  return examView([], { state: full.passed ? 'passed' : 'generating', exam: null, attempts: [keptAttempt(1, questions, full, attempt)], ...more })
}
const openPage = (view: ReturnType<typeof examView>, shown: string | RegExp = /^Exam for/) => openExamPage(() => HttpResponse.json(view), shown)

/** Opens the row of an earlier attempt. */
const openAttempt = (n: number) => userEvent.click(screen.getByRole('button', { name: new RegExp(`^Attempt ${n} · `) }))
const heading = (n: number, attempt = 1) => screen.getByRole('heading', { name: `Question ${n} of attempt ${attempt}` })
const itemOf = (n: number, attempt = 1) => heading(n, attempt).closest('li') as HTMLElement
const row = (n: number) => within(itemOf(n)).getByRole('group') as HTMLDetailsElement
const summaryOf = (n: number) => itemOf(n).querySelector('summary') as HTMLElement
const list = (title: string) => screen.queryByRole('heading', { name: title })?.parentElement ?? null
/** The questions listed under a title, by their links or headings. */
const under = (title: string, role: 'link' | 'heading') =>
  within(list(title)!).getAllByRole(role).map((el) => el.textContent).filter((text) => text !== title)
const targetOf = (link: HTMLElement) => document.getElementById(link.getAttribute('href')!.slice(1))
const RULE = 'To pass, you need at least 80% and every why question right.'
const POSTED = 'The exam status is posted as success.'
const before = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING)
/** The text of an element, without its hidden labels, each run of spaces as one. */
function textOf(of: Element) {
  const copy = of.cloneNode(true) as Element
  copy.querySelectorAll('[hidden]').forEach((el) => el.remove())
  return copy.textContent!.replace(/\s+/g, ' ')
}
const expectNothingMadeUp = () => expect(document.body.textContent).not.toMatch(/NaN|undefined|null|\[object/)

describe('the summary of a graded attempt', () => {
  it('of a fail with 80% says why, and lists only the question to review', async () => {
    await openPage(graded({ passed: false, score: 4, questions: results({ q2: { points: 0, ...why('q2') } }) }))
    const verdict = screen.getByRole('heading', { name: 'Failed', level: 2 })
    const line = screen.getByText('Attempt 1 · Score 4 / 5')
    const rule = screen.getByText((_, el) => el?.tagName === 'P' && el.textContent === RULE)
    expect(rule.querySelector('em')).toHaveTextContent(/^why$/)
    const review = list('To review')!
    const order = [verdict, line, rule, review, heading(2), screen.getByRole('heading', { name: 'Full marks' }), heading(1)]
    order.slice(1).forEach((el, i) => expect(before(order[i]!, el)).toBe(true))
    expect(verdict.closest('section')!.textContent!.startsWith('Failed')).toBe(true)
    expect(under('To review', 'link')).toEqual(['Question 2 of attempt 1'])
    expect(targetOf(within(review).getByRole('link'))).toBe(heading(2))
    expect(heading(2)).toHaveAttribute('tabindex', '-1')
    expect(within(review).getByText('store-before-update')).toBeInTheDocument()
    expect(within(review).getByText('0 / 1')).toBeInTheDocument()
    expect(verdict.closest('section')).not.toHaveTextContent(/follow-up/i)
    expect(screen.queryByText(POSTED)).not.toBeInTheDocument()
  })

  it.each([
    ['Passed', { passed: true, score: 1, questions: results({ q1: { points: 0 } }) }],
    ['Failed', { passed: false, score: 5 }],
  ])('says "%s" as served, whatever the score', async (verdict, result) => {
    await openPage(graded(result))
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent(verdict)
    expect(screen.queryAllByText((_, el) => el?.tagName === 'P' && el.textContent === RULE)).toHaveLength(result.passed ? 0 : 1)
  })

  it('has no "To review" when no question is under 1 point', async () => {
    await openPage(graded({ passed: false, score: 4, max: 4, questions: results({ q3: { points: undefined, help: 'bypassed' } }) }))
    expect(screen.queryByText('To review')).not.toBeInTheDocument()
    expect(screen.getByText('Attempt 1 · Score 4 / 4 · bypassed: retry-backoff')).toBeInTheDocument()
  })

  it.each([
    ['a pass', {}, 1],
    ['a passed debt exam', { debt: true }, 0],
  ])('says whether the status was posted after %s', async (_, more, times) => {
    await openPage(graded({}, more))
    expect(screen.getByRole('heading', { name: 'Passed' })).toBeInTheDocument()
    expect(screen.queryAllByText(POSTED)).toHaveLength(times)
    expect(screen.queryAllByText(/posted|success/i)).toHaveLength(times)
  })

  it('shows a maximum of 0 as served, when every question was bypassed', async () => {
    const one = { ...results()[0]!, points: null, help: 'bypassed', ...why('q1') }
    await openPage(graded({ score: 0, max: 0, questions: [one] }, {}, kept().slice(0, 1)))
    expect(screen.getByText('Attempt 1 · Score 0 / 0 · bypassed: duplicate-scan')).toBeInTheDocument()
    expect(within(itemOf(1)).getByText('Explanation of q1')).toBeInTheDocument()
    expect(screen.queryByText(/\/ 1$/)).not.toBeInTheDocument()
    for (const title of ['To review', 'Full marks']) expect(screen.queryByText(title)).not.toBeInTheDocument()
    expectNothingMadeUp()
  })

  it('links to its own questions when attempts share question ids, whatever those are', async () => {
    const shared = ['constructor', 'a b', '__proto__', '#"]%41/', 'toString']
    const questions = shared.map((id) => keptQuestion({ id, type: 'text', prompt: `Why ${id}?` }))
    // served in another order, with no result for the last one
    const attempt = (n: number, missed: string[]) => keptAttempt(n, questions, { passed: n === 2, score: 4, max: 5, questions:
      shared.slice(0, 4).reverse().map((id) => ({ id, concept: `concept ${id}`, points: missed.includes(id) ? 0.5 : 1 })) })
    await openPage(examView([], { state: 'passed', attempt: 2, exam: null, attempts: [attempt(1, ['constructor', '#"]%41/']), attempt(2, ['__proto__'])] }))
    await openAttempt(1)
    const links = within(screen.getByRole('main')).getAllByRole('link')
    expect(links.map((link) => link.textContent)).toEqual(['Question 1 of attempt 1', 'Question 4 of attempt 1', 'Question 3 of attempt 2'])
    expect(links.map(targetOf)).toEqual([heading(1), heading(4), heading(3, 2)])
    expect(links.map((link) => link.closest('li')!.textContent)).toEqual([
      expect.stringContaining('concept constructor'), expect.stringContaining('concept #"]%41/'), expect.stringContaining('concept __proto__'),
    ])
    for (const n of [1, 2]) expect(textOf(itemOf(5, n))).toBe(`Question 5 of attempt ${n} Why toString?Ask`)
    expectNothingMadeUp()
  })
})

describe('the questions of a graded attempt', () => {
  it('are open cards under 1 point, with all that was served in order, and full-mark rows with none of it', async () => {
    const served = results({ q1: why('q1'), q4: { points: 0.5, ...why('q4') } })   // the server sends none for q1
    await openPage(graded({ score: 4.5, questions: served }))
    expect(under('To review', 'link')).toEqual(['Question 4 of attempt 1'])
    expect(under('Full marks', 'heading')).toEqual([1, 2, 3, 5].map((n) => `Question ${n} of attempt 1`))
    const card = within(itemOf(4))
    expect(itemOf(4).querySelector('details')).toBeNull()
    const order = [card.getByText('event-ordering'), card.getByText('0.5 / 1'), card.getByText('Why q4?'), card.getByText('Explanation of q4'),
      card.getByText('Feedback on q4'), card.getByRole('group', { name: 'Diff' }), card.getByRole('button', { name: 'Ask' })]
    order.slice(1).forEach((el, i) => expect(before(order[i]!, el)).toBe(true))
    expect(itemOf(1).closest('section')).not.toHaveTextContent(/(Explanation|Feedback|hunk) (of|on) q1/)
    expect(row(1).open).toBe(false)
    for (const text of ['duplicate-scan', '1 / 1']) expect(within(summaryOf(1)).getByText(text)).toBeVisible()
    expect(screen.getByText('Why q1?')).not.toBeVisible()
    expect(screen.getByRole('heading', { name: 'Full marks', level: 3 })).toBeInTheDocument()
    expect([heading(4).tagName, heading(1).tagName]).toEqual(['H3', 'H4'])
    expect(summaryOf(1).querySelector('[tabindex], button, a')).toBeNull()
  })

  it('have no title and no box for what was not served', async () => {
    await openPage(graded({ passed: false, questions: results({
      q1: { points: 0 }, q2: { points: 0, hunk: '@@' }, q3: { points: 0, feedback: 'Only this', explanation: null, hunk: '' }, q4: { points: 0, explanation: 'Just that' },
    }) }))
    expect(textOf(itemOf(1))).toBe('Question 1 of attempt 1 duplicate-scan 0 / 1Why q1?Ask')
    expect(textOf(itemOf(2))).toBe('Question 2 of attempt 1 store-before-update 0 / 1Why q2?@@Ask')
    expect(textOf(itemOf(3))).toBe('Question 3 of attempt 1 retry-backoff 0 / 1Why q3?FeedbackOnly thisAsk')
    expect(textOf(itemOf(4))).toBe('Question 4 of attempt 1 event-ordering 0 / 1Why q4?ExplanationJust thatAsk')
    expect(screen.getAllByRole('group', { name: 'Diff' })).toHaveLength(1)
  })

  it.each([['no points', undefined], ['points: null', null]])('show a bypassed one with %s as an open card, only named in the summary', async (_, points) => {
    const thread = [{ id: 't1', kind: 'question', message: 'Which scan?', text: 'The second one.', status: 'done', error: null }]
    const served = results({ q1: { help: 'assisted' }, q3: { points, help: 'bypassed', explanation: 'Explanation of q3', hunk: '@@ -1 +1 @@\n+x' } })
    await openPage(graded({ score: 4, max: 4, questions: served }, {}, kept({ q1: { assisted: true, thread } })))
    expect(screen.getByText('Attempt 1 · Score 4 / 4 · bypassed: retry-backoff')).toBeInTheDocument()
    expect(screen.queryByText('To review')).not.toBeInTheDocument()
    const bypassed = within(itemOf(3))
    for (const text of ['bypassed', 'retry-backoff', 'Explanation of q3']) expect(bypassed.getByText(text)).toBeVisible()
    expect(bypassed.getByRole('group', { name: 'Diff' })).toBeVisible()
    expect(bypassed.queryByText(/\/ 1/)).not.toBeInTheDocument()
    expect(itemOf(3).querySelector('details')).toBeNull()

    expect(under('Full marks', 'heading')).toEqual([1, 2, 4, 5].map((n) => `Question ${n} of attempt 1`))
    expect(within(summaryOf(1)).getByText('assisted')).toBeVisible()
    expect(screen.getByText('The second one.')).not.toBeVisible()
    await userEvent.click(summaryOf(1))
    expect(row(1).open).toBe(true)
    for (const text of ['Why q1?', 'The second one.', 'Ask']) expect(within(itemOf(1)).getByText(text)).toBeVisible()
    expectNothingMadeUp()
  })

  it('show no mark that was not served, and do not call it full marks', async () => {
    const served = [{ id: 'q1', concept: 'duplicate-scan' }, { id: 'q2', concept: 'store-before-update', points: null }, { id: 'gone', concept: 'not-a-question', points: 0 }]
    await openPage(graded({ score: 0, questions: served }))
    for (const title of ['To review', 'Full marks']) expect(screen.queryByText(title)).not.toBeInTheDocument()
    expect(screen.queryByText(/\/ 1$/)).not.toBeInTheDocument()
    expect(textOf(itemOf(1))).toBe('Question 1 of attempt 1 duplicate-scan Why q1?Ask')
    expect(textOf(itemOf(3))).toBe('Question 3 of attempt 1 Why q3?Ask')
    expectNothingMadeUp()
  })

  it('take their help mark from the result', async () => {
    await openPage(graded({ questions: results({ q1: { help: null }, q2: { help: 'assisted' }, q3: { help: 'assisted', points: 0 } }) }, {}, kept({ q1: { assisted: true } })))
    expect(within(itemOf(1)).queryByText('assisted')).not.toBeInTheDocument()
    for (const n of [2, 3]) expect(within(itemOf(n)).getByText('assisted')).toBeVisible()
  })

  it('give each mark its own colour, an icon hidden from screen readers, and its points', async () => {
    await openPage(graded({ questions: results({ q2: { points: 0.5 }, q3: { points: 0 }, q4: { points: 0.25 } }) }))
    const icons = [1, 2, 3, 4].map((n) => {
      const look = { 1: 'full', 2: 'partial', 3: 'none', 4: 'partial' }[n]!
      const points = { 1: '1 / 1', 2: '0.5 / 1', 3: '0 / 1', 4: '0.25 / 1' }[n]!
      const marks = screen.getAllByText(points)
      const own = within(itemOf(n)).getByText(points)
      expect(own).toHaveClass(`bg-mark-${look}-bg`, `text-mark-${look}-fg`)
      const all = marks.filter((mark) => mark.classList.contains(`bg-mark-${look}-bg`))
      expect(all).toHaveLength({ 1: 2, 2: 2, 3: 2, 4: 2 }[n]!)   // its card and "To review", or each of two rows
      const icon = own.querySelector('svg')!
      expect(icon).toHaveAttribute('aria-hidden', 'true')
      return icon.innerHTML
    })
    expect(new Set(icons).size).toBe(3)
  })

  it('never show an answer, nor mark an option, even when one is served', async () => {
    const options = ['the first scan', 'the second scan', 'both scans']
    const secret = { answer: 1, submitted: 'the second scan', answers: { q1: 1 }, correct: 'the second scan', rubric: 'names the second scan' }
    const questions = kept({ q1: { type: 'choice', options, ...secret }, q2: { type: 'choice', options, ...secret } })
    await openPage(graded({ ...secret, questions: results({ q1: secret, q2: { ...secret, points: 0, explanation: 'Why it is so.' } }) }, secret, questions, secret))
    expect(screen.getByText('Why it is so.')).toBeVisible()
    expect(document.body.innerHTML).not.toMatch(/(first|second|both) scan|names the|correct|your answer/i)
    expect(screen.queryByRole('radio')).not.toBeInTheDocument()
  })
})

describe('an attempt being graded', () => {
  it('shows nothing of its result, even when one is served, while an earlier attempt keeps its own', async () => {
    const attempts = [1, 2].map((n) => keptAttempt(n, kept({ q1: { assisted: true } }), { passed: false, score: n, max: 5, questions: results({
      q1: { points: 1, concept: `full-${n}` }, q2: { points: 0, concept: `none-${n}`, ...why(`q2 in ${n}`) }, q3: { help: 'bypassed', points: null, concept: `bypassed-${n}`, ...why(`q3 in ${n}`) },
    }) }))
    const view = examView([], { state: 'grading', attempt: 2, exam: null, attempts })
    const { refresh } = await openPage(view, 'Grading your answers…')
    expect(screen.getByRole('heading', { name: 'Attempt 2', level: 2 })).toBeInTheDocument()
    const grading = heading(1, 2).closest('section')!
    expect(textOf(grading)).toMatch(/^Attempt 2Question 1 of attempt 2 assisted Why q1\?AskQuestion 2 of attempt 2 Why q2\?Ask/)
    expect(document.body.innerHTML).not.toMatch(/(full|none|bypassed)-2|in 2|Score 2/)
    expect(grading.innerHTML).not.toMatch(/\/ 1|mark-|bypassed|Passed|Failed|To review|Full marks|details/)
    expect(within(grading).getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual(ids.map((_, i) => `Question ${i + 1} of attempt 2`))
    await openAttempt(1)
    expect(screen.getByText('Attempt 1 · Score 1 / 5 · bypassed: bypassed-1')).toBeVisible()
    expect(screen.getByText('Explanation of q2 in 1')).toBeVisible()

    await refresh({ ...view, state: 'generating' })
    expect(screen.getByText('Attempt 2 · Score 2 / 5 · bypassed: bypassed-2')).toBeInTheDocument()
    expect(screen.getByText('Explanation of q2 in 2')).toBeVisible()   // it stays open while its follow-up is generated
  })
})

describe('a full-mark row', () => {
  it('with no chat and no thread is plain text, and still has its prompt and marks', async () => {
    const lost = keptQuestion({ id: 'q1', type: 'text', prompt: 'duplicate-scan: this question was not kept.' })
    await openPage(graded({ score: 1, max: 1, questions: [{ ...results()[0]!, help: 'assisted' }] }, {}, [lost], { chat: false }))
    expect(under('Full marks', 'heading')).toEqual(['Question 1 of attempt 1'])
    for (const text of [lost.prompt, 'assisted', '1 / 1']) expect(within(itemOf(1)).getByText(text)).toBeVisible()
    expect(itemOf(1).querySelector('details, summary, button, a')).toBeNull()
  })

  it('with a thread but no chat opens to the thread, without Ask', async () => {
    const thread = [{ id: 't1', kind: 'question', message: 'Which scan?', text: 'The second one.', status: 'done', error: null }]
    await openPage(graded({}, {}, kept({ q1: { thread } }), { chat: false }))
    expect(document.querySelectorAll('details')).toHaveLength(1)
    await userEvent.click(summaryOf(1))
    expect(screen.getByText('The second one.')).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Ask' })).not.toBeInTheDocument()
  })

  it('keeps following a reply while closed, and keeps that reply and an unsent message, with no request', async () => {
    const requests: string[] = []
    server.events.on('request:start', ({ request }) => { requests.push(`${request.method} ${new URL(request.url).pathname.replace(URL_PATH, '')}`) })
    let respond = () => HttpResponse.json(graded({}))
    const streams: ReadableStreamDefaultController[] = []
    const bodies: unknown[] = []
    server.use(
      http.post(`${URL_PATH}/turns`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: 't1' }, { status: 202 })
      }),
      http.get(`${URL_PATH}/turns/t1/stream`, () => new HttpResponse(new ReadableStream({ start: (c) => { streams.push(c) } }), { headers: { 'Content-Type': 'text/event-stream' } })),
    )
    const send = (event: object) => streams[0]!.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    await openExamPage(() => respond(), /^Exam for/)
    await userEvent.click(summaryOf(1))
    const item = within(itemOf(1))
    await userEvent.click(item.getByRole('button', { name: 'Ask' }))
    const box = item.getByRole('textbox', { name: 'Message about this question' })
    expect(box).toHaveAccessibleDescription('Question 1 of attempt 1')
    await userEvent.type(box, 'Which scan?')
    await userEvent.click(item.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(streams).toHaveLength(1))
    expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'question', question: 'q1', message: 'Which scan?' }])
    await userEvent.type(box, 'And the first?')
    const sent = [...requests]

    await userEvent.click(summaryOf(1))
    expect(row(1).open).toBe(false)
    act(() => send({ delta: 'The second ' }))
    const reply = await screen.findByText('The second')
    expect(reply).not.toBeVisible()
    await userEvent.click(summaryOf(1))
    expect(reply).toBeVisible()
    await userEvent.click(summaryOf(1))
    expect(requests).toEqual(sent)

    respond = () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 })   // so the reply is only kept here
    act(() => { send({ delta: 'one.' }); send({ status: 'done' }); streams[0]!.close() })
    await screen.findByText("Couldn't refresh.")
    expect(screen.getByText('The second one.')).not.toBeVisible()
    const refreshed = [...requests]
    await userEvent.click(summaryOf(1))
    expect(screen.getAllByText('The second one.')).toHaveLength(1)
    expect(screen.getByText('The second one.')).toBeVisible()
    expect(item.getByRole('textbox')).toBe(box)
    expect(box).toHaveValue('And the first?')
    expect(item.getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(requests).toEqual(refreshed)
    server.events.removeAllListeners()
  })

  it('follows a reply that was already running, though it was never opened, and stays open through a refresh', async () => {
    const running = { id: 't9', kind: 'question', message: 'Which scan?', text: '', status: 'running', error: null }
    let streams = 0
    server.use(http.get(`${URL_PATH}/turns/t9/stream`, () => {
      streams += 1
      return new HttpResponse(new ReadableStream({ start: (c) => c.enqueue(new TextEncoder().encode('data: {"delta":"The second"}\n\n')) }), { headers: { 'Content-Type': 'text/event-stream' } })
    }))
    const view = graded({}, {}, kept({ q1: { thread: [running] } }))
    const { refresh } = await openPage(view)
    expect(await screen.findByText('The second')).not.toBeVisible()
    await userEvent.click(summaryOf(1))
    await refresh({ ...view, detail: 'changed' })
    expect(row(1).open).toBe(true)
    expect(screen.getByText('The second')).toBeVisible()
    expect(streams).toBe(1)
  })

  it('takes a quote from a selection in it while it is open', async () => {
    const followUp = openExam([question({ id: 'q1', type: 'text', prompt: 'Why again?' })])
    await openPage(graded({}, { state: 'open', attempt: 2, exam: followUp }))
    await openAttempt(1)
    await userEvent.click(summaryOf(1))
    act(() => {
      document.getSelection()!.selectAllChildren(screen.getByText('Why q1?'))
      document.dispatchEvent(new Event('selectionchange'))
    })
    const box = screen.getByRole('textbox', { name: 'Message about this question' })
    expect(itemOf(1)).toContainElement(box)
    expect(box).toHaveValue('> Why q1?\n\n')
    expect(box).toBeVisible()
  })
})
