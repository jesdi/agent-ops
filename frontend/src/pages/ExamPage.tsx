import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { useParams } from 'react-router'
import { api, isStatus, type ExamAttempt, type ExamQuestion, type ExamResult, type ExamState, type ExamView } from '../lib/api'
import { queryKeys } from '../hooks/queryKeys'
import { useExam } from '../hooks/useResources'
import {
  answerTo, checkDraft, deleteDraft, examIdentity, hasAnswers, identityKey, isAnswer, isSubmitted, sameExam, saveDraft, validAnswers,
  type Answers, type Draft, type ExamIdentity, type StoredDraft,
} from '../lib/examDraft'
import { chip } from '../lib/tone'
import { CODE, ExamThread, GeneralChat, QuoteContext, type ChatTarget, type GeneralThread, type Quote } from '../components/ExamThread'

type Bypassing = { bypassed: string | null; toggle: (question: string) => void }

type ExamResultQuestion = ExamResult['questions'][number]

type Help = ExamResultQuestion['help']

/** The chat target of attempt `attempt` of the exam. */
function chatTarget(data: ExamView, attempt: number): ChatTarget {
  const [owner = '', name = ''] = data.repo.split('/')
  return { owner, name, pr: String(data.pr), attempt, head_sha: data.head_sha ?? '' }
}

/** Marks an element whose selected text quotes that question of that attempt into its thread. */
const quotes = (attempt: number, question: string) => ({ 'data-quote-attempt': attempt, 'data-quote-question': question })

/** The help a question had, as a badge: assisted, or bypassed. */
function HelpBadge({ help }: { help: Help | undefined }) {
  return help ? <span className={help === 'bypassed' ? chip.parked : chip.waiting}>{help}</span> : null
}

/** A question's prompt, as the title of its item, with the help it had; a badge that wraps starts its own line flush left. */
function Prompt({ q, help, id }: { q: ExamQuestion; help: Help | undefined; id?: string }) {
  return <p id={id} className="flex flex-wrap items-baseline gap-x-2 gap-y-1 font-medium"><span>{q.prompt}</span><HelpBadge help={help} /></p>
}

/** An open question: its answer, its actions (Tip, Ask, Bypass) in one row, and its thread. */
function Question({ q, value, onChange, bypassing, chat, tipCap, chats }: {
  q: ExamQuestion; value: number | string | undefined; onChange: (v: number | string) => void; bypassing: Bypassing
  chat: ChatTarget; tipCap: number; chats: boolean
}) {
  const promptId = `prompt-${q.id}`
  const bypassed = bypassing.bypassed === q.id
  const draft = typeof value === 'string' ? value : ''
  return (
    <li className="space-y-2" {...quotes(chat.attempt, q.id)}>
      <Prompt id={promptId} q={q} help={bypassed ? 'bypassed' : openHelp(q)} />
      <Answer q={q} promptId={promptId} value={value} draft={draft} onChange={onChange} />
      <ExamThread q={q} draft={draft} target={chat} tipCap={tipCap} chat={chats}>
        <BypassButton bypassed={bypassed} onToggle={() => bypassing.toggle(q.id)} />
      </ExamThread>
    </li>
  )
}

/** The help an unsubmitted question has had so far. */
const openHelp = (q: ExamQuestion): Help => (q.assisted ? 'assisted' : null)

function Answer({ q, promptId, value, draft, onChange }: {
  q: ExamQuestion; promptId: string; value: number | string | undefined; draft: string; onChange: (v: number | string) => void
}) {
  if (q.type !== 'choice') {
    return (
      <textarea aria-labelledby={promptId} rows={4} value={draft} onChange={(e) => onChange(e.target.value)}
        className="w-full rounded border border-ink-muted bg-transparent p-2" />
    )
  }
  return (
    <div role="radiogroup" aria-labelledby={promptId} className="space-y-1">
      {(q.options ?? []).map((option, i) => (
        <label key={option} className="flex items-center gap-2 py-1">
          <input type="radio" name={q.id} checked={value === i} onChange={() => onChange(i)} />
          {option}
        </label>
      ))}
    </div>
  )
}

function BypassButton({ bypassed, onToggle }: { bypassed: boolean; onToggle: () => void }) {
  return (
    <button type="button" onClick={onToggle} className="rounded border px-2 py-1 text-sm">
      {bypassed ? 'Undo bypass' : 'Bypass'}
    </button>
  )
}

/** A graded question's explanation, the grader's feedback under it, and its hunk: each only where the result has it. */
function Explained({ r }: { r: ExamResultQuestion }) {
  return (
    <>
      {r.explanation && <p>{r.explanation}</p>}
      {r.feedback && <p className="text-sm">{r.feedback}</p>}
      {r.hunk && <pre className={CODE}>{r.hunk}</pre>}
    </>
  )
}

/** The score line of a graded attempt: the verdict, the points, and the bypassed questions left out of them. */
function scoreLine(result: ExamResult) {
  const bypassed = result.questions.filter((m) => m.help === 'bypassed').map((m) => m.concept)
  const note = bypassed.length ? [`bypassed: ${bypassed.join(', ')}`] : []
  return [result.passed ? 'Passed' : 'Failed', `Score ${result.score} / ${result.max}`, ...note].join(' · ')
}

/** A submitted attempt: each question with its outcome line (its points once graded) and its explanation, then its thread. */
function AttemptReview({ data, kept }: { data: ExamView; kept: ExamAttempt }) {
  const results = new Map((kept.result?.questions ?? []).map((r) => [r.id, r]))
  const chat = chatTarget(data, kept.attempt)
  return (
    <section className="space-y-3">
      <h2 className="font-medium">Attempt {kept.attempt}{kept.result && ` · ${scoreLine(kept.result)}`}</h2>
      <ol className="space-y-6">
        {kept.questions.map((q) => (
          <KeptQuestion key={q.id} q={q} r={results.get(q.id)} chat={chat} tipCap={data.tip_cap} chats={kept.chat} />
        ))}
      </ol>
    </section>
  )
}

/** A submitted question: its help (the flags sealed at submit once graded), its points, its explanation, and its thread. */
function KeptQuestion({ q, r, chat, tipCap, chats }: {
  q: ExamQuestion; r: ExamResultQuestion | undefined; chat: ChatTarget; tipCap: number; chats: boolean
}) {
  return (
    <li className="space-y-2" {...quotes(chat.attempt, q.id)}>
      <Prompt q={q} help={r ? r.help : openHelp(q)} />
      {r && <Outcome r={r} />}
      <ExamThread q={q} draft="" target={chat} tipCap={tipCap} chat={chats} />
    </li>
  )
}

/** A graded question's points (none for a bypassed one), then its explanation. */
function Outcome({ r }: { r: ExamResultQuestion }) {
  return (
    <>
      {r.points != null && <p className="text-sm text-ink-muted">{r.points} / 1</p>}
      <Explained r={r} />
    </>
  )
}

/** Every submitted attempt of this head, oldest first. */
function Attempts({ data }: { data: ExamView }) {
  return data.attempts.map((a) => <AttemptReview key={a.attempt} data={data} kept={a} />)
}

function isAnswered(questions: ExamQuestion[], answers: Answers, bypassed: string | null) {
  return questions.every((q) => q.id === bypassed || isAnswer(answerTo(answers, q.id)))
}

type OpenExam = NonNullable<ExamView['exam']>

/** What became of unsent answers: the open exam took the place of one that had some, or its own came from a stored draft. */
type AnswersNotice = 'replaced' | 'restored' | null

/** The open exam's unsent answers. */
type Unsent = {
  answers: Answers; notice: AnswersNotice; onAnswer: (question: string, answer: number | string) => void; clear: () => void
}

/** The unsent answers to the exam that was open last. */
type Held = Draft & { notice: AnswersNotice }

/** What the page holds after it reads `data`. Submitted answers are no longer unsent. Otherwise it keeps what it has until a
 *  different exam is open, as the same one may open again. */
function heldAfter(before: Held | null, data: ExamView): Held | null {
  const held = before && !isSubmitted(before.exam, data) ? before : null
  return data.exam ? heldFor(held, examIdentity(data, data.exam)) : held
}

/** `held` if it is for `exam`, the one now open; otherwise no answers. */
function heldFor(held: Held | null, exam: ExamIdentity): Held {
  if (held && sameExam(held.exam, exam)) return held
  return { exam, answers: {}, notice: held && hasAnswers(held.answers) ? 'replaced' : null }
}

/** What the page holds for `exam`, the first one open in this visit, when `draft` is stored. */
function heldFrom(draft: StoredDraft, exam: ExamIdentity): Held {
  if (!sameExam(draft.exam, exam)) return { exam, answers: {}, notice: 'replaced' }
  const answers = validAnswers(draft)
  return { exam, answers, notice: hasAnswers(answers) ? 'restored' : null }
}

/** Checks the stored draft, a second copy of the answers, after each read (`readAt`), whether or not an exam is open: another
 *  tab can change it between two reads of the same view. The first read of an open exam also restores it, before the page
 *  is painted. */
function useStoredDraft(held: Held | null, setHeld: (held: Held) => void, data: ExamView | undefined, readAt: number) {
  const opened = useRef(false)
  const check = useEffectEvent(() => {
    const page = data?.exam ? held : null
    const draft = data && checkDraft(data, page)
    if (!page) return
    if (draft && !opened.current) setHeld(heldFrom(draft, page.exam))
    opened.current = true
  })
  useLayoutEffect(() => check(), [data, readAt])
}

/** The unsent answers of this visit, which belong to one exam. Each view this visit reads (`data`, none until its first) is
 *  checked once, in the render that first has it, so no form shows another exam's answers. Each change is saved at once. */
function useUnsent(data: ExamView | undefined, readAt: number): Unsent {
  const [held, setHeld] = useState<Held | null>(null)
  const [checked, setChecked] = useState<ExamView>()
  if (data && data !== checked) {
    setChecked(data)
    setHeld(heldAfter(held, data))
  }
  useStoredDraft(held, setHeld, data, readAt)
  const { answers, notice }: Omit<Held, 'exam'> = held ?? { answers: {}, notice: null }
  const change = (to: Partial<Held>) => {
    if (!held) return
    setHeld({ ...held, ...to })
    saveDraft({ ...held, ...to })
  }
  return {
    answers, notice,
    onAnswer: (question, answer) => change({ answers: { ...answers, [question]: answer } }),
    clear: () => change({ answers: {}, notice: null }),
  }
}

function AttemptForm({ data, exam, unsent: { answers, onAnswer }, onSubmit, pending, bypassing }: {
  data: ExamView; exam: OpenExam; unsent: Unsent; onSubmit: (a: Answers) => void; pending: boolean; bypassing: Bypassing
}) {
  const chat = chatTarget(data, data.attempt)
  const ready = isAnswered(exam.questions, answers, data.bypassed) && !pending
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (ready) onSubmit(Object.fromEntries(Object.entries(answers).filter(([id]) => id !== data.bypassed))) }} className="space-y-4">
      <ol className="space-y-6">
        {exam.questions.map((q) => (
          <Question key={q.id} q={q} bypassing={bypassing} chat={chat} tipCap={data.tip_cap} chats={exam.chat}
            value={answerTo(answers, q.id)} onChange={(v) => onAnswer(q.id, v)} />
        ))}
      </ol>
      <button type="submit" disabled={!ready} className="rounded border px-4 py-2 disabled:opacity-50">Submit answers</button>
    </form>
  )
}

type Answering = { changed: boolean; error: string | null; pending: boolean; submit: (a: Answers) => void; bypassing: Bypassing }

/** Shows the exam as the 202 returns it. A read that started before that can be older, so it is dropped, and a new one takes
 *  its place: it can be the first one of a newer visit, which waits for it. */
async function showAccepted(queryClient: QueryClient, key: QueryKey, accepted: ExamView) {
  const reading = queryClient.getQueryState(key)?.fetchStatus !== 'idle'
  await queryClient.cancelQueries({ queryKey: key })   // a read too far along to be cancelled sets its view before this ends
  queryClient.setQueryData<ExamView>(key, accepted)
  if (reading) void queryClient.invalidateQueries({ queryKey: key })
}

/** Submits the open attempt: the answer is the exam as it now reads, grading. A 409 means the exam changed, so it is reloaded. */
function useAnswerExam(owner: string, name: string, pr: string, data: ExamView | undefined): Answering {
  const queryClient = useQueryClient()
  const [changed, setChanged] = useState(false)
  const key = queryKeys.exam(owner, name, pr)
  const submit = useMutation({
    mutationFn: ({ exam: { attempt, head_sha }, answers }: Draft) => api.answerExam(owner, name, pr, { attempt, head_sha, answers }),
    onMutate: () => setChanged(false),
    onSuccess: (r, sent) => {
      deleteDraft(sent.exam)   // the exam that was sent: another one can be open by now
      return showAccepted(queryClient, key, r)
    },
    onError: (e) => {
      if (isStatus(e, 409)) {
        setChanged(true)
        void queryClient.invalidateQueries({ queryKey: key })
      }
    },
  })
  const bypass = useMutation({
    mutationFn: ({ on, question }: { on: boolean; question: string }) =>
      api.bypassExam(owner, name, pr, on, { attempt: data!.attempt, head_sha: data!.head_sha!, question }),
    onMutate: () => setChanged(false),
    onSuccess: (r) => queryClient.setQueryData<ExamView>(key, r),
    onError: () => { setChanged(true); void queryClient.invalidateQueries({ queryKey: key }) },   // refused: the exam moved on, so reload it
  })
  const error = submit.isError && !changed ? submit.error.message : null
  const toggle = (question: string) => {
    const on = data!.bypassed !== question
    if (!on || window.confirm('Bypass this question? It will not count toward your score.')) bypass.mutate({ on, question })
  }
  return {
    changed, error, pending: submit.isPending, submit: (answers) => submit.mutate({ exam: examIdentity(data!, data!.exam!), answers }),
    bypassing: { bypassed: data?.bypassed ?? null, toggle },
  }
}

type ViewProps = { data: ExamView; answer: Answering; unsent: Unsent }

/** The last refresh of the exam: whether it failed, so the page can be out of date, and how to try again. */
type Refresh = { failed: boolean; again: () => void }

function GeneratingView({ data }: ViewProps) {
  return <><p>Generating the exam…</p><Attempts data={data} /></>
}

/** The submitted attempt's questions stay open to chat while it is graded, but take no tip. */
function GradingView({ data }: ViewProps) {
  return <><p>Grading your answers…</p><Attempts data={data} /></>
}

function ErrorView({ data }: ViewProps) {
  return <p className="text-failed-fg">{data.detail}</p>
}

function PassedView({ data }: ViewProps) {
  return (
    <>
      {!data.debt && <p>The exam status is posted as success.</p>}
      {/* a passing attempt can still hold partial answers, with the grader's feedback */}
      <Attempts data={data} />
    </>
  )
}

function OpenView({ data, answer, unsent }: ViewProps) {
  return (
    <>
      <Attempts data={data} />
      {data.exam && (
        <AttemptForm key={identityKey(examIdentity(data, data.exam))} data={data} exam={data.exam} unsent={unsent}
          pending={answer.pending} onSubmit={answer.submit} bypassing={answer.bypassing} />
      )}
    </>
  )
}

// what each exam state shows below the notices; any other state shows nothing more
const STATE_VIEWS: Partial<Record<ExamState, (props: ViewProps) => ReactNode>> = {
  generating: GeneratingView, grading: GradingView, error: ErrorView, passed: PassedView, open: OpenView,
}

function RefreshFailed({ open, again }: { open: boolean; again: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="status">Couldn't refresh.{open && ' Your answers are still here.'}</p>
      <button type="button" onClick={again} className="rounded border px-2 py-1 text-sm">Try again</button>
    </div>
  )
}

function DraftRestored({ clear }: { clear: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="status">Draft restored from this browser</p>
      <button type="button" onClick={clear} className="rounded border px-2 py-1 text-sm">Clear</button>
    </div>
  )
}

/** What became of unsent answers, while the exam is open. */
function UnsentNotice({ open, unsent: { notice, clear } }: { open: boolean; unsent: Unsent }) {
  if (!open) return null
  if (notice === 'restored') return <DraftRestored clear={clear} />
  return notice && <p role="status">This is a new exam. Your earlier answers weren't carried over.</p>
}

function Notices({ data: { debt, state }, answer, unsent, refresh }: ViewProps & { refresh: Refresh }) {
  return (
    <>
      {refresh.failed && <RefreshFailed open={state === 'open'} again={refresh.again} />}
      <UnsentNotice open={state === 'open'} unsent={unsent} />
      {debt && <p className="font-medium">Debt exam</p>}
      {answer.changed && !refresh.failed && <p role="alert">The exam has changed; it was reloaded.</p>}
      {answer.error && <p role="alert" className="text-failed-fg">{answer.error}</p>}
    </>
  )
}

/** Each attempt's general chat the page shows, oldest first: those that take a message now, and those that have one. */
function generalChats(data: ExamView): GeneralThread[] {
  const all = [...data.attempts, ...(data.exam ? [{ ...data.exam, attempt: data.attempt }] : [])]
  return all.filter((a) => a.chat || a.general.length > 0)
    .map((a) => ({ target: chatTarget(data, a.attempt), thread: a.general, chat: a.chat }))
}

/** The quote of the operator's last selection: inside a question or its result it is for that question's thread, elsewhere on
 *  the page for the general chat of `attempt`. A selection inside a text box or the general chat quotes nothing. */
function selectedQuote(attempt: number): Quote | null {
  const selection = document.getSelection()
  const text = selection?.toString().trim()
  const at = selectedElement(selection?.anchorNode)
  if (!text || !at || at.closest('textarea, input, [data-chat]')) return null
  return quoteIn(at.closest<HTMLElement>('[data-quote-question]'), attempt, text)
}

/** A quote for the question `holder` marks, or for the general chat of `attempt` when none does. */
const quoteIn = (holder: HTMLElement | null, attempt: number, text: string): Quote =>
  holder ? { attempt: Number(holder.dataset.quoteAttempt), question: holder.dataset.quoteQuestion!, text } : { attempt, question: null, text }

const selectedElement = (node: Node | null | undefined) => (node instanceof Element ? node : node?.parentElement)

/** The page's last selection as a quote; one outside every question is for the general chat of `attempt`. */
function useSelectionQuote(attempt: number | undefined) {
  const [quote, setQuote] = useState<Quote | null>(null)
  useEffect(() => {
    if (attempt === undefined) return
    const onSelect = () => {
      const quote = selectedQuote(attempt)
      if (quote) setQuote(quote)
    }
    document.addEventListener('selectionchange', onSelect)
    return () => document.removeEventListener('selectionchange', onSelect)
  }, [attempt])
  return quote
}

function ExamBody({ data, answer, unsent, refresh }: ViewProps & { refresh: Refresh }) {
  const View = STATE_VIEWS[data.state]
  const chats = generalChats(data)
  const quote = useSelectionQuote(chats.findLast((c) => c.chat)?.target.attempt)
  const [chatOpen, setChatOpen] = useState(false)
  return (
    <QuoteContext.Provider value={quote}>
      {/* on a wide screen an open drawer takes its width from the page, so nothing hides behind it */}
      <div className={chatOpen ? 'md:pr-96' : undefined}>
        <main className="mx-auto w-full max-w-2xl space-y-4 p-4 pb-20">
          <h1 className="text-lg font-semibold">Exam for {data.repo} #{data.pr}</h1>
          <Notices data={data} answer={answer} unsent={unsent} refresh={refresh} />
          {View && <View data={data} answer={answer} unsent={unsent} />}
        </main>
      </div>
      {chats.length > 0 && <GeneralChat chats={chats} open={chatOpen} setOpen={setChatOpen} />}
    </QuoteContext.Provider>
  )
}

/** `last` is the exam as the page last read it: a debt exam is deleted once it is passed. */
function ExamError({ error, exam, last }: { error: Error; exam: string; last: ExamView | undefined }) {
  if (!isStatus(error, 404)) return <p className="p-4 text-failed-fg">exam unavailable: {error.message}</p>
  if (last?.debt) return <p className="p-4">The exam debt for {exam} is cleared. Its learning records are kept.</p>
  return <p className="p-4 text-failed-fg">There is no exam for {exam}.</p>
}

export function ExamPage() {
  const { owner = '', name = '', pr = '' } = useParams()
  return <ExamVisit key={`${owner}/${name}#${pr}`} owner={owner} name={name} pr={pr} />
}

/** One visit to one exam: it shows nothing an earlier visit read, except that a debt exam now gone was a debt. */
function ExamVisit({ owner, name, pr }: { owner: string; name: string; pr: string }) {
  const { exam, loaded } = useExam(owner, name, pr)
  const data = loaded ? exam.data : undefined
  const answer = useAnswerExam(owner, name, pr, exam.data)
  const unsent = useUnsent(data, exam.dataUpdatedAt)
  if (!loaded && exam.isError && exam.isFetchedAfterMount) {
    return <ExamError error={exam.error} exam={`${owner}/${name}#${pr}`} last={exam.data} />
  }
  if (!data) return <p className="p-4 text-ink-muted">loading exam…</p>
  return <ExamBody data={data} answer={answer} unsent={unsent} refresh={{ failed: exam.isError, again: () => void exam.refetch() }} />
}
