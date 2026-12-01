import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse, type JsonBodyType } from 'msw'
import { Link, Route, Routes } from 'react-router'
import { expect } from 'vitest'
import { ExamPage } from '../pages/ExamPage'
import { examView, question } from './exam'
import { server } from './msw-server'
import { renderWithProviders } from './render'

// The exam page with a made-up exam, its unsent answers and its stored draft, for the draft and submission tests.
export const URL_PATH = '/api/exam/jesdi/general-skills/240'
export const NEW_EXAM = "This is a new exam. Your earlier answers weren't carried over."

export const q1 = question({ id: 'q1', type: 'choice', prompt: 'Which SHA does the lease compare?', options: ['the head SHA', 'the base SHA', 'the merge SHA'] })
export const q2 = question({ id: 'q2', type: 'text', prompt: 'Why is the base SHA rechecked before merging?' })
export const open = examView([q1, q2])

/** The exam page, its reads answered with the last view served: first `first`, once it shows `shown`. */
export async function openExamPage(first = (): Response => HttpResponse.json(open), shown: string | RegExp = q1.prompt) {
  const api = { respond: first, reads: 0 }
  server.use(http.get(URL_PATH, () => { api.reads += 1; return api.respond() }))
  const { queryClient } = renderWithProviders(<>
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
  return { api, queryClient, refreshWith, refresh: (view: JsonBodyType) => refreshWith(() => HttpResponse.json(view)) }
}

export const answerBox = () => screen.getByRole('textbox', { name: q2.prompt })
export const askBox = () => screen.queryByRole('textbox', { name: 'Message about this question' })
export const submit = () => screen.getByRole('button', { name: 'Submit answers' })

export async function answerAll() {
  await userEvent.click(screen.getByRole('radio', { name: 'the merge SHA' }))
  await userEvent.type(answerBox(), 'Because main may have moved.')
}
export async function askUnsent() {
  await userEvent.click(screen.getAllByRole('button', { name: 'Ask' })[0]!)
  await userEvent.type(askBox()!, 'Is it the head?')
}
export function expectAnswers() {
  expect(screen.getByRole('radio', { name: 'the merge SHA' })).toBeChecked()
  expect(answerBox()).toHaveValue('Because main may have moved.')
  expect(submit()).toBeEnabled()
}
/** No answer is selected or typed, in any box on the page. */
export function expectEmpty() {
  screen.queryAllByRole('radio').forEach((radio) => expect(radio).not.toBeChecked())
  screen.queryAllByRole('textbox').forEach((box) => expect(box).toHaveValue(''))
  expect(submit()).toBeDisabled()
}
export const expectNotice = () => expect(screen.getByRole('status')).toHaveTextContent(NEW_EXAM)
export const expectNoNotice = () => expect(screen.queryByText(/new exam/i)).not.toBeInTheDocument()

export const KEY = 'agent-ops:exam-draft:v1:jesdi/general-skills#240'
export const RESTORED = 'Draft restored from this browser'
export const questions = [
  ['q1', 'choice', 'Which SHA does the lease compare?', ['the head SHA', 'the base SHA', 'the merge SHA']],
  ['q2', 'text', 'Why is the base SHA rechecked before merging?', null],
]
export const ANSWERS = { q1: 2, q2: 'Because main may have moved.' }

/** A draft of `open`, as stored, unless `more` says otherwise. */
export const draftOf = (answers: object, more: object = {}) => ({ attempt: 1, head_sha: 'a'.repeat(40), questions, answers, ...more })
export const store = (draft: object, key = KEY) => localStorage.setItem(key, JSON.stringify(draft))
export const stored = (key = KEY): unknown => JSON.parse(localStorage.getItem(key) ?? 'null')
export const clear = () => screen.getByRole('button', { name: 'Clear' })
export const expectNotRestored = () => {
  expect(screen.queryByText(RESTORED)).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Clear' })).not.toBeInTheDocument()
}
