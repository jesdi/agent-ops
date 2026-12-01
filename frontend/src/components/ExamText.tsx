import { useId } from 'react'
import { CODE_BOX } from './ExamThread'

/** A box whose long lines scroll inside it. */
const SCROLLS = `overflow-x-auto whitespace-pre font-normal ${CODE_BOX}`

/** A line that opens a fenced block: three backticks and, at most, the name of a language. */
const OPENING = /^```[^\s`]*\s*$/

/** Text between two single backticks on one line. */
const INLINE = /(?<!`)`([^`\r\n]+)`(?!`)/

/** The text around fenced blocks and the code in them, by turns: text, code, text, … Each line keeps its line break, and
 *  only the fences are left out. A block that is never closed is text. */
function splitFences(text: string): string[] {
  const lines = text.split(/(?<=\n)/)
  const parts: string[] = []
  let from = 0
  let opening = -1
  lines.forEach((line, i) => {
    if (opening < 0) {
      if (OPENING.test(line)) opening = i
    } else if (line.trimEnd() === '```') {
      parts.push(lines.slice(from, opening).join(''), lines.slice(opening + 1, i).join(''))
      from = i + 1
      opening = -1
    }
  })
  return [...parts, lines.slice(from).join('')]
}

/** Inline code has a line height of 1, so that a line with it is as tall as the others, whatever its font. */
function InlineText({ text }: { text: string }) {
  return text.split(INLINE).map((part, i) => (i % 2   // text, code, text, …
    ? <code key={i} className="rounded bg-surface box-decoration-clone px-0.75 py-px font-mono text-[0.8125em] leading-none font-normal ring ring-border">{part}</code>
    : part))
}

/** A prompt, explanation or feedback: only its code is formatted, and the rest is as written. `describedBy`, the id of the
 *  question's heading, describes each code box. Where this text names a control, an `aria-label` on a box would take the
 *  place of its code in that name; `aria-labelledby` does not. A wrapped row of inline code can end up to 6px past its
 *  text, so there is room for that, which the boxes also take. */
export function ExamText({ id, text, describedBy, className = '' }: {
  id?: string; text: string; describedBy: string; className?: string
}) {
  const label = useId()
  return (
    <>
      <span id={label} hidden>Code</span>
      <div id={id} className={`pr-1.5 whitespace-pre-wrap ${className}`}>
        {splitFences(text).map((part, i) => (i % 2
          ? <pre key={i} tabIndex={0} role="group" aria-labelledby={label} aria-describedby={describedBy} className={`my-2 -mr-1.5 p-2 ${SCROLLS}`}>{part}</pre>
          : <InlineText key={i} text={part} />))}
      </div>
    </>
  )
}

const HEADER = 'text-ink-muted'

/** A changed line's look, by its first character. */
const CHANGED: Record<string, string> = { '+': 'bg-diff-add-bg text-diff-add-fg', '-': 'bg-diff-del-bg text-diff-del-fg' }

/** A hunk's lines, each with its line break, and how each looks. Before its first `@@`, and from a later `diff --git` up to
 *  the next one, all are headers, such as `--- a/file`. After `@@`, or with none at all, the first character decides, so a
 *  removed `-- comment` is a removed line. */
function diffLines(hunk: string) {
  const lines = hunk.split(/(?<=\n)/)
  const sections = lines.some((line) => line.startsWith('@@'))
  let inHeader = sections
  return lines.map((line) => {
    if (sections && line.startsWith('diff --git ')) inHeader = true
    if (line.startsWith('@@')) {
      inHeader = false
      return { line, look: HEADER }
    }
    return { line, look: inHeader ? HEADER : CHANGED[line[0]!] }
  })
}

/** A graded question's hunk, exactly as served: each line is a row as wide as the longest one, and holds its line break. */
export function Diff({ hunk, describedBy }: { hunk: string; describedBy: string }) {
  return (
    <pre tabIndex={0} role="group" aria-label="Diff" aria-describedby={describedBy} className={`py-2 ${SCROLLS}`}>
      <code className="block w-max min-w-full font-[inherit]">
        {diffLines(hunk).map(({ line, look = '' }, i) => <span key={i} className={`block px-2 ${look}`}>{line}</span>)}
      </code>
    </pre>
  )
}
