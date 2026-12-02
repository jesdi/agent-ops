import type { TaskCard } from './api'

/** Two most significant units, zero units dropped: 8100 -> "2h 15m". */
export function formatDuration(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const units: [string, number][] = [['d', 86400], ['h', 3600], ['m', 60], ['s', 1]]
  const parts: string[] = []
  let rest = s
  for (const [label, size] of units) {
    const n = Math.floor(rest / size)
    if (n > 0 || (label === 's' && parts.length === 0)) parts.push(`${n}${label}`)
    rest -= n * size
    if (parts.length === 2) break
  }
  return parts.join(' ')
}

export function relativeTime(iso: string, now: Date = new Date()): string {
  const secs = Math.floor((now.getTime() - new Date(iso).getTime()) / 1000)
  if (secs < 10) return 'just now'
  if (secs < 60) return `${secs}s ago`
  if (secs < 3600) return `${Math.floor(secs / 60)}m ago`
  if (secs < 86400) return `${Math.floor(secs / 3600)}h ago`
  return `${Math.floor(secs / 86400)}d ago`
}

// Keys MUST be real `Stage` values from dispatcher/state.py — stageLabel is
// called with card.stage, so a key matching no stage renders the raw slug.
// Stages deliberately absent (queued, blocked, failed,
// stalled-on-budget) fall through to their slug, which reads fine as-is.
const STAGE_LABELS: Record<string, string> = {
  reproduce: 'Reproducing',
  spec: 'Writing spec',
  plan: 'Writing plan',
  'awaiting-plan-review': 'Plan review',
  implement: 'Implementing',
  review: 'Reviewing',
  'pr-open': 'PR open',
  'address-review': 'Addressing review',
  done: 'Done',
}

export function stageLabel(stage: string): string {
  return STAGE_LABELS[stage] ?? stage
}

/** The park chip: why the task waits when the dispatcher recorded it, else
 *  the park kind. An operator park from before the reason shows no kind:
 *  "parked: parked" says nothing. */
export function parkLabel(card: Pick<TaskCard, 'park' | 'park_reason'>): string {
  if (card.park_reason) return `parked: ${card.park_reason}`
  return card.park === 'parked' ? 'parked' : `parked: ${card.park}`
}

/** `provider/model` -> provider; a bare id is anthropic's. Mirrors
 *  dispatcher/models.py split_model_id. */
export function providerOf(modelId: string): string {
  const slash = modelId.indexOf('/')
  return slash < 0 ? 'anthropic' : modelId.slice(0, slash)
}

/** `text` cut after each `_`, `.` and `/`: the places a long name may wrap.
 *  A capture group, not a lookbehind, which Safari before 16.4 cannot parse
 *  (the whole chunk then fails to load). */
export function breakAfterSeparators(text: string): string[] {
  const pieces = text.split(/([_./])/)   // [word, separator, word, separator, …]
  const parts: string[] = []
  for (let i = 0; i < pieces.length; i += 2) {
    const part = pieces[i] + (pieces[i + 1] ?? '')
    if (part) parts.push(part)
  }
  return parts
}
