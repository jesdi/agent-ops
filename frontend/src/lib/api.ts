import type { components } from './api-types'

export type OnboardingStartRequest = components['schemas']['OnboardingStartRequest']
export type OnboardingAccepted = components['schemas']['OnboardingAccepted']
export type OnboardingRequest = components['schemas']['OnboardingRequest']
export type OnboardingView = components['schemas']['OnboardingView']
export type OnboardingProposal = components['schemas']['OnboardingProposal']
export type OnboardingsView = components['schemas']['OnboardingsView']

export type ArtifactsView = components['schemas']['ArtifactsView']
export type BoardView = components['schemas']['BoardView']
export type BoardSnapshot = components['schemas']['BoardSnapshot']
export type TaskCard = components['schemas']['TaskCard']
export type Column = components['schemas']['Column']
export type Zone = Column['zone']
export type CapacityView = components['schemas']['CapacityView']
export type TaskDetail = components['schemas']['TaskDetail']
export type UsageView = components['schemas']['UsageView']
export type GateView = components['schemas']['GateView']
export type ProviderUsageView = components['schemas']['ProviderUsageView']
export type WindowView = components['schemas']['WindowView']
export type Severity = WindowView['severity']
export type WindowKind = WindowView['kind']
export type FailuresView = components['schemas']['FailuresView']
export type QuarantineEntry = components['schemas']['QuarantineEntry']
export type FingerprintEntry = components['schemas']['FingerprintEntry']
export type HistoryView = components['schemas']['HistoryView']
export type EventEntry = components['schemas']['EventEntry']
export type PaneHistory = components['schemas']['PaneHistory']
export type NextClaimView = components['schemas']['NextClaimView']
export type GhostCard = components['schemas']['GhostCard']
export type ProjectsView = components['schemas']['ProjectsView']
export type ProjectView = components['schemas']['ProjectView']
export type TimelineEntry = components['schemas']['TimelineEntry']
export type IssueDescription = components['schemas']['IssueDescription']
export type MessageView = components['schemas']['MessageView']
export type OperatorRequest = components['schemas']['OperatorRequest']
export type Delivery = components['schemas']['Delivery']
export type ReadableContent = components['schemas']['ReadableContent']
export type UnavailableContent = components['schemas']['UnavailableContent']
export type ModelSettingsView = components['schemas']['ModelSettingsView']
export type ModelsSetting = components['schemas']['ModelsSetting']
export type ModelsSave = components['schemas']['ModelsSave']
export type EntrySetting = components['schemas']['EntrySetting']
export type TrackSetting = components['schemas']['TrackSetting']
export type ExamView = components['schemas']['ExamView']
export type ExamState = components['schemas']['ExamState']
export type ExamQuestion = components['schemas']['ExamQuestion']
export type ExamTurn = components['schemas']['ExamTurn']
export type TurnBody = components['schemas']['QuestionTurn'] | components['schemas']['GeneralTurn']
export type TurnEnd = { status: 'done' } | { status: 'failed'; error: string }
export type ExamAttempt = components['schemas']['ExamAttempt']
export type ExamResult = components['schemas']['ExamResult']
export type ExamCheck = components['schemas']['ExamCheck']
export type ExamStats = components['schemas']['ExamStats']
export type ExamsView = components['schemas']['ExamsView']
export type ServicesView = components['schemas']['ServicesView']
export type ServiceJob = components['schemas']['Job']

export interface PendingIntent {
  action: string
  repository: string
  issue: number
  actor: string
  created_at: string
  payload?: Record<string, unknown>
}
export interface PendingIntentsView { intents: PendingIntent[] }
export interface QueueActionResult { ok: true; reason: string }
export interface PrioritySet { ok: true; mode: string }
export interface IntentAccepted { status: 'pending'; intent: string }
export interface ResumeOptions { text?: string; model?: string; bypassUsage?: boolean }

export class ApiError extends Error {
  status: number
  detail: string
  constructor(status: number, detail: string) {
    super(detail)
    this.name = 'ApiError'
    this.status = status
    this.detail = detail
  }
}

export function isStatus(error: unknown, status: number) {
  return error instanceof ApiError && error.status === status
}

/**
 * FastAPI's `detail` is a string for HTTPException but an ARRAY of
 * validation-error objects for 422. `ApiError.detail` is rendered directly as
 * a React child, where an array of objects throws "Objects are not valid as a
 * React child" and blanks the page — so always normalise to a string here.
 */
export function formatDetail(detail: unknown): string {
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail
      .map((item) => {
        const msg = (item as { msg?: unknown } | null)?.msg
        return typeof msg === 'string' ? msg : JSON.stringify(item)
      })
      .join('; ')
  }
  return JSON.stringify(detail)
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...init?.headers },
  })
  if (!res.ok) {
    let detail = res.statusText
    try {
      const body = (await res.json()) as { detail?: unknown }
      if (body.detail !== undefined && body.detail !== null) {
        const formatted = formatDetail(body.detail)
        if (formatted !== '') detail = formatted
      }
    } catch { /* non-JSON error body */ }
    throw new ApiError(res.status, detail)
  }
  return res.json() as Promise<T>
}

type TurnEvent = { delta: string } | TurnEnd

/** Reads a turn's SSE stream: `onDelta` gets each chunk of the reply, and the result is how the turn ended. */
async function followTurn(path: string, onDelta: (text: string) => void): Promise<TurnEnd> {
  const res = await fetch(`/api${path}`)
  if (!res.ok || !res.body) return { status: 'failed', error: `the reply stream is unavailable (${res.status})` }
  return readTurn(res.body.pipeThrough(new TextDecoderStream()).getReader(), onDelta)
}

async function readTurn(reader: ReadableStreamDefaultReader<string>, onDelta: (text: string) => void): Promise<TurnEnd> {
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return { status: 'failed', error: 'the reply stream ended early' }
    const blocks = (buffer + value).split('\n\n')
    buffer = blocks.pop() as string   // an event not yet complete
    const end = deliver(blocks.flatMap(eventsOf), onDelta)
    if (end) return end
  }
}

/** The event of an SSE block, if it has data. */
const eventsOf = (block: string): TurnEvent[] =>
  block.split('\n').filter((line) => line.startsWith('data:')).slice(0, 1).map((line) => JSON.parse(line.slice(5)) as TurnEvent)

/** Feeds the deltas to `onDelta` up to the end of the turn, which it returns. */
function deliver(events: TurnEvent[], onDelta: (text: string) => void): TurnEnd | undefined {
  for (const event of events) {
    if ('status' in event) return event
    onDelta(event.delta)
  }
  return undefined
}

const post = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'POST', body: JSON.stringify(body) })
const put = <T>(path: string, body: unknown) =>
  request<T>(path, { method: 'PUT', body: JSON.stringify(body) })

const examPath = (owner: string, name: string, pr: string) =>
  `/exam/${[owner, name, pr].map(encodeURIComponent).join('/')}`

export const api = {
  exams: () => request<ExamsView>('/exams'),
  services: () => request<ServicesView>('/services'),
  runService: (job: string) => post<object>(`/services/${encodeURIComponent(job)}/run`, {}),
  stopService: (job: string) => post<object>(`/services/${encodeURIComponent(job)}/stop`, {}),
  pauseService: (job: string) => post<object>(`/services/${encodeURIComponent(job)}/pause`, {}),
  resumeService: (job: string) => post<object>(`/services/${encodeURIComponent(job)}/resume`, {}),
  setServiceSchedule: ({ job, body }: { job: string; body: object }) =>
    put<object>(`/services/${encodeURIComponent(job)}/schedule`, body),
  retryService: (job: string) => post<object>(`/services/${encodeURIComponent(job)}/retry`, {}),
  exam: (owner: string, name: string, pr: string, signal: AbortSignal) => request<ExamView>(examPath(owner, name, pr), { signal }),
  answerExam: (owner: string, name: string, pr: string, body: { attempt: number; head_sha: string; answers: Record<string, number | string> }) =>
    post<ExamView>(`${examPath(owner, name, pr)}/answers`, body),
  startTurn: (owner: string, name: string, pr: string, body: TurnBody) =>
    post<{ id: string }>(`${examPath(owner, name, pr)}/turns`, body),
  followTurn: (owner: string, name: string, pr: string, id: string, onDelta: (text: string) => void) =>
    followTurn(`${examPath(owner, name, pr)}/turns/${encodeURIComponent(id)}/stream`, onDelta),
  checkExam: (owner: string, name: string, pr: string, body: { attempt: number; head_sha: string; question: string; answer: number }) =>
    post<ExamView>(`${examPath(owner, name, pr)}/check`, body),
  bypassExam: (owner: string, name: string, pr: string, on: boolean, body: { attempt: number; head_sha: string; question: string }) =>
    request<ExamView>(`${examPath(owner, name, pr)}/bypass`, { method: on ? 'POST' : 'DELETE', body: JSON.stringify(body) }),
  onboardings: () => request<OnboardingsView>('/onboarding'),
  onboarding: (project: string) => request<OnboardingView>(`/onboarding/${encodeURIComponent(project)}`),
  startOnboarding: (project: string, body: OnboardingStartRequest) =>
    post<OnboardingAccepted>(`/onboarding/${encodeURIComponent(project)}`, body),
  confirmOnboarding: (project: string, revision: string) =>
    post<IntentAccepted>(`/onboarding/${encodeURIComponent(project)}/confirm`, { revision }),
  skipOnboardingInspection: (project: string, revision: string) =>
    post<OnboardingAccepted>(`/onboarding/${encodeURIComponent(project)}/skip-inspection`, { revision }),
  resumeOnboarding: (project: string) =>
    request<IntentAccepted>(`/onboarding/${encodeURIComponent(project)}/resume`, { method: 'POST' }),
  boardSnapshot: () => request<components['schemas']['BoardSnapshot']>('/board/snapshot'),
  board: () => request<BoardView>('/board'),
  projects: () => request<ProjectsView>('/projects'),
  taskDetail: (repository: string, issue: number) =>
    request<TaskDetail>(`/task/${repository}/${issue}`),
  taskHistory: (repository: string, issue: number, lines = 2000) =>
    request<PaneHistory>(`/task/${repository}/${issue}/history?lines=${lines}`),
  usage: () => request<UsageView>('/usage'),
  failures: () => request<FailuresView>('/failures'),
  history: (limit = 200) => request<HistoryView>(`/history?limit=${limit}`),
  pendingIntents: () => request<PendingIntentsView>('/pending-intents'),
  // Queue actions — applied immediately, 200 or 422. Issue-only: the queue
  // (GitHub project board rank) has no per-repository route.
  queueBoost: (issue: number, amount: number) =>
    post<QueueActionResult>('/queue/boost', { issue, amount }),
  queueNext: (issue: number, force: boolean) =>
    post<QueueActionResult>('/queue/next', { issue, force }),
  queueReady: (issue: number) => post<QueueActionResult>('/queue/ready', { issue }),
  // Priority mode — applied immediately, 200 or 422 with the reason.
  setPriority: (mode: string) => post<PrioritySet>('/priority', { mode }),
  // Model settings — stored immediately (200 or 422 with the reason); the
  // dispatcher reads them on its next pass.
  modelSettings: () => request<ModelSettingsView>('/settings/models'),
  // `revision` is the one the edited view carried: a stale one gets 409.
  saveModelSettings: (revision: string, models: ModelsSetting) =>
    put<ModelSettingsView>('/settings/models', { revision, models } satisfies ModelsSave),
  resetModelSettings: (revision: string) =>
    request<ModelSettingsView>(`/settings/models?revision=${encodeURIComponent(revision)}`, { method: 'DELETE' }),
  // Intent actions — 202 accepted, applied by the next dispatcher pass.
  reply: (repository: string, issue: number, text: string) =>
    post<IntentAccepted>(`/task/${repository}/${issue}/reply`, { text }),
  // keepalive: a pagehide flush still reaches the server while the page unloads.
  answers: (repository: string, issue: number, body: components['schemas']['AnswersReq']) =>
    request<IntentAccepted>(`/task/${repository}/${issue}/answers`,
      { method: 'POST', body: JSON.stringify(body), keepalive: true }),
  park: (repository: string, issue: number) =>
    post<IntentAccepted>(`/task/${repository}/${issue}/park`, {}),
  kill: (repository: string, issue: number) =>
    post<IntentAccepted>(`/task/${repository}/${issue}/kill`, {}),
  // No _require_task server-side: a backlog card with no task file cancels too.
  cancel: (repository: string, issue: number) =>
    post<IntentAccepted>(`/task/${repository}/${issue}/cancel`, {}),
  retry: (repository: string, issue: number) =>
    post<IntentAccepted>(`/task/${repository}/${issue}/retry`, {}),
  resume: (repository: string, issue: number, options: ResumeOptions = {}) =>
    post<IntentAccepted>(`/task/${repository}/${issue}/resume`, {
      ...(options.text ? { text: options.text } : {}),
      ...(options.model ? { model: options.model } : {}),
      ...(options.bypassUsage ? { bypass_usage: true } : {}),
    }),
  forceRun: (repository: string, issue: number, options: ResumeOptions = {}) =>
    post<QueueActionResult>(`/task/${repository}/${issue}/run`, {
      ...(options.model ? { model: options.model } : {}),
      ...(options.bypassUsage ? { bypass_usage: true } : {}),
    }),
  taskDescription: (repository: string, issue: number) =>
    request<IssueDescription>(`/task/${repository}/${issue}/description`),
  taskArtifacts: (repository: string, issue: number) =>
    request<ArtifactsView>(`/task/${repository}/${issue}/artifacts`),
  taskRequest: (repository: string, issue: number) =>
    request<OperatorRequest | null>(`/task/${repository}/${issue}/request`),
  taskDelivery: (repository: string, issue: number) =>
    request<Delivery | null>(`/task/${repository}/${issue}/delivery`),
}
