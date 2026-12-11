import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type Ref, type RefCallback, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import { useIsMutating, useMutation, useQueryClient, type QueryClient, type QueryKey } from '@tanstack/react-query'
import { useParams } from 'react-router'
import { api, isStatus, type ExamAttempt, type ExamQuestion, type ExamResult, type ExamState, type ExamStats, type ExamView } from '../lib/api'
import { queryKeys } from '../hooks/queryKeys'
import { useExam } from '../hooks/useResources'
import {
  answerTo, attemptKey, deleteDraft, examIdentity, hasAnswers, identityKey, isAnswer, readDraft, sameExam, saveDraft, standingOf, validAnswers,
  type Answers, type Draft, type ExamIdentity, type Standing, type StoredDraft,
} from '../lib/examDraft'
import { chip } from '../lib/tone'
import { ACTION, BusyButton, DISABLED, ExamThread, focusOnce, GeneralChat, QuoteContext, type ChatTarget, type GeneralThread, type Quote } from '../components/ExamThread'
import { Chevron } from '../components/Chevron'
import { Diff, ExamText } from '../components/ExamText'
import { LockedOptions, MARKS, Stars, Titled, Verdict } from '../components/ExamFeedback'

type Bypassing = { bypassed: string | null; toggle: (question: string) => void }

/** Checking a choice answer: it locks it, and the exam comes back with its verdict. */
type Checking = { check: (question: string, answer: number) => void; pending: boolean }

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

/** The id of a question's heading, and the start of its other ids: its attempt, as attempts can share question ids, and
 *  its number, as an id can hold any text. */
const headingId = (attempt: number, n: number) => `question-${attempt}-${n}`

const promptId = (heading: string) => `${heading}-prompt`

/** A submitted question's name; only screen readers get its attempt, as several can be on the page. */
function KeptName({ n, attempt }: { n: number; attempt: number }) {
  return <>Question {n}{' '}<span className="sr-only">of attempt {attempt}</span></>
}

const markOf = (points: number) => (points >= 1 ? MARKS.full : points > 0 ? MARKS.partial : MARKS.none)

/** A question's points, with their icon. */
function Mark({ points }: { points: number }) {
  const { look, icon } = markOf(points)
  return (
    <span className={`flex shrink-0 items-center gap-1 rounded px-2 text-[0.8125rem] leading-6 font-semibold ${look}`}>
      <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" className="size-3 shrink-0">{icon}</svg>
      {points} / 1
    </span>
  )
}

/** The points a question was graded with: none when it was bypassed, or when none were served. */
const pointsOf = (r: ExamResultQuestion | undefined) => (r?.help === 'bypassed' ? null : r?.points ?? null)

const Concept = ({ id }: { id: string }) => <span className="min-w-0 font-mono text-[0.8125rem] wrap-anywhere">{id}</span>

/** The top of a question: its heading, which its links go to and which describes its controls, its concept once graded (`r`),
 *  the help it had, and its points. A submitted one's heading (`h3`, or `h4` in a row) has a name of its own. Nothing links
 *  to a row's, and there it would take the focus, and in some browsers the click, from the row. */
function QuestionHead({ n, attempt, help, r, as: Heading = 'h2' }: {
  n: number; attempt: number; help: Help | undefined; r?: ExamResultQuestion; as?: 'h2' | 'h3' | 'h4'
}) {
  const points = pointsOf(r)
  return (
    <div className="flex min-w-0 grow items-start justify-between gap-3">
      <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <Heading id={headingId(attempt, n)} tabIndex={Heading === 'h4' ? undefined : -1} className="scroll-mt-6 text-sm font-semibold text-ink-muted">
          {Heading === 'h2' ? `Question ${n}` : <KeptName n={n} attempt={attempt} />}
        </Heading>{' '}
        {r && <><Concept id={r.concept} />{' '}</>}
        <HelpBadge help={help} />
      </div>{' '}
      {points !== null && <Mark points={points} />}
    </div>
  )
}

/** Question `n` of an attempt, as a card: its head, then its prompt. A submitted one is `kept`. */
function QuestionCard({ ref, q, n, attempt, help, r, kept = false, children }: {
  ref?: Ref<HTMLLIElement>; q: ExamQuestion; n: number; attempt: number; help: Help | undefined; r?: ExamResultQuestion; kept?: boolean; children: ReactNode
}) {
  const id = headingId(attempt, n)
  return (
    <li ref={ref} className="flex flex-col gap-4 wrap-anywhere rounded-lg border border-border bg-surface-raised p-4 @3xl:p-6" {...quotes(attempt, q.id)}>
      <QuestionHead n={n} attempt={attempt} help={help} r={r} as={kept ? 'h3' : 'h2'} />
      <ExamText id={promptId(id)} text={q.prompt} describedBy={id} className="font-medium" />
      {children}
    </li>
  )
}

/** An open question: its answer, its verdict once checked, its actions (Check, Tip, Ask, Bypass) in one row, and its
 *  thread. A checked question's answer is locked: it takes no tip and no bypass. */
function Question({ q, n, value, onChange, bypassing, checking, chat, tipCap, chats }: {
  q: ExamQuestion; n: number; value: number | string | undefined; onChange: (v: number | string) => void; bypassing: Bypassing
  checking: Checking; chat: ChatTarget; tipCap: number; chats: boolean
}) {
  const heading = headingId(chat.attempt, n)
  const bypassed = bypassing.bypassed === q.id
  const draft = typeof value === 'string' ? value : ''
  const verdict = useRef<HTMLDivElement>(null)
  return (
    <QuestionCard q={q} n={n} attempt={chat.attempt} help={bypassed ? 'bypassed' : openHelp(q)}>
      <Answer q={q} heading={heading} value={value} draft={draft} onChange={onChange} />
      <Verdict ref={verdict} checked={q.checked} heading={heading} />
      <ExamThread q={q} draft={draft} target={chat} tipCap={tipCap} chat={chats} describedBy={heading}
        lead={!bypassed && <CheckButton q={q} value={value} checking={checking} holder={verdict} heading={heading} />}>
        {!q.checked && <BypassButton bypassed={bypassed} describedBy={heading} onToggle={() => bypassing.toggle(q.id)} />}
      </ExamThread>
    </QuestionCard>
  )
}

/** Check, for a choice question not checked yet: once an option is picked, it locks it and asks for the verdict. */
function CheckButton({ q, value, checking, holder, heading }: {
  q: ExamQuestion; value: number | string | undefined; checking: Checking; holder: RefObject<HTMLElement | null>; heading: string
}) {
  if (q.type !== 'choice' || q.checked) return null
  return (
    <BusyButton holder={holder} type="button" aria-describedby={heading} disabled={typeof value !== 'number' || checking.pending}
      onClick={() => checking.check(q.id, value as number)} className={`${PRIMARY} ${DISABLED}`}>
      Check
    </BusyButton>
  )
}

/** The page's main buttons: Check, and Submit. */
const PRIMARY = 'min-h-11 rounded border border-ink bg-ink px-3 py-1.5 text-sm text-surface-raised'

/** The help an unsubmitted question has had so far. */
const openHelp = (q: ExamQuestion): Help => (q.assisted ? 'assisted' : null)

function Answer({ q, heading, value, draft, onChange }: {
  q: ExamQuestion; heading: string; value: number | string | undefined; draft: string; onChange: (v: number | string) => void
}) {
  if (q.type !== 'choice') {
    return (
      <textarea aria-labelledby={promptId(heading)} aria-describedby={heading} rows={4} value={draft} onChange={(e) => onChange(e.target.value)}
        className="block w-full rounded border border-ink-muted bg-transparent p-2" />
    )
  }
  if (q.checked) return <LockedOptions q={q} checked={q.checked} heading={heading} labelledBy={promptId(heading)} />
  return (
    <div role="radiogroup" aria-labelledby={promptId(heading)} aria-describedby={heading} className="space-y-2">
      {(q.options ?? []).map((option, i) => (
        <label key={option} className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-ink-muted px-3 py-2.5 hover:border-ink has-checked:border-ink has-checked:bg-surface has-checked:inset-ring has-checked:inset-ring-ink">
          <input type="radio" name={heading} checked={value === i} onChange={() => onChange(i)} className="mt-0.75 size-4.5 shrink-0 accent-ink" />
          <span className="min-w-0">{option}</span>
        </label>
      ))}
    </div>
  )
}

function BypassButton({ bypassed, describedBy, onToggle }: { bypassed: boolean; describedBy: string; onToggle: () => void }) {
  return (
    <button type="button" aria-describedby={describedBy} onClick={onToggle} className={ACTION}>
      {bypassed ? 'Undo bypass' : 'Bypass'}
    </button>
  )
}

/** A graded question's explanation, the grader's feedback under it, and its hunk: each only where the result has it.
 *  `heading` is the id of the question's heading. */
function Explained({ r, heading }: { r: ExamResultQuestion; heading: string }) {
  return (
    <>
      {r.explanation && <Titled title="Explanation" text={r.explanation} heading={heading} />}
      {r.feedback && <Titled title="Feedback" text={r.feedback} heading={heading} className="border-l-2 border-ink-muted pl-3 text-sm" />}
      {r.hunk && <Diff hunk={r.hunk} describedBy={heading} />}
    </>
  )
}

/** A submitted question of `chat.attempt`: its number, its result once graded, and its thread. */
type Kept = { q: ExamQuestion; n: number; r: ExamResultQuestion | undefined; chat: ChatTarget; tipCap: number; chats: boolean }

/** A question without points, such as a bypassed one, has neither full marks nor anything to review. */
const hasFullMarks = ({ r }: Kept) => (pointsOf(r) ?? 0) >= 1
const isToReview = ({ r }: Kept) => (pointsOf(r) ?? 1) < 1

/** The links to the questions under 1 point, each with its concept and points. */
function ToReview({ questions }: { questions: Kept[] }) {
  if (questions.length === 0) return null
  return (
    <div className="space-y-1.5">
      <h3 className="text-sm font-semibold">To review</h3>
      <ul>
        {questions.map(({ n, r, chat: { attempt } }) => (
          <li key={n} className="flex items-center justify-between gap-3 border-t">
            <div className="flex min-w-0 flex-wrap items-center gap-x-2">
              <a href={`#${headingId(attempt, n)}`} className="flex min-h-11 items-center rounded underline underline-offset-3">
                <span><KeptName n={n} attempt={attempt} /></span>
              </a>{' '}
              <Concept id={r!.concept} />
            </div>{' '}
            <Mark points={pointsOf(r)!} />
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The start of a graded attempt: the served verdict, its stars and XP, the score, the bypassed questions left out of it, and
 *  what to review. A pass is a banner in the colours of full marks. */
function Summary({ attempt, result, questions }: { attempt: number; result: ExamResult; questions: Kept[] }) {
  const bypassed = result.questions.filter((m) => m.help === 'bypassed').map((m) => m.concept)
  const note = bypassed.length ? [`bypassed: ${bypassed.join(', ')}`] : []
  return (
    <div className="space-y-3">
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 wrap-anywhere ${result.passed ? 'animate-pass-in rounded-lg bg-mark-full-bg px-4 py-3 text-mark-full-fg' : ''}`}>
        <h2 className="text-2xl font-semibold">{verdictOf(result)}</h2>
        <Stars stars={result.stars} passed={result.passed} />
        <p className="font-semibold">+{result.xp} XP</p>
        <p className="basis-full">{[`Attempt ${attempt}`, scoreOf(result), ...note].join(' · ')}</p>
      </div>
      {!result.passed && <p className="text-sm">To pass, you need at least 80% and every <em>why</em> question right.</p>}
      <ToReview questions={questions.filter(isToReview)} />
    </div>
  )
}

/** The result of a submitted attempt: none while it is graded, whatever is served. */
const resultOf = (data: ExamView, { attempt, result }: ExamAttempt) =>
  (data.state === 'grading' && attempt === data.attempt ? null : result)

/** A stage of the exam: a state of one attempt. */
const stageOf = ({ state, attempt }: ExamView) => `${state} ${attempt}`

/** Whether a row is open. It starts closed in each stage. This changes in the render that first has the stage, so nothing
 *  shows in between. */
function useRow(data: ExamView) {
  const stage = stageOf(data)
  const [open, setOpen] = useState(false)
  const [seen, setSeen] = useState(stage)
  if (stage !== seen) {
    setSeen(stage)
    setOpen(false)
  }
  return [open, () => setOpen(!open)] as const
}

const verdictOf = ({ passed }: ExamResult) => (passed ? 'Passed' : 'Failed')

const scoreOf = ({ score, max }: ExamResult) => `Score ${score} / ${max}`

/** The button that opens and closes an earlier attempt: it names no concept, and takes no selection. */
function AttemptRow({ ref, attempt, result, open, onToggle }: {
  ref: Ref<HTMLButtonElement>; attempt: number; result: ExamResult | null; open: boolean; onToggle: () => void
}) {
  return (
    <button ref={ref} type="button" aria-expanded={open} onClick={onToggle}
      className="flex min-h-12 w-full items-center gap-2 rounded-lg px-4 py-2.5 text-left select-none hover:bg-surface-raised">
      <Chevron expanded={open} />
      <span className="min-w-0 grow">{[`Attempt ${attempt}`, ...(result ? [verdictOf(result), scoreOf(result)] : [])].join(' · ')}</span>{' '}
      <span className="underline underline-offset-3">Review</span>
    </button>
  )
}

/** When something given to `focusable` is removed while focus is in it, calls `move` with it, once the page shows the change.
 *  This is for a parent that stays mounted: what is removed can't wait for what takes its place. */
function useRemovedFocus(move: (removed: HTMLElement) => void) {
  const removed = useRef<HTMLElement>(null)
  // this cleanup runs just before it is removed, so it can still have the focus; the effect runs once it is gone
  const focusable = useCallback((el: HTMLElement | null) => () => { if (el!.contains(document.activeElement)) removed.current = el }, [])
  useLayoutEffect(() => {
    if (removed.current) move(removed.current)
    removed.current = null
  })
  return focusable
}

/** The row that took the place of a question's card, or null if it doesn't open: it has the same heading id. */
const rowOf = (card: HTMLElement) => document.getElementById(card.querySelector('h3')!.id)?.closest('summary')

/** If focus is in a `review` when it closes, moves the focus to its `row`. If it is in a question's card (each is
 *  `focusable`) when grading replaces that with a row, moves it to that one, or to `row` if the review has closed over it. */
function useRowFocus(closed: boolean) {
  const row = useRef<HTMLButtonElement>(null)
  const review = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (closed && review.current!.contains(document.activeElement)) row.current!.focus()
  }, [closed])
  const focusable = useRemovedFocus((card) => (closed ? row.current : rowOf(card))?.focus())
  return { row, review, focusable }
}

/** A submitted attempt: in full if it is the exam's current one, or else in a row. A closed row is `hidden`, not a closed
 *  `<details>`: a search can find text in one of those, and a link to a question in it opens it. Its threads stay mounted,
 *  also when the attempt becomes a row, so a running reply is still followed. */
function Attempt({ data, kept }: { data: ExamView; kept: ExamAttempt }) {
  const [open, toggle] = useRow(data)
  const earlier = kept.attempt !== data.attempt
  const closed = earlier && !open
  const { row, review, focusable } = useRowFocus(closed)
  return (
    <div className={earlier ? 'rounded-lg border border-ink-muted' : 'not-first:pt-5'}>
      {earlier && <AttemptRow ref={row} attempt={kept.attempt} result={kept.result} open={open} onToggle={toggle} />}
      <div ref={review} hidden={closed} className={earlier ? 'border-t p-4 @3xl:p-6' : ''}>
        <AttemptReview data={data} kept={kept} focusable={focusable} />
      </div>
    </div>
  )
}

/** What a submitted attempt holds: its summary once graded, its questions as cards, then those with full marks as rows.
 *  `focusable` is for each card. */
function AttemptReview({ data, kept, focusable }: { data: ExamView; kept: ExamAttempt; focusable: RefCallback<HTMLElement> }) {
  const result = resultOf(data, kept)
  const results = new Map(result?.questions.map((r) => [r.id, r]))
  const chat = chatTarget(data, kept.attempt)
  const questions = kept.questions.map((q, i): Kept =>
    ({ q, n: i + 1, r: results.get(q.id), chat, tipCap: data.tip_cap, chats: kept.chat }))
  return (
    <section className="space-y-5">
      {result ? <Summary attempt={kept.attempt} result={result} questions={questions} /> : <h2 className="font-medium">Attempt {kept.attempt}</h2>}
      <ol className="space-y-5 empty:hidden">
        {questions.filter((k) => !hasFullMarks(k)).map((k) => <KeptQuestion key={k.q.id} {...k} focusable={focusable} />)}
      </ol>
      <FullMarks questions={questions.filter(hasFullMarks)} />
    </section>
  )
}

function KeptThread({ q, n, chat, tipCap, chats }: Kept) {
  return <ExamThread q={q} draft="" target={chat} tipCap={tipCap} chat={chats} describedBy={headingId(chat.attempt, n)} />
}

/** A submitted question as a card: its help (the flags sealed at submit once graded), its points, why, and its thread. */
function KeptQuestion({ focusable, ...kept }: Kept & { focusable: RefCallback<HTMLElement> }) {
  const { q, n, r, chat: { attempt } } = kept
  return (
    <QuestionCard ref={focusable} q={q} n={n} attempt={attempt} help={r ? r.help : openHelp(q)} r={r} kept>
      {r && <Explained r={r} heading={headingId(attempt, n)} />}
      <KeptThread {...kept} />
    </QuestionCard>
  )
}

function FullMarks({ questions }: { questions: Kept[] }) {
  if (questions.length === 0) return null
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold">Full marks</h3>
      <ol>{questions.map((k) => <FullMarksRow key={k.q.id} {...k} />)}</ol>
    </div>
  )
}

/** A question with full marks, as a row that opens to its prompt and thread. Its thread stays mounted while it is closed, so a
 *  running reply is still followed. Its top takes no selection: that would also open or close it, and quote into a closed
 *  row. With no thread and no Ask there is nothing to open, so it only adds its prompt. */
function FullMarksRow(kept: Kept) {
  const { q, n, r, chat: { attempt }, chats } = kept
  const id = headingId(attempt, n)
  const head = <QuestionHead n={n} attempt={attempt} help={r?.help} r={r} as="h4" />
  const prompt = <ExamText id={promptId(id)} text={q.prompt} describedBy={id} className="font-medium" />
  return (
    <li className="wrap-anywhere border-t last:border-b" {...quotes(attempt, q.id)}>
      {chats || q.thread.length > 0 ? (
        <details className="group/row">
          <summary className="flex min-h-11 cursor-pointer list-none items-center gap-2 rounded px-1 py-1.5 select-none hover:bg-surface-raised [&::-webkit-details-marker]:hidden">
            <span className="transition-transform group-open/row:rotate-90"><Chevron expanded={false} /></span>
            {head}
          </summary>
          <div className="space-y-4 px-1 pt-1 pb-5 @3xl:pl-6.5">{prompt}<KeptThread {...kept} /></div>
        </details>
      ) : (
        <div className="space-y-1 px-1 py-2.5">{head}{prompt}</div>
      )}
    </li>
  )
}

/** Every submitted attempt of this head, oldest first. A restarted exam's attempts are others, whatever their numbers. */
function Attempts({ data }: { data: ExamView }) {
  return <div className="space-y-3 empty:hidden">{data.attempts.map((a) => <Attempt key={attemptKey(a)} data={data} kept={a} />)}</div>
}

/** The open exam: only an open state is served with one, so `data.exam` alone says whether there is one. */
type OpenExam = NonNullable<ExamView['exam']>

type QuestionStatus = 'Answered' | 'Not answered' | 'Bypassed' | 'Correct' | 'Incorrect'

/** A question's status; it is ready unless it is not answered. An answer to the bypassed question is kept, but not used. A
 *  checked one is correct or not. */
function statusOf(q: ExamQuestion, answers: Answers, bypassed: string | null): QuestionStatus {
  if (q.id === bypassed) return 'Bypassed'
  if (q.checked) return q.checked.correct ? 'Correct' : 'Incorrect'
  return isAnswer(answerTo(answers, q.id)) ? 'Answered' : 'Not answered'
}

/** A question of the open exam in the progress: its number, the link to it, and its status. */
type Progress = { n: number; href: string; status: QuestionStatus }

/** The open exam's progress, in the served order: Submit, "Still to answer:" and the outline all use this. */
const progressOf = (data: ExamView, exam: OpenExam, answers: Answers): Progress[] =>
  exam.questions.map((q, i) => ({ n: i + 1, href: `#${headingId(data.attempt, i + 1)}`, status: statusOf(q, answers, data.bypassed) }))

const isReady = ({ status }: Progress) => status !== 'Not answered'

/** Links to the questions that aren't ready, or says that every one is. */
function Missing({ progress }: { progress: Progress[] }) {
  if (progress.every(isReady)) return <p className="text-sm">Every question is ready.</p>
  return (
    <p className="flex flex-wrap items-center gap-1 text-sm">
      <span>Still to answer:</span>
      {progress.filter((p) => !isReady(p)).map(({ n, href }) => (
        <a key={n} href={href} aria-label={`Question ${n}`} className="flex min-h-11 min-w-11 items-center justify-center rounded underline underline-offset-3">{n}</a>
      ))}
    </p>
  )
}

const SEGMENT: Record<QuestionStatus, string> = {
  Answered: 'border-ink bg-ink',
  Bypassed: 'border-ink bg-[repeating-linear-gradient(-45deg,var(--color-ink)_0_2px,transparent_2px_4px)]',
  'Not answered': 'border-ink-muted',
  Correct: 'border-mark-full-fg bg-mark-full-fg',
  Incorrect: 'border-mark-none-fg bg-mark-none-fg',
}

/** A checked question's status in the outline is in the colour of its mark. */
const STATUS_TEXT: Partial<Record<QuestionStatus, string>> = { Correct: 'text-mark-full-fg', Incorrect: 'text-mark-none-fg' }

/** How many questions are answered (a bypassed one is not), and once any is checked, how many of those were right. */
function answeredOf(progress: Progress[]) {
  const answered = `${progress.filter(({ status }) => status === 'Answered' || status === 'Correct' || status === 'Incorrect').length} / ${progress.length} answered`
  if (!progress.some(({ status }) => status === 'Correct' || status === 'Incorrect')) return answered
  return `${answered} · ${progress.filter(({ status }) => status === 'Correct').length} correct`
}

/** The open exam's progress and a link to each question. In the bar, the links are behind the progress, and above it: the
 *  progress button covers the text that names it, so there is one of each. */
function Outline({ progress }: { progress: Progress[] }) {
  const [listed, setListed] = useState(false)
  return (
    <nav aria-label="Questions" data-listed={listed}
      className="min-w-0 @max-[60rem]:col-[1/3] @max-[60rem]:row-[1/3] @max-[60rem]:grid @max-[60rem]:grid-cols-subgrid @max-[60rem]:grid-rows-subgrid @min-[60rem]:-m-1 @min-[60rem]:space-y-4 @min-[60rem]:overflow-y-auto @min-[60rem]:p-1">
      <div className="relative flex flex-col gap-1 @max-[60rem]:row-start-2 @max-[60rem]:rounded @max-[60rem]:border @max-[60rem]:border-ink-muted @max-[60rem]:px-3 @max-[60rem]:py-1.5 @max-[60rem]:select-none @min-[60rem]:gap-4">
        <p id="progress" className="text-sm font-semibold">{answeredOf(progress)}</p>
        <div aria-hidden="true" className="flex gap-0.75">
          {progress.map(({ n, status }) => <span key={n} className={`h-1.5 flex-1 rounded-xs border ${SEGMENT[status]}`} />)}
        </div>
        <button type="button" aria-labelledby="progress" aria-expanded={listed} onClick={() => setListed(!listed)}
          className="absolute -inset-px flex justify-end rounded px-3 py-2.5 @min-[60rem]:hidden">
          <Chevron expanded={listed} />
        </button>
      </div>
      <ol onClick={() => setListed(false)}
        className={`@max-[60rem]:col-span-2 @max-[60rem]:row-start-1 @max-[60rem]:mb-2 @max-[60rem]:max-h-(--exam-list) @max-[60rem]:overflow-y-auto @max-[60rem]:p-1 ${listed ? '' : '@max-[60rem]:hidden'}`}>
        {progress.map(({ n, href, status }) => (
          <li key={n}>
            <a href={href} className="flex min-h-9 items-center justify-between gap-2.5 rounded-md px-2 py-1 text-sm hover:bg-surface-raised @max-[60rem]:min-h-11 @max-[60rem]:hover:bg-surface">
              <span>Question {n}</span>{' '}<span className={STATUS_TEXT[status] ?? 'text-ink-muted'}>{status}</span>
            </a>
          </li>
        ))}
      </ol>
    </nav>
  )
}

/** The outline and the Chat button, placed by the width of the page (`main`, not the window), so nothing remounts. At 60rem
 *  or wider they are beside the questions, and stay in view. Below that they are a bar across the page, at the bottom of the
 *  screen unless a text box has focus. An open sheet covers the bar, so Tab passes it, unless focus is still there. */
function Dock({ data, answers, children }: { data: ExamView; answers: Answers; children: ReactNode }) {
  const progress = data.exam && progressOf(data, data.exam, answers)
  if (!progress && !children) return null
  return (
    <div className="exam-dock z-10 @max-[60rem]:sticky @max-[60rem]:bottom-0 @max-[60rem]:mx-[calc(50%-50cqw)] @max-[60rem]:mt-auto @max-[60rem]:grid @max-[60rem]:grid-cols-[minmax(0,1fr)_auto] @max-[60rem]:gap-x-2 @max-[60rem]:border-t @max-[60rem]:bg-surface-raised @max-[60rem]:px-[max(1rem,calc(50cqw-21.5rem))] @max-[60rem]:pt-2 @max-[60rem]:pb-[calc(0.5rem+env(safe-area-inset-bottom))] @max-[60rem]:group-has-[textarea:focus]/page:static @min-[60rem]:sticky @min-[60rem]:top-6 @min-[60rem]:flex @min-[60rem]:max-h-[calc(100dvh-10rem)] @min-[60rem]:flex-col @min-[60rem]:gap-4 @min-[60rem]:p-1 max-md:group-data-[chat-open=true]/page:not-focus-within:invisible">
      {progress && <Outline progress={progress} />}
      {children}
    </div>
  )
}

/** What became of unsent answers: the open exam took the place of one that had some, or its own came from a stored draft. */
type AnswersNotice = 'replaced' | 'restored' | null

/** The open exam's unsent answers. */
type Unsent = {
  answers: Answers; notice: AnswersNotice; onAnswer: (question: string, answer: number | string) => void; clear: () => void
  onTaken: (exam: ExamIdentity) => void
}

/** The unsent answers to the exam that was open last. */
type Held = Draft & { notice: AnswersNotice }

/** What the page holds after it reads `data`: what it had, unless that was submitted or a different exam is open. */
function heldAfter(held: Held | null, data: ExamView): Held | null {
  const empty = data.exam && { exam: examIdentity(data, data.exam), answers: {}, notice: null }
  if (!held) return empty
  const standing = standingOf(held.exam, data)
  if (standing === 'submitted') return empty
  if (standing !== 'different') return held
  return { ...empty!, notice: hasAnswers(held.answers) ? 'replaced' : null }
}

/** What the page, with no answers yet, holds for the first exam open in this visit, when a draft is stored. */
function restoredFrom(draft: StoredDraft, standing: Standing, page: Held): Held {
  if (standing === 'submitted') return page
  if (standing === 'different') return { ...page, notice: 'replaced' }
  const answers = validAnswers(draft)
  return { ...page, answers, notice: hasAnswers(answers) ? 'restored' : null }
}

/** Checks the stored draft against `data`. Once submitted, or with a different exam open, it gives way to the page's answers
 *  to the open exam (`page`, null when none is open), if there are any. Returns what the page holds if this visit had no
 *  open exam before. */
function checkDraft(data: ExamView, page: Held | null): Held | null {
  const draft = readDraft(data)
  if (!draft) return page
  const standing = standingOf(draft.exam, data)
  if (standing === 'submitted' || standing === 'different') {
    deleteDraft(draft.exam)
    if (page) saveDraft(page)
  }
  return page && restoredFrom(draft, standing, page)
}

/** Checks the stored draft, a second copy of the answers, after each read (`readAt`), whether or not an exam is open: another
 *  tab can change it between two reads of the same view. The first read of an open exam also restores it, before the page
 *  is painted. */
function useStoredDraft(held: Held | null, setHeld: (held: Held) => void, data: ExamView | undefined, readAt: number) {
  const opened = useRef(false)
  const check = useEffectEvent(() => {
    const first = data && checkDraft(data, data.exam ? held : null)
    if (!first) return
    if (!opened.current) setHeld(first)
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
    onTaken: (exam) => setHeld((now) => (now && sameExam(now.exam, exam) ? null : now)),
  }
}

function AttemptForm({ data, exam, unsent: { answers, onAnswer }, onSubmit, pending, bypassing, checking, focusable }: {
  data: ExamView; exam: OpenExam; unsent: Unsent; onSubmit: (a: Answers) => void; pending: boolean; bypassing: Bypassing
  checking: Checking; focusable: RefCallback<HTMLElement>
}) {
  const end = useRef<HTMLDivElement>(null)
  const chat = chatTarget(data, data.attempt)
  const progress = progressOf(data, exam, answers)
  const ready = progress.every(isReady) && !pending
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (ready) onSubmit(Object.fromEntries(Object.entries(answers).filter(([id]) => id !== data.bypassed))) }} className="space-y-4">
      <ol className="space-y-5">
        {exam.questions.map((q, i) => (
          <Question key={q.id} q={q} n={i + 1} bypassing={bypassing} checking={checking} chat={chat} tipCap={data.tip_cap} chats={exam.chat}
            value={answerTo(answers, q.id)} onChange={(v) => onAnswer(q.id, v)} />
        ))}
      </ol>
      <div ref={focusable}>
        <div ref={end} className="space-y-4 border-t pt-5">
          <Missing progress={progress} />
          <BusyButton holder={end} type="submit" disabled={!ready} className={`${PRIMARY} ${DISABLED}`}>{pending ? 'Submitting…' : 'Submit answers'}</BusyButton>
        </div>
      </div>
    </form>
  )
}

type Answering = {
  changed: boolean; error: string | null; pending: boolean; submit: (a: Answers) => void; bypassing: Bypassing; checking: Checking
}

/** Shows the exam as the 202 for `sent` returns it, only while `sent` is the open exam. Once the last read has moved on from
 *  it, the 202 can be the older view, so the exam is read again instead, and `onTaken` is told. A read that started before
 *  the 202 can be older too, so it is dropped, and a new one takes its place: it can be the first one of a newer visit,
 *  which waits for it. */
async function showAccepted(queryClient: QueryClient, key: QueryKey, sent: ExamIdentity, accepted: ExamView, onTaken: Unsent['onTaken']) {
  const reading = queryClient.getQueryState(key)?.fetchStatus !== 'idle'
  await queryClient.cancelQueries({ queryKey: key })   // a read too far along to be cancelled sets its view before this ends
  const last = queryClient.getQueryData<ExamView>(key)
  const shown = !last || standingOf(sent, last) === 'same'
  if (shown) queryClient.setQueryData<ExamView>(key, accepted)
  else onTaken(sent)
  if (reading || !shown) void queryClient.invalidateQueries({ queryKey: key })
}

/** Submits the open attempt: the answer is the exam as it now reads, grading. A 409 means the exam changed, so it is reloaded.
 *  `onTaken` is told of an exam whose 202 is not shown, as its answers are no longer unsent. */
function useAnswerExam(owner: string, name: string, pr: string, data: ExamView | undefined, onTaken: Unsent['onTaken']): Answering {
  const queryClient = useQueryClient()
  const [changed, setChanged] = useState(false)
  const key = queryKeys.exam(owner, name, pr)
  // until its 202 is shown, or it fails; unlike the mutation's own state, this counts one that an earlier visit sent
  const pending = useIsMutating({ mutationKey: key }) > 0
  const submit = useMutation({
    mutationKey: key,
    mutationFn: ({ exam: { attempt, head_sha }, answers }: Draft) => api.answerExam(owner, name, pr, { attempt, head_sha, answers }),
    onMutate: () => setChanged(false),
    onSuccess: (r, sent) => {
      deleteDraft(sent.exam)   // the exam that was sent: another one can be open by now
      return showAccepted(queryClient, key, sent.exam, r, onTaken)
    },
    onError: (e) => {
      if (isStatus(e, 409)) {
        setChanged(true)
        void queryClient.invalidateQueries({ queryKey: key })
      }
    },
  })
  /** A change to the open attempt, answered with the exam as it now reads. */
  const changeOptions = {
    onMutate: () => setChanged(false),
    onSuccess: (r: ExamView) => queryClient.setQueryData<ExamView>(key, r),
    onError: () => { setChanged(true); void queryClient.invalidateQueries({ queryKey: key }) },   // refused: the exam moved on, so reload it
  }
  const bypass = useMutation({
    mutationFn: ({ on, question }: { on: boolean; question: string }) =>
      api.bypassExam(owner, name, pr, on, { attempt: data!.attempt, head_sha: data!.head_sha!, question }),
    ...changeOptions,
  })
  const check = useMutation({
    mutationFn: ({ question, answer }: { question: string; answer: number }) =>
      api.checkExam(owner, name, pr, { attempt: data!.attempt, head_sha: data!.head_sha!, question, answer }),
    ...changeOptions,
  })
  const error = submit.isError && !changed ? submit.error.message : null
  const toggle = (question: string) => {
    const on = data!.bypassed !== question
    if (!on || window.confirm('Bypass this question? It will not count toward your score.')) bypass.mutate({ on, question })
  }
  return {
    changed, error, pending,
    submit: (answers) => {
      if (queryClient.isMutating({ mutationKey: key })) return   // a second press, before the page shows the first
      submit.mutate({ exam: examIdentity(data!, data!.exam!), answers })
    },
    bypassing: { bypassed: data?.bypassed ?? null, toggle },
    checking: { check: (question, answer) => check.mutate({ question, answer }), pending: check.isPending },
  }
}

/** `focusable` is for what can go away while focus is in it. */
type ViewProps = { data: ExamView; answer: Answering; unsent: Unsent; focusable: RefCallback<HTMLElement> }

/** The last refresh of the exam: whether it failed, so the page can be out of date, and how to try again. */
type Refresh = { failed: boolean; again: () => void }

/** The page with no exam to show: none has loaded yet, or `error` says why. `last` is the exam as the page last read it: a
 *  debt exam is deleted once it is passed. */
type Unloaded = { error: Error | null; exam: string; last: ExamView | undefined }

type PageProps = { data: ExamView | undefined; unloaded: Unloaded; answer: Answering; unsent: Unsent; refresh: Refresh }

/** The states that show the submitted attempts. Their questions stay open to chat, but take no tip. */
const REVIEWED: ExamState[] = ['generating', 'grading', 'passed', 'open']

/** What each state shows below the messages. It is one tree, so the attempts and their threads stay mounted when only the
 *  state changes. */
function StateView({ data, answer, unsent, focusable }: ViewProps) {
  const { exam } = data
  return (
    <>
      {REVIEWED.includes(data.state) && <Attempts data={data} />}
      {exam && (
        <AttemptForm key={identityKey(examIdentity(data, exam))} data={data} exam={exam} unsent={unsent}
          pending={answer.pending} onSubmit={answer.submit} bypassing={answer.bypassing} checking={answer.checking} focusable={focusable} />
      )}
    </>
  )
}

/** Which exam this is: a debt exam, its attempt and its short head SHA, where they exist. */
function ExamLine({ debt, attempt, head_sha }: ExamView) {
  const parts = [debt && 'Debt exam', attempt > 0 && `Attempt ${attempt}`, head_sha && `Head ${head_sha.slice(0, 7)}`].filter(Boolean)
  return parts.length > 0 && <p className="text-sm text-ink-muted">{parts.join(' · ')}</p>
}

/** The operator's streak of right checked answers across exams, the best one, and lifetime XP; nothing before the first. */
function StatsLine({ streak, best, xp }: ExamStats) {
  if (!best && !xp) return null
  return <p className="text-sm text-ink-muted">Streak {streak} · Best {best} · {xp} XP</p>
}

function Title({ data }: { data: ExamView }) {
  return (
    <div className="space-y-1 @min-[60rem]:col-span-2">
      <h1 className="text-xl font-semibold wrap-anywhere">Exam for {data.repo} #{data.pr}</h1>
      <ExamLine {...data} />
      <StatsLine {...data.stats} />
    </div>
  )
}

/** Whether the latest submitted attempt failed. One with no result has not. */
const hasFailed = ({ attempts }: ExamView) => attempts.at(-1)?.result?.passed === false

const StateCard = ({ children }: { children: ReactNode }) =>
  <div className="mt-4 space-y-1 rounded-lg border border-border bg-surface-raised p-4 @3xl:px-6">{children}</div>

const StateText = ({ text }: { text: string }) => <p className="text-sm text-ink-muted">{text}</p>

const NoExam = ({ title, text }: { title: string; text: string }) =>
  <StateCard><h2 className="font-medium">{title}</h2><StateText text={text} /></StateCard>

/** What each state says. An error is an alert. Where nothing on the page says a state in words, only screen readers get them. */
const STATUS: Record<ExamState, (data: ExamView) => ReactNode> = {
  new: () => <NoExam title="Exam requested" text="The server hasn't read the pull request yet." />,
  skipped: () => <NoExam title="Exam skipped" text="The owner's skip label is on this pull request." />,
  disabled: () => <NoExam title="Exams are off" text="This repository's config turns exams off." />,
  generating: (data) => (
    <StateCard>
      <p className="font-medium">Generating the exam…</p>
      {hasFailed(data) && <StateText text="This will be a follow-up on the concepts you missed." />}
    </StateCard>
  ),
  grading: () => <StateCard><p className="font-medium">Grading your answers…</p></StateCard>,
  open: () => <p className="sr-only">The exam is open.</p>,
  passed: ({ debt }) => (debt ? <p className="sr-only">The results are ready.</p> : <p className="pt-4">The exam status is posted as success.</p>),
  error: () => null,
}

const isCleared = ({ error, last }: Unloaded) => isStatus(error, 404) && last?.debt === true

function UnloadedStatus(unloaded: Unloaded) {
  if (!unloaded.error) return <p className="text-ink-muted">loading exam…</p>
  return isCleared(unloaded) && <p>The exam debt for {unloaded.exam} is cleared. Its learning records are kept.</p>
}

function UnloadedError(unloaded: Unloaded) {
  const { error, exam } = unloaded
  if (!error || isCleared(unloaded)) return null
  return (
    <p role="alert" className="text-failed-fg">
      {isStatus(error, 404) ? `There is no exam for ${exam}.` : `exam unavailable: ${error.message}`}
    </p>
  )
}

/** The ids of the notices with a button, which they describe. */
const REFRESH = 'notice-refresh'
const RESTORED = 'notice-restored'

/** What became of unsent answers, while an exam is open. */
const answersNotice = ({ exam }: ExamView, { notice }: Unsent) => (exam ? notice : null)

/** Each exam that takes the place of another has a notice of its own, so it is announced again. */
function AnswersNoticeText({ data, unsent }: { data: ExamView; unsent: Unsent }) {
  const notice = answersNotice(data, unsent)
  if (notice === 'restored') return <p id={RESTORED} className="row-start-3 pt-4">Draft restored from this browser</p>
  return notice && (
    <p key={data.exam && identityKey(examIdentity(data, data.exam))} className="col-span-2 row-start-3 pt-4">
      This is a new exam. Your earlier answers weren't carried over.
    </p>
  )
}

type NoticeProps = { data: ExamView; unsent: Unsent; refresh: Refresh }

/** What the status region says once an exam has loaded: its state, if the page knows it, then the notices. */
function Said({ data, unsent, refresh }: NoticeProps) {
  const status = Object.hasOwn(STATUS, data.state) && STATUS[data.state](data)
  return (
    <>
      {status && <div key={stageOf(data)} className="col-span-2 row-start-1">{status}</div>}
      {refresh.failed && (
        <p id={REFRESH} className="row-start-2 pt-4">Couldn't refresh.{data.exam && ' Your answers are still here.'}</p>
      )}
      <AnswersNoticeText data={data} unsent={unsent} />
    </>
  )
}

/** The notices' buttons, each beside its notice. `focusable` is for each one. */
function NoticeButtons({ data, unsent, refresh, focusable }: NoticeProps & { focusable: RefCallback<HTMLElement> }) {
  return (
    <>
      {refresh.failed && (
        <button ref={focusable} type="button" aria-describedby={REFRESH} onClick={refresh.again} className={`col-start-2 row-start-2 mt-4 whitespace-nowrap ${ACTION}`}>Try again</button>
      )}
      {answersNotice(data, unsent) === 'restored' && (
        <button ref={focusable} type="button" aria-describedby={RESTORED} onClick={unsent.clear} className={`col-start-2 row-start-3 mt-4 whitespace-nowrap ${ACTION}`}>Clear</button>
      )}
    </>
  )
}

function Errors({ data: { state, detail }, answer, refresh }: { data: ExamView; answer: Answering; refresh: Refresh }) {
  return (
    <>
      {state === 'error' && detail && <p role="alert" className="pt-4 text-failed-fg">{detail}</p>}
      {answer.changed && !refresh.failed && <p role="alert" className="pt-4">The exam has changed; it was reloaded.</p>}
      {answer.error && <p role="alert" className="pt-4 text-failed-fg">{answer.error}</p>}
    </>
  )
}

/** When something that is `focusable`, a notice's button or Submit with what holds it, goes away while focus is in it, moves
 *  the focus to the page's heading, or to its messages when the exam is gone too. */
function useKeptFocus() {
  const top = useRef<HTMLDivElement>(null)
  return { top, focusable: useRemovedFocus(() => focusOnce(top.current!.querySelector('h1') ?? top.current!)) }
}

/** The top of the page: its title, then its messages. One status region holds the text of them all, but for errors, which are
 *  alerts. It stays mounted whatever the page shows, as only what is added to a region that was already there is sure to
 *  be announced, and it reads only that: a status is otherwise read whole. Its grid is shared with the notices' buttons.
 *  Beside the outline, the title is as wide as the page, and all the rest as wide as the questions, in their column. */
function Top({ data, unloaded, answer, unsent, refresh, top, focusable }: PageProps & ReturnType<typeof useKeptFocus>) {
  return (
    <div ref={top} className="rounded wrap-anywhere @min-[60rem]:col-span-2 @min-[60rem]:grid @min-[60rem]:grid-cols-subgrid">
      {data && <Title data={data} />}
      <div>
        <div className="grid grid-cols-[minmax(0,max-content)_1fr] grid-rows-[repeat(3,auto)] items-center justify-items-start gap-x-3">
          <div role="status" aria-atomic="false" className="col-span-2 col-start-1 row-span-3 row-start-1 grid w-full grid-cols-subgrid grid-rows-subgrid items-center">
            {data ? <Said data={data} unsent={unsent} refresh={refresh} /> : <UnloadedStatus {...unloaded} />}
          </div>
          {data && <NoticeButtons data={data} unsent={unsent} refresh={refresh} focusable={focusable} />}
        </div>
        {data ? <Errors data={data} answer={answer} refresh={refresh} /> : <UnloadedError {...unloaded} />}
      </div>
    </div>
  )
}

/** Each attempt's general chat the page shows, oldest first: those that take a message now, and those that have one. */
function generalChats(data: ExamView | undefined): GeneralThread[] {
  if (!data) return []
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

/** The general chat's drawer. Its button moves focus into it, and closing it moves focus back to that button, each once the
 *  page shows the change; a quote only opens it, as moving focus could end the selection. It closes once the exam is gone. */
function useDrawer(loaded: boolean) {
  const [open, setOpen] = useState(false)
  if (open && !loaded) setOpen(false)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLElement>(null)
  const close = () => {
    flushSync(() => setOpen(false))
    button.current?.focus()
  }
  const enter = () => {
    flushSync(() => setOpen(true))
    const first = panel.current?.querySelector('textarea') ?? panel.current?.querySelector('button')   // Close comes first
    first?.focus()
  }
  return { open, button, panel, close, toggle: open ? close : enter, show: () => setOpen(true) }
}

function Chat({ ref, open, onClick }: { ref: Ref<HTMLButtonElement>; open: boolean; onClick: () => void }) {
  return (
    <button ref={ref} type="button" aria-expanded={open} onClick={onClick}
      className={`${ACTION} shrink-0 bg-surface-raised font-medium @max-[60rem]:col-start-2 @max-[60rem]:row-start-2`}>
      Chat
    </button>
  )
}

/** The page, as one tree whether or not an exam is loaded, so its status region stays mounted. */
function ExamBody(props: PageProps) {
  const { data, answer, unsent } = props
  const chats = generalChats(data)
  const quote = useSelectionQuote(chats.findLast((c) => c.chat)?.target.attempt)
  const { open, button, panel, close, toggle, show } = useDrawer(data !== undefined)
  const keptFocus = useKeptFocus()
  const chatOpen = open && chats.length > 0
  return (
    <QuoteContext.Provider value={quote}>
      {/* on a wide screen an open drawer takes its width from the page, so nothing hides behind it */}
      <div className={`flex grow flex-col ${chatOpen ? 'md:pr-(--exam-drawer)' : ''}`}>
        {/* the layout follows its width, so it has no padding of its own; it fills the screen, so the bar is at the bottom */}
        <main data-chat-open={chatOpen} className="exam-page group/page @container flex grow flex-col">
          <div className="mx-auto flex w-full max-w-[46rem] grow flex-col gap-4 px-4 pt-6 @3xl:px-6 @3xl:pt-8 @min-[60rem]:grid @min-[60rem]:max-w-5xl @min-[60rem]:grid-cols-[minmax(0,44rem)_13.5rem] @min-[60rem]:content-start @min-[60rem]:items-start @min-[60rem]:gap-x-10 @min-[60rem]:pb-20">
            <Top {...props} {...keptFocus} />
            {data && (
              <>
                {/* below `md`, its end can scroll clear of an open sheet */}
                <div className="min-w-0 space-y-8 pb-6 max-md:group-data-[chat-open=true]/page:pb-(--exam-sheet)">
                  <StateView data={data} answer={answer} unsent={unsent} focusable={keptFocus.focusable} />
                </div>
                <Dock data={data} answers={unsent.answers}>
                  {chats.length > 0 && <Chat ref={button} open={chatOpen} onClick={toggle} />}
                </Dock>
              </>
            )}
          </div>
        </main>
      </div>
      {chats.length > 0 && <GeneralChat ref={panel} chats={chats} open={chatOpen} onQuote={show} onClose={close} />}
    </QuoteContext.Provider>
  )
}

export function ExamPage() {
  const { owner = '', name = '', pr = '' } = useParams()
  return <ExamVisit key={`${owner}/${name}#${pr}`} owner={owner} name={name} pr={pr} />
}

/** One visit to one exam: it shows nothing an earlier visit read, except that a debt exam now gone was a debt. */
function ExamVisit({ owner, name, pr }: { owner: string; name: string; pr: string }) {
  const { exam, loaded } = useExam(owner, name, pr)
  const data = loaded ? exam.data : undefined
  const unsent = useUnsent(data, exam.dataUpdatedAt)
  const answer = useAnswerExam(owner, name, pr, exam.data, unsent.onTaken)
  const error = !loaded && exam.isFetchedAfterMount ? exam.error : null
  return (
    <ExamBody data={data} unloaded={{ error, exam: `${owner}/${name}#${pr}`, last: exam.data }} answer={answer} unsent={unsent}
      refresh={{ failed: exam.isError, again: () => void exam.refetch() }} />
  )
}
