import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Route, Routes } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { renderWithProviders } from '../../test/render'
import { server } from '../../test/msw-server'
import { examView, openExam, question, SHA } from '../../test/exam'
import { ExamPage } from '../ExamPage'

// Interface under test (defined here, built by the ticket):
//   each question of the open attempt has a "Tip n / 3" button (n = the question's finished `tips`, 3 the view's
//   `tip_cap`) and an "Ask" button;
//   "Ask" opens the question's thread with a textbox named /message/ and a "Send" button.
//   Tip sends POST /api/exam/jesdi/general-skills/240/turns {attempt, head_sha, kind: 'tip', question, message}
//   where message is the question's answer draft ('' for a choice question); Send sends kind 'question'.
//   A 202 {id} is followed by reading GET .../turns/{id}/stream with fetch (jsdom has no EventSource):
//   `data: {"delta"}` events show in the question's li as they arrive, `data: {"status": "done"}` ends the
//   turn and the page reads the exam view again; `{"status": "failed", "error"}` shows the error and a "Retry".
//   A 429 or 422 `detail` shows in the question's li as it is. The view's questions carry `tips`, `assisted` and
//   `thread` [{id, kind, message, text, status, error}], shown inline in the question's li; a failed turn there
//   shows its `error` and a "Retry" that sends the same kind, question and message again.
const URL_PATH = '/api/exam/jesdi/general-skills/240'
const REPLY = 'Part one. Part two.'

const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: ['the head SHA', 'the base SHA'] })
const q2 = question({ id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?' })
const view = (second: object = q2) => examView([q1, second])
const done = { id: 't1', kind: 'tip', message: 'the token only grows', text: REPLY, status: 'done', error: null }

function renderExam() {
  return renderWithProviders(<Routes>
    <Route path="/exam/:owner/:name/:pr" element={<ExamPage />} />
  </Routes>, { route: '/exam/jesdi/general-skills/240' })
}
const serve = (body: JsonBodyType) => server.use(http.get(URL_PATH, () => HttpResponse.json(body)))
const questionOf = (prompt: string) => screen.getByText(prompt).closest('li') as HTMLElement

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

describe('exam page turns', () => {
  it('streams a tip chunk by chunk into its question, then counts it', async () => {
    let current: object = view()
    server.use(http.get(URL_PATH, () => HttpResponse.json(current)))
    const bodies: unknown[] = []
    const events = sse()
    server.use(
      http.post(`${URL_PATH}/turns`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: 't1' }, { status: 202 })
      }),
      http.get(`${URL_PATH}/turns/t1/stream`, () => events.response()),
    )
    renderExam()
    await screen.findByText(q2.prompt)
    await userEvent.type(within(questionOf(q2.prompt)).getByRole('textbox'), 'the token only grows')
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 0 \/ 3$/i }))
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'tip', question: 'q2', message: 'the token only grows' }]))
    events.send({ delta: 'Part one. ' })
    expect(await within(questionOf(q2.prompt)).findByText(/Part one\./)).toBeInTheDocument()
    expect(within(questionOf(q2.prompt)).queryByText(/Part two/)).not.toBeInTheDocument()
    events.send({ delta: 'Part two.' })
    current = view({ ...q2, tips: 1, tips_left: 2, assisted: true, thread: [done] })
    events.send({ status: 'done' })
    events.end()
    expect(await within(questionOf(q2.prompt)).findByText(REPLY)).toBeInTheDocument()
    expect(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 1 \/ 3$/i })).toBeInTheDocument()
  })

  it('sends a message from the question thread and shows the reply under that question only', async () => {
    serve(view())
    const bodies: unknown[] = []
    const events = sse()
    server.use(
      http.post(`${URL_PATH}/turns`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: 't2' }, { status: 202 })
      }),
      http.get(`${URL_PATH}/turns/t2/stream`, () => events.response()),
    )
    renderExam()
    await screen.findByText(q2.prompt)
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^ask$/i }))
    await userEvent.type(within(questionOf(q2.prompt)).getByRole('textbox', { name: /message/i }), 'is the base SHA enough?')
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^send$/i }))
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'question', question: 'q2', message: 'is the base SHA enough?' }]))
    events.send({ delta: 'Part one. ' })
    expect(await within(questionOf(q2.prompt)).findByText(/Part one\./)).toBeInTheDocument()
    expect(within(questionOf(q1.prompt)).queryByText(/Part one\./)).not.toBeInTheDocument()
    events.end()
  })

  it('shows the thread of a reloaded exam inline under its own question', async () => {
    serve(view({ ...q2, tips: 1, tips_left: 2, assisted: true, thread: [done] }))
    renderExam()
    await screen.findByText(q2.prompt)
    expect(await within(questionOf(q2.prompt)).findByText(REPLY)).toBeInTheDocument()
    expect(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 1 \/ 3$/i })).toBeInTheDocument()
    expect(within(questionOf(q1.prompt)).queryByText(REPLY)).not.toBeInTheDocument()
  })

  it.each([
    [429, 'unavailable: usage limit'],
    [422, 'PR too large for chat'],
  ])('shows the host refusal %i in the question and runs no stream', async (status, detail) => {
    serve(view())
    let streams = 0
    server.use(
      http.post(`${URL_PATH}/turns`, () => HttpResponse.json({ detail }, { status })),
      http.get(`${URL_PATH}/turns/:id/stream`, () => { streams += 1; return new HttpResponse(null) }),
    )
    renderExam()
    await screen.findByText(q2.prompt)
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 0 \/ 3$/i }))
    expect(await within(questionOf(q2.prompt)).findByText(detail)).toBeInTheDocument()
    expect(streams).toBe(0)
    expect(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 0 \/ 3$/i })).toBeInTheDocument()
  })

  it('shows the error of a stream that fails, with a retry that asks again', async () => {
    serve(view())
    const bodies: unknown[] = []
    const events = sse()
    server.use(
      http.post(`${URL_PATH}/turns`, async ({ request }) => {
        bodies.push(await request.json())
        return HttpResponse.json({ id: `t${bodies.length}` }, { status: 202 })
      }),
      http.get(`${URL_PATH}/turns/t1/stream`, () => events.response()),
    )
    renderExam()
    await screen.findByText(q2.prompt)
    await userEvent.type(within(questionOf(q2.prompt)).getByRole('textbox'), 'draft')
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 0 \/ 3$/i }))
    events.send({ delta: 'Part one. ' })
    events.send({ status: 'failed', error: 'the model stopped: exit 3' })
    events.end()
    expect(await within(questionOf(q2.prompt)).findByText(/the model stopped: exit 3/)).toBeInTheDocument()
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^retry$/i }))
    await waitFor(() => expect(bodies).toHaveLength(2))
    expect(bodies[1]).toEqual(bodies[0])
  })

  it('shows a turn the console restart failed, with its error and a retry', async () => {
    const failed = { id: 't1', kind: 'tip', message: 'the token only grows', text: 'Part', status: 'failed', error: 'console restarted' }
    serve(view({ ...q2, tips: 0, assisted: false, thread: [failed] }))
    const bodies: unknown[] = []
    server.use(http.post(`${URL_PATH}/turns`, async ({ request }) => {
      bodies.push(await request.json())
      return HttpResponse.json({ detail: 'unavailable: usage limit' }, { status: 429 })
    }))
    renderExam()
    await screen.findByText(q2.prompt)
    expect(await within(questionOf(q2.prompt)).findByText(/console restarted/)).toBeInTheDocument()
    expect(within(questionOf(q2.prompt)).getByRole('button', { name: /^tip 0 \/ 3$/i })).toBeInTheDocument()
    await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: /^retry$/i }))
    await waitFor(() => expect(bodies).toEqual([{ attempt: 1, head_sha: SHA, kind: 'tip', question: 'q2', message: 'the token only grows' }]))
  })

  it('shows the code of a reply, fenced or a bare diff, in the monospace font, and its prose in the body font', async () => {
    const reply = 'Look here:\n```diff\n@@ -1 +1 @@\n+recheck_base(sha)\n```\nThen compare.\n\n+assert owner == me'
    serve(view({ ...q2, tips: 1, tips_left: 2, assisted: true, thread: [{ ...done, text: reply }] }))
    renderExam()
    const q = within(await screen.findByText(q2.prompt).then(() => questionOf(q2.prompt)))
    expect(q.getByText(/recheck_base\(sha\)/)).toHaveClass('font-mono', 'whitespace-pre-wrap')
    expect(q.getByText('+assert owner == me')).toHaveClass('font-mono')
    expect(q.getByText('Look here:')).not.toHaveClass('font-mono')
    expect(q.getByText(/Then compare\./)).not.toHaveClass('font-mono')
  })

  it('shows a bare hunk with context lines in the monospace font, and an indented line of prose in the body font', async () => {
    const reply = '@@ -40,2 +40,3 @@ def merge(pr):\n     lease = take_lease(pr)\n+    recheck_base(pr.base_sha)\n     push(pr)\n\n  only indented prose'
    serve(view({ ...q2, tips: 1, tips_left: 2, assisted: true, thread: [{ ...done, text: reply }] }))
    renderExam()
    const q = within(await screen.findByText(q2.prompt).then(() => questionOf(q2.prompt)))
    expect(q.getByText(/recheck_base\(pr\.base_sha\)/)).toHaveClass('font-mono')
    expect(q.getByText(/only indented prose/)).not.toHaveClass('font-mono')
  })
})

type Turn = { id: string; kind: string; message: string; text: string; status: string; error: string | null }
type Place = {
  kind: string
  /** The exam view with `thread` as this place's saved turns. */
  saved: (thread: Turn[], more?: object) => object
  /** Opens this place's message box; what it returns finds the thread. */
  open: () => Promise<() => HTMLElement>
}
const PLACES: [string, Place][] = [
  ['a question thread', {
    kind: 'question',
    saved: (thread, more) => ({ ...view({ ...q2, thread }), ...more }),
    open: async () => {
      await screen.findByText(q2.prompt)
      await userEvent.click(within(questionOf(q2.prompt)).getByRole('button', { name: 'Ask' }))
      return () => questionOf(q2.prompt)
    },
  }],
  ['the general chat', {
    kind: 'general',
    saved: (thread, more) => ({ ...view(), exam: openExam([q1, q2], { general: thread }), ...more }),
    open: async () => {
      await userEvent.click(await screen.findByRole('button', { name: 'Chat' }))
      return () => screen.getByRole('complementary', { name: 'General chat' })
    },
  }],
]
const FAILURES: [string, () => Response][] = [
  ['a 500', () => HttpResponse.json({ detail: 'state unreadable' }, { status: 500 })],
  ['a network error', () => HttpResponse.error()],
]
const failing = FAILURES[0]![1]
const MESSAGES = ['first message', 'second message']
const REPLIES = ['The first reply.', 'The second reply.']

/** The page with one thread in use, its reads answered by `api.respond`, and turns t1 and t2 to start in order. */
async function chatting({ kind, saved, open }: Place) {
  const api = { respond: (): Response => HttpResponse.json(saved([])), reads: 0, streams: [] as string[] }
  const events = [sse(), sse()]
  let started = 0
  server.use(
    http.get(URL_PATH, () => { api.reads += 1; return api.respond() }),
    http.post(`${URL_PATH}/turns`, () => HttpResponse.json({ id: `t${++started}` }, { status: 202 })),
    http.get(`${URL_PATH}/turns/:id/stream`, ({ params }) => {
      api.streams.push(String(params.id))
      return events[Number(String(params.id).slice(1)) - 1]!.response()
    }),
  )
  renderExam()
  const thread = await open()
  const box = () => within(thread()).getByRole('textbox', { name: /^message (about|to)/i })
  const sendButton = () => within(thread()).getByRole('button', { name: 'Send' })
  return {
    api, thread, box, sendButton,
    turn: (n: number, status = 'done'): Turn =>
      ({ id: `t${n + 1}`, kind, message: MESSAGES[n]!, text: status === 'done' ? REPLIES[n]! : '', status, error: null }),
    serveSaved: (thread: Turn[], more?: object) => { api.respond = () => HttpResponse.json(saved(thread, more) as JsonBodyType) },
    send: async (n: number) => {
      await userEvent.type(box(), MESSAGES[n]!)
      await userEvent.click(sendButton())
      events[n]!.send({ delta: REPLIES[n]! })
      await within(thread()).findByText(REPLIES[n]!)
    },
    finish: (n: number) => { events[n]!.send({ status: 'done' }); events[n]!.end() },
    /** Every message and reply of the thread, in order. */
    shown: () => [...thread().querySelectorAll('p')].map((p) => p.textContent).filter((t) => [...MESSAGES, ...REPLIES].includes(t!)),
    /** Each message of the turns, then its reply: what `shown` is when each shows once. */
    once: (...turns: number[]) => turns.flatMap((n) => [MESSAGES[n], REPLIES[n]]),
  }
}
/** A background refresh: the tab is shown again. */
const refresh = () => act(() => { document.dispatchEvent(new Event('visibilitychange', { bubbles: true })) })
const refreshFailed = () => screen.findByText(/couldn't refresh/i)
const refreshed = () => waitFor(() => expect(screen.queryByText(/couldn't refresh/i)).not.toBeInTheDocument())

describe.each(PLACES)('exam page finished reply in %s', (_, place) => {
  it.each(FAILURES)('stays, once, while refreshes get %s, then the saved one replaces it with no gap', async (_, failure) => {
    const chat = await chatting(place)
    await chat.send(0)
    chat.api.respond = failure
    chat.finish(0)
    await refreshFailed()
    await userEvent.type(chat.box(), 'next')
    await waitFor(() => expect(chat.sendButton()).toBeEnabled())
    expect(chat.shown()).toEqual(chat.once(0))
    const reads = chat.api.reads
    refresh()
    await waitFor(() => expect(chat.api.reads).toBe(reads + 1))
    await act(() => new Promise((r) => setTimeout(r, 50)))
    expect(chat.shown()).toEqual(chat.once(0))

    const commits: unknown[] = []
    const observer = new MutationObserver(() => commits.push(chat.shown()))
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    chat.serveSaved([chat.turn(0)])
    refresh()
    await refreshed()
    await act(() => new Promise((r) => setTimeout(r, 50)))
    observer.disconnect()
    expect(commits.length).toBeGreaterThan(0)
    commits.forEach((shown) => expect(shown).toEqual(chat.once(0)))

    chat.serveSaved([{ ...chat.turn(0), text: 'The reply as saved.' }])   // what shows now is the saved copy
    refresh()
    expect(await within(chat.thread()).findByText('The reply as saved.')).toBeInTheDocument()
    expect(chat.shown()).toEqual([MESSAGES[0]])
    expect(chat.box()).toHaveValue('next')
  })

  it('stays while a second turn streams, and both stay when the refresh after that one fails too', async () => {
    const chat = await chatting(place)
    await chat.send(0)
    chat.api.respond = failing
    chat.finish(0)
    await refreshFailed()
    await chat.send(1)
    expect(chat.shown()).toEqual(chat.once(0, 1))
    await userEvent.type(chat.box(), 'third')
    expect(chat.sendButton()).toBeDisabled()   // the second turn runs
    chat.finish(1)
    await waitFor(() => expect(chat.sendButton()).toBeEnabled())
    expect(chat.shown()).toEqual(chat.once(0, 1))
    expect(chat.api.streams).toEqual(['t1', 't2'])
    chat.serveSaved([chat.turn(0), chat.turn(1)])
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await refreshed()
    expect(chat.shown()).toEqual(chat.once(0, 1))
  })

  it('shows once, and leaves the thread free, when the last good view still has its turn running', async () => {
    const chat = await chatting(place)
    await chat.send(0)
    chat.serveSaved([chat.turn(0, 'running')])
    refresh()
    await waitFor(() => expect(chat.api.reads).toBe(2))
    await act(() => new Promise((r) => setTimeout(r, 50)))
    expect(chat.shown()).toEqual(chat.once(0))
    await userEvent.type(chat.box(), 'x')
    expect(chat.sendButton()).toBeDisabled()   // it does run
    await userEvent.clear(chat.box())
    chat.api.respond = failing
    chat.finish(0)
    await refreshFailed()
    await userEvent.type(chat.box(), 'x')
    await waitFor(() => expect(chat.sendButton()).toBeEnabled())
    expect(chat.shown()).toEqual(chat.once(0))
    await userEvent.clear(chat.box())

    await chat.send(1)
    expect(chat.shown()).toEqual(chat.once(0, 1))
    chat.finish(1)
    await userEvent.type(chat.box(), 'x')
    await waitFor(() => expect(chat.sendButton()).toBeEnabled())
    expect(chat.shown()).toEqual(chat.once(0, 1))
    expect(chat.api.streams).toEqual(['t1', 't2'])   // neither stream is followed again
    chat.serveSaved([chat.turn(0), chat.turn(1)])
    refresh()
    await refreshed()
    expect(chat.shown()).toEqual(chat.once(0, 1))
  })

  it.each([
    ['without its turn', false],
    ['with its turn running', true],
  ])('stays, and leaves the thread free, when a view from before it finished arrives %s', async (_, running) => {
    const chat = await chatting(place)
    const old = place.saved(running ? [chat.turn(0, 'running')] : [], { bypassed: 'q1' })
    server.use(http.post(`${URL_PATH}/bypass`, () => HttpResponse.json(old as JsonBodyType)))
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    await chat.send(0)
    chat.api.respond = failing
    chat.finish(0)
    await refreshFailed()
    await userEvent.click(within(questionOf(q1.prompt)).getByRole('button', { name: 'Bypass' }))
    confirm.mockRestore()
    await within(questionOf(q1.prompt)).findByRole('button', { name: 'Undo bypass' })
    await userEvent.type(chat.box(), 'next')
    await waitFor(() => expect(chat.sendButton()).toBeEnabled())
    expect(chat.shown()).toEqual(chat.once(0))
    expect(chat.api.streams).toEqual(['t1'])
  })

  it('does not come back, once saved, in a restarted exam that no longer has it', async () => {
    const chat = await chatting(place)
    await chat.send(0)
    chat.serveSaved([chat.turn(0)])
    chat.finish(0)
    await userEvent.type(chat.box(), 'next')
    await waitFor(() => expect(chat.sendButton()).toBeEnabled())
    expect(chat.shown()).toEqual(chat.once(0))
    chat.serveSaved([])
    refresh()
    await waitFor(() => expect(chat.shown()).toEqual([]))
  })

  it('does not move to the exam of a new head', async () => {
    const chat = await chatting(place)
    await chat.send(0)
    chat.api.respond = failing
    chat.finish(0)
    await refreshFailed()
    expect(chat.shown()).toEqual(chat.once(0))
    chat.serveSaved([], { head_sha: 'b'.repeat(40) })
    refresh()
    await refreshed()
    expect(chat.shown()).toEqual([])
  })
})
