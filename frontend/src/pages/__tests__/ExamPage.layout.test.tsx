import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { examView, keptAttempt, keptQuestion, openExam, question, SHA } from '../../test/exam'
import { openExamPage, store, submit, URL_PATH } from '../../test/examDraft'
import { server } from '../../test/msw-server'

// The open exam as question cards with their progress (exam-page-redesign requirements 1 and 2, and the headings of 14),
// and its code and diffs (4 and 7).
const choice = (id: string) => question({ id, type: 'choice', prompt: `Which one for ${id}?`, options: [`${id} first`, `${id} second`] })
const text = (id: string) => question({ id, type: 'text', prompt: `Why ${id}?` })
const five = [choice('q1'), text('q2'), choice('q3'), text('q4'), choice('q5')]

/** Stores a draft of attempt 1 of `questions`, so the page opens with `answers`. */
const answered = (questions: typeof five, answers: object) => store({
  attempt: 1, head_sha: SHA, answers,
  questions: questions.map((q) => [q.id, q.type, q.prompt, 'options' in q ? q.options : null]),
})
const openPage = (view: JsonBodyType, shown: string | RegExp) => openExamPage(() => HttpResponse.json(view), shown)
const cardOf = (prompt: string) => screen.getByText(prompt).closest('li') as HTMLElement
const outline = () => screen.getByRole('navigation', { name: 'Questions' })
const statuses = () => within(outline()).getAllByRole('link').map((link) => link.textContent)
/** The element a link goes to. */
const targetOf = (link: HTMLElement) => document.getElementById(decodeURIComponent(link.getAttribute('href')!.slice(1)))
const missing = () => within(screen.getByText('Still to answer:').parentElement!).getAllByRole('link')

afterEach(() => { vi.restoreAllMocks() })

describe('exam page progress', () => {
  it('shows each question in its own card, in order, what is ready, and links to the rest', async () => {
    answered(five, { q1: 0, q2: 'It retries once.', q5: 1 })
    await openPage(examView(five), five[0]!.prompt)
    const cards = five.map((q) => cardOf(q.prompt))
    expect(screen.getAllByRole('listitem').filter((li) => cards.includes(li))).toEqual(cards)
    cards.forEach((card, i) => {
      expect(within(card).getAllByRole('heading').map((h) => h.textContent)).toEqual([`Question ${i + 1}`])
      for (const name of ['Tip 0 / 3', 'Ask', 'Bypass']) expect(within(card).getByRole('button', { name })).toBeInTheDocument()
    })
    expect(within(outline()).getByText('3 / 5 answered')).toBeInTheDocument()
    expect(statuses()).toEqual([
      'Question 1 Answered', 'Question 2 Answered', 'Question 3 Not answered', 'Question 4 Not answered', 'Question 5 Answered',
    ])
    within(outline()).getAllByRole('link').forEach((link, i) => {
      expect(targetOf(link)).toBe(within(cards[i]!).getByRole('heading'))
    })
    expect(missing().map((link) => link.getAttribute('aria-label'))).toEqual(['Question 3', 'Question 4'])
    expect(missing().map(targetOf)).toEqual([2, 3].map((i) => within(cards[i]!).getByRole('heading')))
    expect(submit()).toBeDisabled()
    expect(submit().compareDocumentPosition(outline()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(document.querySelector('[tabindex]:not([tabindex="-1"])')).toBeNull()
  })

  /** Serves each bypass and its undo. */
  function serveBypass(view: ReturnType<typeof examView>) {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    server.use(
      http.post(`${URL_PATH}/bypass`, async ({ request }) =>
        HttpResponse.json({ ...view, bypassed: (await request.json() as { question: string }).question })),
      http.delete(`${URL_PATH}/bypass`, () => HttpResponse.json(view)),
    )
  }
  const press = (name: string) => userEvent.click(within(cardOf(five[2]!.prompt)).getByRole('button', { name }))

  it('is complete once the last question is bypassed, and not after an undo', async () => {
    const view = examView(five)
    serveBypass(view)
    answered(five, { q1: 0, q2: 'It retries once.', q4: 'It waits.', q5: 1 })
    await openPage(view, five[0]!.prompt)
    expect(screen.getByText('4 / 5 answered')).toBeInTheDocument()
    await press('Bypass')
    expect(await screen.findByText('4 / 5 answered')).toBeInTheDocument()
    expect(screen.getByText('Every question is ready.')).toBeInTheDocument()
    expect(screen.queryByText('Still to answer:')).not.toBeInTheDocument()
    expect(statuses()[2]).toBe('Question 3 Bypassed')
    expect(submit()).toBeEnabled()
    await press('Undo bypass')
    expect(await screen.findByText('4 / 5 answered')).toBeInTheDocument()
    expect(missing().map((link) => link.getAttribute('aria-label'))).toEqual(['Question 3'])
    expect(submit()).toBeDisabled()
  })

  it('counts a bypassed question with typed text once, and its kept text again after an undo', async () => {
    const questions = [text('q1'), text('q2')]
    const view = examView(questions)
    serveBypass(view)
    await openPage(view, 'Why q1?')
    const box = screen.getByRole('textbox', { name: 'Why q1?' })
    const pressFirst = (name: string) => userEvent.click(within(cardOf('Why q1?')).getByRole('button', { name }))
    await userEvent.type(box, 'Kept')
    expect(statuses()).toEqual(['Question 1 Answered', 'Question 2 Not answered'])
    await pressFirst('Bypass')
    await waitFor(() => expect(statuses()).toEqual(['Question 1 Bypassed', 'Question 2 Not answered']))
    expect(screen.getByText('0 / 2 answered')).toBeInTheDocument()
    await pressFirst('Undo bypass')
    await waitFor(() => expect(statuses()).toEqual(['Question 1 Answered', 'Question 2 Not answered']))
    expect(box).toHaveValue('Kept')
    expect(screen.getByText('1 / 2 answered')).toBeInTheDocument()
    await userEvent.clear(box)
    expect(screen.getByText('0 / 2 answered')).toBeInTheDocument()
  })

  it('is only on the page while the exam is open', async () => {
    const kept = keptAttempt(1, [keptQuestion({ id: 'q1', type: 'text', prompt: 'Why q1?' })], null)
    const { refresh } = await openPage(examView([text('q1')]), 'Why q1?')
    expect(outline()).toBeInTheDocument()
    await refresh({ ...examView([]), state: 'grading', exam: null, attempts: [kept] })
    expect(screen.getByText('Grading your answers…')).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: 'Questions' })).not.toBeInTheDocument()
  })
})

describe('the line under the title', () => {
  const closed = { state: 'new', exam: null }
  it.each<[string, object, string | null]>([
    ['the attempt and the short head SHA', {}, 'Attempt 1 · Head aaaaaaa'],
    ['"Debt exam" first', { debt: true, attempt: 2 }, 'Debt exam · Attempt 2 · Head aaaaaaa'],
    ['no attempt before the first one', { ...closed, attempt: 0 }, 'Head aaaaaaa'],
    ['no head SHA when there is none', { ...closed, head_sha: null }, 'Attempt 1'],
    ['only "Debt exam"', { ...closed, debt: true, attempt: 0, head_sha: null }, 'Debt exam'],
    ['nothing when there is neither', { ...closed, attempt: 0, head_sha: null }, null],
  ])('shows %s', async (_, more, line) => {
    await openPage(examView([text('q1')], more), /Exam for/)
    expect(screen.getByRole('heading', { level: 1 }).nextElementSibling?.textContent ?? null).toBe(line)
  })
})

describe('a submission', () => {
  const body = { attempt: 1, head_sha: SHA, answers: { q1: 0 } }
  const grading = { ...examView([]), state: 'grading', exam: null }

  /** Presses Submit twice before the page can show the first press. */
  const pressTwice = (button: HTMLElement) => act(() => { button.click(); button.click() })

  it('is sent once for two presses in a row, and can be sent again after it failed', async () => {
    const questions = [choice('q1'), text('q2')]
    const bodies: unknown[] = []
    let respond = () => {}
    server.use(http.post(`${URL_PATH}/answers`, async ({ request }) => {
      bodies.push(await request.json())
      await new Promise<void>((resolve) => { respond = resolve })
      return bodies.length === 1 ? HttpResponse.json({ detail: 'grader unavailable' }, { status: 500 })
        : bodies.length === 2 ? HttpResponse.json({ detail: 'exam changed' }, { status: 409 })
          : HttpResponse.json(grading, { status: 202 })
    }))
    answered(questions, { q1: 0, q2: 'Left out: it is bypassed.' })
    const { api } = await openPage(examView(questions, { bypassed: 'q2' }), 'Why q2?')
    for (const [sent, shown] of [[1, 'grader unavailable'], [2, /The exam has changed/], [3, 'Grading your answers…']] as const) {
      const reads = api.reads
      pressTwice(submit())
      expect(await screen.findByRole('button', { name: 'Submitting…' })).toBeDisabled()
      await waitFor(() => expect(bodies).toHaveLength(sent))
      await act(() => new Promise((r) => setTimeout(r, 50)))
      respond()
      expect(await screen.findByText(shown)).toBeInTheDocument()
      if (sent === 2) await waitFor(() => expect(api.reads).toBe(reads + 1))
      if (sent < 3) await waitFor(() => expect(submit()).toBeEnabled())
    }
    expect(bodies).toEqual([body, body, body])
  })

  it('still in flight keeps Submit off when the operator leaves the page and comes back', async () => {
    let respond = () => {}
    let sent = 0
    server.use(http.post(`${URL_PATH}/answers`, async () => {
      sent += 1
      await new Promise<void>((resolve) => { respond = resolve })
      return HttpResponse.json({ detail: 'grader unavailable' }, { status: 500 })
    }))
    server.use(http.get('/api/exam/jesdi/general-skills/241', () => HttpResponse.json(examView([text('other')], { pr: 241 }))))
    answered([choice('q1')], { q1: 0 })
    await openPage(examView([choice('q1')]), 'Which one for q1?')
    await userEvent.click(submit())
    await userEvent.click(screen.getByRole('link', { name: 'other PR' }))
    await screen.findByText('Why other?')
    expect(submit()).toBeDisabled()   // it has no answer, and nothing is being sent for it
    await userEvent.click(screen.getByRole('link', { name: 'this PR' }))
    await screen.findByText('Which one for q1?')
    expect(screen.getByRole('button', { name: 'Submitting…' })).toBeDisabled()
    respond()
    await waitFor(() => expect(submit()).toBeEnabled())
    expect(sent).toBe(1)
  })
})

describe('exam page headings and ids', () => {
  const failed = { id: 't1', kind: 'question', message: 'why?', text: '', status: 'failed', error: 'the reply stopped' }

  it('describe each control by its own question, and leave its visible name alone', async () => {
    const questions = [choice('q1'), text('q2')].map((q) => ({ ...q, thread: [failed] }))
    await openPage(examView(questions), 'Why q2?')
    for (const [i, q] of questions.entries()) {
      const card = within(cardOf(q.prompt))
      const heading = `Question ${i + 1}`
      await userEvent.click(card.getByRole('button', { name: 'Ask' }))
      for (const name of ['Tip 0 / 3', 'Ask', 'Bypass', 'Retry', 'Send']) {
        const button = card.getByRole('button', { name })
        expect(button).toHaveTextContent(name)
        expect(button).toHaveAccessibleDescription(heading)
      }
      expect(card.getByRole('textbox', { name: 'Message about this question' })).toHaveAccessibleDescription(heading)
    }
    expect(screen.getByRole('radiogroup', { name: 'Which one for q1?' })).toHaveAccessibleDescription('Question 1')
    expect(screen.getByRole('textbox', { name: 'Why q2?' })).toHaveAccessibleDescription('Question 2')
    await userEvent.click(screen.getByRole('button', { name: 'Chat' }))
    expect(within(screen.getByRole('complementary', { name: 'General chat' })).getByRole('button', { name: 'Send' })).not.toHaveAttribute('aria-describedby')
  })

  it('stay unique and tied to their own question when attempts share question ids, whatever those are', async () => {
    const ids = ['q5', 'a b', 'constructor', '#"]%41/', 'q5-prompt']
    const kept = (attempt: number) => keptAttempt(attempt, ids.map((id) =>
      keptQuestion({ id, type: 'text', prompt: `Attempt ${attempt}: ${id}` })), { passed: false, score: 0, max: 5, questions: [] })
    const exam = openExam(ids.map((id) => question({ id, type: 'choice', prompt: `Attempt 3: ${id}`, options: ['first', 'second'] })))
    const { refresh } = await openPage(examView([], { attempt: 3, exam, attempts: [kept(1), kept(2)] }), 'Attempt 3: q5')

    const all = [...document.querySelectorAll('[id]')].map((el) => el.id)
    expect(all.filter((id, i) => all.indexOf(id) !== i)).toEqual([])
    expect(all.filter((id) => !/^[\w-]+$/.test(id))).toEqual([])   // none holds a question id's own characters
    const groups = ids.map((id) => screen.getByRole('radiogroup', { name: `Attempt 3: ${id}` }))
    for (const group of groups) await userEvent.click(within(group).getByRole('radio', { name: 'second' }))
    groups.forEach((group) => expect(within(group).getByRole('radio', { name: 'second' })).toBeChecked())
    const radioNames = () => [...new Set(screen.getAllByRole('radio').map((r) => (r as HTMLInputElement).name))]
    const names = radioNames()
    expect(names).toHaveLength(ids.length)
    expect(names.filter((name) => !/^[\w-]+$/.test(name))).toEqual([])
    within(outline()).getAllByRole('link').forEach((link, i) => {
      expect(targetOf(link)).toBe(within(cardOf(`Attempt 3: ${ids[i]}`)).getByRole('heading'))
    })
    for (const attempt of [1, 2]) {
      await userEvent.click(screen.getByRole('button', { name: new RegExp(`^Attempt ${attempt} · `) }))
      expect(within(cardOf(`Attempt ${attempt}: q5`)).getByRole('button', { name: 'Ask' }))
        .toHaveAccessibleDescription(`Question 1 of attempt ${attempt}`)
    }
    await refresh(examView([], { attempt: 4, exam }))
    expect(radioNames()).toHaveLength(ids.length)
    expect(radioNames().filter((name) => names.includes(name))).toEqual([])
  })
})

describe('exam text', () => {
  const graded = (prompt: string, result: object) => examView([], { state: 'passed', exam: null, attempts: [
    keptAttempt(1, [keptQuestion({ id: 'q1', type: 'text', prompt })], { passed: true, score: 0.5, max: 1, questions: [{ id: 'q1', concept: 'retry', points: 0.5, ...result }] }),
  ] })
  const shownScore = 'Attempt 1 · Score 0.5 / 1'
  const F = '```'
  // what it shows, if that isn't the text as written, its inline code and its code boxes
  type Shown = { shown?: string; inline?: string[]; boxes?: string[] }

  it.each<[string, string, Shown]>([
    ['inline code', 'Does `retry()` or `stop()` run?', { shown: 'Does retry() or stop() run?', inline: ['retry()', 'stop()'] }],
    ['spaces in inline code', 'a`  b  `c', { shown: 'a  b  c', inline: ['  b  '] }],
    ['a backtick with no pair', 'A ` alone', {}],
    ['a third backtick with no pair', '`a` and ` alone', { shown: 'a and ` alone', inline: ['a'] }],
    ['a pair on two lines', 'one `two\nthree` four', {}],
    ['nothing between backticks', 'a `` b', {}],
    ['double backticks, with inline code after them', '``a`` ``b`c`` and `d`', { shown: '``a`` ``b`c`` and d', inline: ['d'] }],
    ['other Markdown, HTML and spaces', '# h\n- a\n- b\n\n\n\n1. **c**  __init__\t_d_\n> | List<int> | <b>&amp;</b> <!-- e -->\n    f', {}],
    ['blank lines and spaces at both ends', '\n\n  a  \n\n\n', {}],
    ['an image and a link', '![x](https://example.com/x.png)\n[y](https://example.com/y) https://example.com/z', {}],
    ['a fenced block, with the blank lines around and in it', `See:\n\n\n${F}ts\nconst a = \`b\`\n\n  c()\n\n${F}\n\n\nThen \`d\`.`,
      { shown: 'See:\n\n\nconst a = `b`\n\n  c()\n\n\n\nThen d.', inline: ['d'], boxes: ['const a = `b`\n\n  c()\n\n'] }],
    ['a fenced block with no blank line around it', `See:\n${F}\na\n${F}  \nThen`, { shown: 'See:\na\nThen', boxes: ['a\n'] }],
    ['two fenced blocks in a row, then an empty one', `${F}\na\n${F}\n${F}c++\nb\n${F}\n${F}\n${F}`, { shown: 'a\nb\n', boxes: ['a\n', 'b\n', ''] }],
    ['a fence that only names a language, in a block', `${F}\n${F}js\na\n${F}`, { shown: `${F}js\na\n`, boxes: [`${F}js\na\n`] }],
    ['Windows line breaks', `See \`a\`:\r\n${F}js\r\nb\r\n${F}\r\nThen\r\n`, { shown: 'See a:\r\nb\r\nThen\r\n', inline: ['a'], boxes: ['b\r\n'] }],
    ['an unclosed fence', `See:\n${F}js\nretry()\n\n- a`, {}],
    ['an unclosed fence after a block', `${F}\na\n${F}\nb\n${F}\nc`, { shown: `a\nb\n${F}\nc`, boxes: ['a\n'] }],
    ['a fence on one line', `${F}x${F}`, {}],
    ['a fence after prose', `Run ${F}\nretry()\n${F}`, {}],
    ['prose after the closing fence', `${F}\nretry()\n${F} then stop`, {}],
    ['code after the opening fence', `${F}const a = 1\nretry()\n${F}`, {}],
    ['longer and indented fences', `${F}\`\na\n${F}\`\n  ${F}\n  b\n  ${F}`, {}],
  ])('shows %s the same in prompts, explanations and feedback', async (_, written, { shown = written, inline = [], boxes = [] }) => {
    await openPage(graded(written, { explanation: written, feedback: written }), shownScore)
    const card = screen.getByRole('heading', { name: 'Question 1 of attempt 1' }).closest('li')!
    expect(within(card).getByText('0.5 / 1')).toBeInTheDocument()
    const places = [...card.querySelectorAll('*')].filter((el) => el.textContent === shown && el.parentElement!.textContent !== shown)
    expect(places).toHaveLength(3)
    for (const place of places) {
      const texts = (tag: string) => [...place.querySelectorAll(tag)].map((el) => el.textContent)
      expect([texts('code'), texts('pre'), texts(':not(code, pre)')]).toEqual([inline, boxes, []])
    }
  })

  it('names an open answer by its whole prompt, and shows its options as plain text', async () => {
    const option = `Call \`retry()\` **now** [y](https://example.com/y)`
    const prompt = 'Does `__init__` call\n__init__ or List<int>?'
    await openPage(examView([question({ id: 'q1', type: 'choice', prompt, options: [option, 'b'] }), question({ id: 'q2', type: 'text', prompt })]), '0 / 2 answered')
    const name = 'Does __init__ call\n__init__ or List<int>?'   // a browser makes the line break a space
    expect(screen.getByRole('textbox', { name })).toBeInTheDocument()
    expect(within(screen.getByRole('radiogroup', { name })).getByRole('radio', { name: option })).toBeInTheDocument()
    expect(screen.getByText(option).children).toHaveLength(0)
  })

  it('puts a fenced block in a labelled box that can be focused, tied to its question, and not in a paragraph', async () => {
    const block = `${F}\nretry()\n${F}`
    await openPage(graded(block, { explanation: block, feedback: block }), shownScore)
    const boxes = screen.getAllByRole('group', { name: 'Code' })
    expect(boxes).toHaveLength(3)
    for (const box of boxes) {
      expect(box).toHaveAttribute('tabindex', '0')
      expect(box).toHaveAccessibleDescription('Question 1 of attempt 1')
      expect(box.closest('p')).toBeNull()
    }
  })

  it.each<[string, string]>([
    ['backticks with no pair', '`\n'.repeat(50_000)],
    ['backticks that almost pair', '`a``'.repeat(50_000)],
    ['one backtick before a long word', `\`${'a'.repeat(200_000)}\n`.repeat(2)],
    ['fences that never close', '```js\n'.repeat(50_000)],
    ['spaces after fences', `\`\`\`${' '.repeat(100_000)}x\n`.repeat(2)],
  ])('is quick to read a long text with %s', async (_, prompt) => {
    const started = performance.now()
    await openPage(examView([question({ id: 'q1', type: 'text', prompt })]), '0 / 1 answered')
    expect(performance.now() - started).toBeLessThan(1500)
    expect(document.getElementById('question-1-1-prompt')!.textContent).toBe(prompt)
  })

  // each line's look: + added, - removed, or neither
  it.each<[string, string, string]>([
    ['a hunk', '@@ -1,3 +1,3 @@ def f():\n a\n-b\n+c\n\\ No newline at end of file', '..-+.'],
    ['one that ends in a newline', '@@ -1 +1 @@\n-b\n+c\n', '.-+'],
    ['blank lines in it and at its end', '@@ -1 +1 @@\n\n+\n-\n\n\n', '..+-..'],
    ['file headers before @@, and a removed "-- comment" after it',
      'diff --git a/x.sql b/x.sql\nindex 1..2 100644\n--- a/x.sql\n+++ b/x.sql\n@@ -1,2 +1,2 @@\n--- comment\n+++ counter\n a -b +c', '.....-+.'],
    ['a second file after the first', '@@ -1 +1 @@\n-a\ndiff --git a/y b/y\n--- a/y\n+++ b/y\n@@ -1 +1 @@\n--- b\n+c\n@@ -9 +9 @@\n+d', '.-....-+.+'],
    ['no @@ line', '--- comment\n+++ counter\n+a\n b\ndiff --git a/x b/x\n-c', '-++..-'],
    ['@@ only inside a line', '-a @@\n+b', '-+'],
    ['Windows line breaks, tabs and Markdown', '@@ -1 +1 @@\r\n-\t`a`  \r\n+<b>**c**</b>\r\n', '.-+'],
    ['one line', '@@', '.'],
    ['only a newline', '\n', '.'],
  ])('colours only the added and removed lines of %s, and keeps its exact text', async (_, hunk, looks) => {
    await openPage(graded('Why?', { hunk }), 'Why?')
    const box = screen.getByRole('group', { name: 'Diff' })
    expect(box.textContent).toBe(hunk)
    expect(box).toHaveAttribute('tabindex', '0')
    expect(box).toHaveAccessibleDescription('Question 1 of attempt 1')
    const lines = [...box.querySelectorAll('span')]
    expect(lines.map((line) => line.textContent).join('')).toBe(hunk)
    expect(lines.map((line) => (line.matches('.bg-diff-add-bg.text-diff-add-fg') ? '+' : line.matches('.bg-diff-del-bg.text-diff-del-fg') ? '-' : '.')).join('')).toBe(looks)
    expect(box.querySelectorAll('[class*="bg-diff"]')).toHaveLength(looks.replaceAll('.', '').length)
  })
})
