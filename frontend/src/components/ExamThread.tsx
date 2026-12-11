import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactNode, type Ref, type RefObject } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api, type ExamQuestion, type ExamTurn, type TurnBody, type TurnEnd } from '../lib/api'
import { queryKeys } from '../hooks/queryKeys'

/** Which exam attempt a chat belongs to. */
export type ChatTarget = { owner: string; name: string; pr: string; attempt: number; head_sha: string }

/** Text the operator selected, for the thread of `question` of `attempt`, or the general chat (null). */
export type Quote = { attempt: number; question: string | null; text: string }

/** The page's last selection; each chat takes the one meant for it. */
export const QuoteContext = createContext<Quote | null>(null)

/** One attempt's general chat: its turns, and whether it takes a message now. */
export type GeneralThread = { target: ChatTarget; thread: ExamTurn[]; chat: boolean }

type Live = { id: string; kind: ExamTurn['kind']; message: string; text: string; error: string | null }

type Kept = Live & { head_sha: string }

/** A turn as its thread asks for it: a tip or a question message on a question, or a general message; the thread's
 *  attempt is added when it is sent. */
type Ask<B = TurnBody> = B extends unknown ? Omit<B, 'attempt' | 'head_sha'> : never

/** The retry of one turn of a thread, or none where the thread no longer takes that kind of turn. */
type RetryFor = (turn: Pick<ExamTurn, 'kind' | 'message'>) => (() => void) | undefined

/** What every box of code looks like: the console's monospace, with a border. */
export const CODE_BOX = 'rounded border border-border bg-surface font-mono text-xs'

/** Code in a reply: it wraps, so a long line never widens the page. */
const CODE = `whitespace-pre-wrap wrap-anywhere p-2 ${CODE_BOX}`

/** The quote meant for this chat, or null. */
function useQuoteFor(attempt: number, question: string | null) {
  const quote = useContext(QuoteContext)
  return quote && quote.attempt === attempt && quote.question === question ? quote : null
}

/** The replies that finished here and are not saved in `thread` yet: the refresh after them failed, or brought an older
 *  view. The console saves a reply before its stream says `done`, so one goes in the same render that brings its saved
 *  turn, finished. A new head's exam takes none of them.
 *  ponytail: an exam restarted on the same attempt and head keeps them; compare its questions too if that ever shows. */
function useKept(thread: ExamTurn[], head_sha: string) {
  const [kept, setKept] = useState<Kept[]>([])
  const saved = new Set(thread.filter((t) => t.status !== 'running').map((t) => t.id))
  const unsaved = kept.filter((k) => k.head_sha === head_sha && !saved.has(k.id))
  if (unsaved.length !== kept.length) setKept(unsaved)
  return [unsaved, setKept] as const
}

/** One thread's turns: it starts them, and it alone watches the reply of the one running, whether this page started it or
 *  a reload found it running. A turn runs on the console, so the stored thread, read again once the turn ends, is what stays. */
function useChat(target: ChatTarget, thread: ExamTurn[]) {
  const queryClient = useQueryClient()
  const [live, setLive] = useState<Live | null>(null)
  const [refusal, setRefusal] = useState<string | null>(null)
  const watched = useRef<string | null>(null)
  const { owner, name, pr, head_sha } = target
  const [kept, setKept] = useKept(thread, head_sha)

  const watch = useCallback(async (seed: Live) => {
    watched.current = seed.id
    setLive(seed)
    const mine = (change: (l: Live) => Live | null) => setLive((l) => (l?.id === seed.id ? change(l) : l))
    let text = ''
    const end = await api.followTurn(owner, name, pr, seed.id, (delta) => {
      text += delta
      mine((l) => ({ ...l, text: l.text + delta }))
    })
      .catch((e: Error): TurnEnd => ({ status: 'failed', error: e.message }))
    if (end.status === 'failed') mine((l) => ({ ...l, error: end.error }))
    await queryClient.invalidateQueries({ queryKey: queryKeys.exam(owner, name, pr) })
    if (end.status === 'done') {
      setKept((k) => [...k, { ...seed, text, head_sha }])   // even a failed refresh gets here
      mine(() => null)
    }
  }, [owner, name, pr, head_sha, queryClient, setKept])

  const running = thread.find((t) => t.status === 'running' && !kept.some((k) => k.id === t.id))
  useEffect(() => {
    if (running && watched.current !== running.id) void watch({ id: running.id, kind: running.kind, message: running.message, text: '', error: null })
  }, [running, watch])

  /** Starts a turn; true once the console took it. */
  const run = async (ask: Ask) => {
    setRefusal(null)
    try {
      const { id } = await api.startTurn(owner, name, pr, { attempt: target.attempt, head_sha: target.head_sha, ...ask })
      void watch({ id, kind: ask.kind, message: ask.message, text: '', error: null })
      return true
    } catch (e) {
      setRefusal((e as Error).message)
      return false
    }
  }
  return { replies: repliesOf(kept, live), refusal, busy: isBusy(live, running), run }
}

/** The replies a thread shows from this page: the finished ones not saved yet, then the one it watches. */
const repliesOf = (kept: Live[], live: Live | null) => (live ? [...kept, live] : kept)

/** A turn is running here: one this page watches, or one the stored thread still shows running. */
const isBusy = (live: Live | null, running: ExamTurn | undefined) => (live !== null && live.error === null) || running !== undefined

/** A message box whose draft survives closing it and a refused send, and takes a quote when one is meant for it. */
function useDraft(quote: Quote | null, onQuote: () => void) {
  const [message, setMessage] = useState('')
  const [seen, setSeen] = useState(quote)
  if (quote !== seen) {
    setSeen(quote)
    if (quote) {
      setMessage(`> ${quote.text}\n\n`)
      onQuote()
    }
  }
  return [message, setMessage] as const
}

const FENCE = /```[^\n]*\n?([\s\S]*?)(?:```|$)/

type Block = { code: boolean; text: string }

/** A reply's blocks: each fenced code block, and each paragraph of the prose around them, a bare diff counting as code. */
function blocksOf(text: string): Block[] {
  return text.split(FENCE).flatMap((part, i) => (i % 2   // prose, code, prose, code, …
    ? [{ code: true, text: part.replace(/\n+$/, '') }]
    : part.split(/\n\s*\n/).map((p) => p.replace(/^\n+/, '').trimEnd()).filter((p) => p.trim()).map((p) => ({ code: isDiff(p), text: p }))))
}

/** A paragraph that is a diff left unfenced: every line a diff line (a hunk's context
 * lines start with a space), and at least one of them a header or a change. */
const isDiff = (text: string) => {
  const lines = text.split('\n')
  return lines.every((line) => /^(@@|\+|-| |diff --git)/.test(line)) && lines.some((line) => /^(@@|\+|-|diff --git)/.test(line))
}

/** A reply's text: its prose as written, its code in the console's monospace. */
function ReplyText({ text }: { text: string }) {
  return blocksOf(text).map((b, i) => (b.code
    ? <pre key={i} className={CODE}>{b.text}</pre>
    : <p key={i} className="whitespace-pre-wrap">{b.text}</p>))
}

function Turn({ turn, onRetry, describedBy }: {
  turn: Pick<ExamTurn, 'kind' | 'message' | 'text'> & { error: string | null }; onRetry?: () => void; describedBy?: string
}) {
  return (
    <div className="space-y-1 rounded border border-border p-2 text-sm wrap-anywhere">
      {turn.kind !== 'tip' && <p className="whitespace-pre-wrap text-ink-muted">{turn.message}</p>}
      <ReplyText text={turn.text} />
      {turn.error && (
        <p className="text-failed-fg">
          <span role="alert">{turn.error}</span> {onRetry && <button type="button" aria-describedby={describedBy} onClick={onRetry} className={ACTION}>Retry</button>}
        </p>
      )}
    </div>
  )
}

/** A disabled button of the exam page: it can still be read. */
export const DISABLED = 'disabled:cursor-not-allowed disabled:border-dashed disabled:border-ink-muted disabled:bg-transparent disabled:text-ink-muted'

/** The exam page's buttons, tall enough to tap. */
export const ACTION = `min-h-11 rounded border border-ink-muted px-3 text-sm ${DISABLED}`

/** Focuses something that can't have focus once it leaves, so a click on it still takes none. It is still the active element
 *  in a blur that is only the window's. */
export function focusOnce(el: HTMLElement) {
  el.tabIndex = -1
  el.onblur = () => { if (el !== document.activeElement) el.removeAttribute('tabindex') }
  el.focus()
}

/** A button that its own press disables. A disabled button loses the focus, and with it Escape in the chat, so `holder`, what
 *  holds the button, gets it: that opens no on-screen keyboard. Chromium blurs the button before the effect, so `focused`
 *  ignores that blur. */
export function BusyButton({ holder, disabled, ...props }: Omit<ComponentProps<'button'>, 'ref' | 'onFocus' | 'onBlur'> & {
  holder: RefObject<HTMLElement | null>
}) {
  const focused = useRef(false)
  useLayoutEffect(() => {
    if (disabled && focused.current) focusOnce(holder.current!)
    focused.current &&= !disabled
  }, [disabled, holder])
  return <button {...props} disabled={disabled} onFocus={() => { focused.current = true }} onBlur={(e) => { focused.current = e.currentTarget.disabled }} />
}

type Chat = ReturnType<typeof useChat>

/** "Tip n / cap" while the attempt takes tips (`tips_left` not null), disabled once none is left or a turn runs. */
function TipButton({ holder, q, tipCap, chat, draft, describedBy }: {
  holder: RefObject<HTMLElement | null>; q: ExamQuestion; tipCap: number; chat: Chat; draft: string; describedBy: string
}) {
  if (q.tips_left === null) return null
  return (
    <BusyButton holder={holder} type="button" aria-describedby={describedBy} disabled={chat.busy || q.tips_left === 0} onClick={() => void chat.run({ kind: 'tip', question: q.id, message: draft })} className={ACTION}>
      Tip {q.tips} / {tipCap}
    </BusyButton>
  )
}

/** A question's actions in one row (`lead`, Tip n / cap while the attempt takes tips, Ask while it chats, then `children`)
 *  with its thread inline under them. A failed tip is retried while the attempt takes tips, a failed message while it chats.
 *  `describedBy`, the id of the question's heading, describes each control. */
export function ExamThread({ q, draft, target, tipCap, chat, describedBy, lead, children }: {
  q: ExamQuestion; draft: string; target: ChatTarget; tipCap: number; chat: boolean; describedBy: string; lead?: ReactNode
  children?: ReactNode
}) {
  const thread = useChat(target, q.thread)
  const actions = useRef<HTMLDivElement>(null)
  const [asking, setAsking] = useState(false)
  const [message, setMessage] = useDraft(useQuoteFor(target.attempt, q.id), () => setAsking(true))
  const send = async () => { if (await thread.run({ kind: 'question', question: q.id, message })) setMessage('') }
  const retryFor: RetryFor = (t) => {
    const kind = t.kind === 'tip' ? 'tip' : 'question'
    return (kind === 'tip' ? q.tips_left !== null : chat) ? () => void thread.run({ kind, question: q.id, message: t.message }) : undefined
  }

  return (
    <div className="space-y-2 has-[>:only-child:empty]:hidden">
      <div ref={actions} className="flex flex-wrap gap-2 rounded empty:hidden">
        {lead}
        <TipButton holder={actions} q={q} tipCap={tipCap} chat={thread} draft={draft} describedBy={describedBy} />
        {chat && <button type="button" aria-describedby={describedBy} aria-expanded={asking} onClick={() => setAsking((a) => !a)} className={ACTION}>Ask</button>}
        {children}
      </div>
      {chat && asking && (
        <AskBox label="Message about this question" describedBy={describedBy}
          message={message} onChange={setMessage} busy={thread.busy} onSend={() => void send()} />
      )}
      <Refusal chat={thread} />
      <Turns thread={q.thread} replies={thread.replies} retryFor={retryFor} describedBy={describedBy} />
    </div>
  )
}

function Refusal({ chat }: { chat: Chat }) {
  return chat.refusal ? <p role="alert" className="text-failed-fg">{chat.refusal}</p> : null
}

/** Escape, unless it cancels what an input method is composing. Safari ends the composition before the key event, so only
 *  the key code (229) still says so. */
const isEscape = (e: KeyboardEvent) => e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229

/** The general chats, in a drawer on the right, a bottom sheet below `md`: one section per attempt, oldest first, each
 *  taking a message while its attempt chats. It stays mounted while closed, so a running reply is still followed. A press
 *  on its text puts focus in it, so Escape works there too. */
export function GeneralChat({ chats, open, onQuote, onClose, ref }: {
  chats: GeneralThread[]; open: boolean; onQuote: () => void; onClose: () => void; ref: Ref<HTMLElement>
}) {
  return (
    <aside ref={ref} data-chat tabIndex={-1} aria-label="General chat" hidden={!open} onKeyDown={(e) => { if (isEscape(e)) onClose() }}
      className="fixed inset-x-0 bottom-0 z-20 max-h-(--exam-sheet) space-y-4 overflow-y-auto border-t border-border bg-surface-raised p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow md:inset-y-0 md:left-auto md:max-h-none md:w-(--exam-drawer) md:border-l md:border-t-0">
      <div className="flex items-center justify-between">
        <h2 className="font-medium">General chat</h2>
        <button type="button" onClick={onClose} className={ACTION}>Close</button>
      </div>
      {chats.map((c) => <GeneralSection key={c.target.attempt} {...c} titled={chats.length > 1} onQuote={onQuote} />)}
    </aside>
  )
}

/** One attempt's general chat; titled by its attempt when the drawer holds more than one. */
function GeneralSection({ target, thread, chat, titled, onQuote }: GeneralThread & { titled: boolean; onQuote: () => void }) {
  const general = useChat(target, thread)
  const [message, setMessage] = useDraft(useQuoteFor(target.attempt, null), onQuote)
  const send = async () => { if (await general.run({ kind: 'general', message })) setMessage('') }
  const retryFor: RetryFor = (t) => (chat ? () => void general.run({ kind: 'general', message: t.message }) : undefined)
  const of = titled ? ` of attempt ${target.attempt}` : ''
  return (
    <section className="space-y-2">
      {titled && <h3 className="text-sm text-ink-muted">Attempt {target.attempt}</h3>}
      <Turns thread={thread} replies={general.replies} retryFor={retryFor} />
      <Refusal chat={general} />
      {chat && <AskBox label={`Message to the general chat${of}`} message={message} onChange={setMessage} busy={general.busy} onSend={() => void send()} />}
    </section>
  )
}

function AskBox({ label, describedBy, message, onChange, busy, onSend }: {
  label: string; describedBy?: string; message: string; onChange: (m: string) => void; busy: boolean; onSend: () => void
}) {
  const box = useRef<HTMLDivElement>(null)
  return (
    <div ref={box} className="flex gap-2 rounded">
      <textarea aria-label={label} aria-describedby={describedBy} rows={2} value={message}
        onChange={(e) => onChange(e.target.value)} className="min-w-0 flex-1 rounded border border-ink-muted bg-transparent p-2" />
      <BusyButton holder={box} type="button" aria-describedby={describedBy} disabled={busy || !message.trim()} onClick={onSend} className={`self-start ${ACTION}`}>Send</BusyButton>
    </div>
  )
}

/** The stored thread, then the replies this page has that it doesn't: each finished one not saved yet, then the one that
 *  streams. While a stored turn still runs, it shows its reply from here. One list, so a reply stays in place once saved. */
function Turns({ thread, replies, retryFor, describedBy }: {
  thread: ExamTurn[]; replies: Live[]; retryFor: RetryFor; describedBy?: string
}) {
  const stored = thread.map((t) => {
    const reply = replies.find((r) => r.id === t.id)
    return reply && t.status === 'running' ? { ...t, text: reply.text, error: reply.error } : t
  })
  const unsaved = replies.filter((r) => !thread.some((t) => t.id === r.id))
  return [...stored, ...unsaved].map((t) => <Turn key={t.id} turn={t} onRetry={retryFor(t)} describedBy={describedBy} />)
}
