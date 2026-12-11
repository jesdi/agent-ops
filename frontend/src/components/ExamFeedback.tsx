import { useLayoutEffect, type RefObject } from 'react'
import type { ExamCheck, ExamQuestion } from '../lib/api'
import { focusOnce } from './ExamThread'
import { Diff, ExamText } from './ExamText'

// What the exam page says of an answer: the look of marks, a checked answer's verdict and locked options, and an attempt's
// stars.

/** How a question's points look: full, partial or no marks. */
export const MARKS = {
  full: { look: 'bg-mark-full-bg text-mark-full-fg', icon: <path d="M3 8.5l3.5 3.5L13 4.5" /> },
  partial: { look: 'bg-mark-partial-bg text-mark-partial-fg', icon: <><circle cx="8" cy="8" r="6" /><path d="M8 2a6 6 0 0 0 0 12z" fill="currentColor" /></> },
  none: { look: 'bg-mark-none-bg text-mark-none-fg', icon: <path d="M3 3l10 10M13 3L3 13" /> },
}

/** One text of a result, under its title. */
export function Titled({ title, text, heading, className = '' }: { title: string; text: string; heading: string; className?: string }) {
  return (
    <div className={`space-y-1 ${className}`}>
      <p className="text-xs font-semibold text-ink-muted">{title}</p>
      <ExamText text={text} describedBy={heading} />
    </div>
  )
}

/** A checked answer's verdict, in the look of a mark. */
function VerdictChip({ correct }: { correct: boolean }) {
  const { look, icon } = correct ? MARKS.full : MARKS.none
  return (
    <span className={`flex w-fit items-center gap-1 rounded px-2 text-[0.8125rem] leading-6 font-semibold ${look}`}>
      <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" className="size-3 shrink-0">{icon}</svg>
      {correct ? 'Correct' : 'Incorrect'}
    </span>
  )
}

/** The verdict of a checked question: right or wrong, the explanation and the hunk (the options already mark the right
 *  one). It holds the focus its Check button drops, and passes it to the verdict once that comes, which reads it out. */
export function Verdict({ ref, checked, heading }: { ref: RefObject<HTMLDivElement | null>; checked: ExamCheck | null | undefined; heading: string }) {
  useLayoutEffect(() => {
    const holder = ref.current!
    if (checked && holder.contains(document.activeElement)) focusOnce(holder.firstElementChild as HTMLElement)
  }, [checked, ref])
  return (
    <div ref={ref} className="space-y-3 rounded empty:hidden">
      {checked && (
        <>
          <VerdictChip correct={checked.correct} />
          <Titled title="Explanation" text={checked.explanation} heading={heading} />
          <Diff hunk={checked.hunk} describedBy={heading} />
        </>
      )}
    </div>
  )
}

/** How each option of a checked question looks: the right one, the one picked when it was wrong, and the others. */
const LOCKED = {
  right: { look: 'border-mark-full-fg bg-mark-full-bg text-mark-full-fg', icon: MARKS.full.icon },
  wrong: { look: 'border-mark-none-fg bg-mark-none-bg text-mark-none-fg', icon: MARKS.none.icon },
  other: { look: 'border-ink-muted', icon: null },
}

/** How option `i` of a checked question looks, and what it says to a screen reader. */
function lockedOf(checked: ExamCheck, i: number) {
  const right = i === checked.correct_answer
  const said = [i === checked.answer && 'your answer', right && 'right answer'].filter(Boolean).join(', ')
  return { ...(right ? LOCKED.right : i === checked.answer ? LOCKED.wrong : LOCKED.other), said }
}

/** The options of a checked question, which can't change: a list, not a form. Each says whether it was picked and whether
 *  it is the right one, in words and with an icon as well as its colours. */
export function LockedOptions({ q, checked, heading, labelledBy }: { q: ExamQuestion; checked: ExamCheck; heading: string; labelledBy: string }) {
  return (
    <ul aria-labelledby={labelledBy} aria-describedby={heading} className="space-y-2">
      {q.options!.map((option, i) => {
        const { look, icon, said } = lockedOf(checked, i)
        return (
          <li key={option} className={`flex min-h-11 items-start gap-3 rounded-md border px-3 py-2.5 ${look}`}>
            <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" className="mt-0.75 size-4.5 shrink-0">{icon}</svg>
            <span className="min-w-0">{option}{said && <span className="sr-only">, {said}</span>}</span>
          </li>
        )
      })}
    </ul>
  )
}

const STAR = 'M8 1.5l1.9 4.1 4.5.5-3.4 3 1 4.4L8 11.3 4 13.5l1-4.4-3.4-3 4.5-.5z'

/** An attempt's stars, out of 3. A pass brings its stars in one after another. */
export function Stars({ stars, passed }: { stars: number; passed: boolean }) {
  return (
    <span role="img" aria-label={`${stars} of 3 stars`} className="flex gap-0.5">
      {[0, 1, 2].map((i) => (
        <svg key={i} viewBox="0 0 16 16" aria-hidden="true" stroke="currentColor" strokeWidth="1.25" strokeLinejoin="round"
          style={{ animationDelay: `${150 + i * 120}ms` }}
          className={`size-5 ${i < stars ? `fill-current ${passed ? 'animate-star-in' : ''}` : 'fill-none'}`}>
          <path d={STAR} />
        </svg>
      ))}
    </span>
  )
}
