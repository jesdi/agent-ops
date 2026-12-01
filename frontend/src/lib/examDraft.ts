import type { ExamAttempt, ExamQuestion, ExamView } from './api'

/** The operator's answers, by question id. */
export type Answers = Record<string, number | string>

type QuestionIdentity = [id: string, type: string, prompt: string, options: string[] | null]

/** Which open exam this is, of which repo and PR. A restarted exam can have the same attempt and head SHA with other
 *  questions, so its questions count too, in order and in full. Chat, tips and `assisted` don't. */
export type ExamIdentity = { repo: string; pr: number; attempt: number; head_sha: string; questions: QuestionIdentity[] }

const questionSet = (questions: ExamQuestion[]): QuestionIdentity[] =>
  questions.map((q) => [q.id, q.type, q.prompt, q.options ?? null])

export function examIdentity(data: ExamView, exam: NonNullable<ExamView['exam']>): ExamIdentity {
  return {
    repo: data.repo, pr: data.pr, attempt: data.attempt, head_sha: data.head_sha ?? '', questions: questionSet(exam.questions),
  }
}

/** The identity as one string: equal only for the same exam. */
export const identityKey = ({ repo, pr, attempt, head_sha, questions }: ExamIdentity) =>
  JSON.stringify([repo, pr, attempt, head_sha, questions])

export const sameExam = (a: ExamIdentity, b: ExamIdentity) => identityKey(a) === identityKey(b)

const submittedKey = (attempt: number, questions: QuestionIdentity[]) => JSON.stringify([attempt, questions])

/** A submitted attempt's identity as one string, within its PR. Its head SHA can change, so it isn't part of it. */
export const attemptKey = ({ attempt, questions }: ExamAttempt) => submittedKey(attempt, questionSet(questions))

/** Whether `data` lists this exam as submitted. */
export const isSubmitted = ({ attempt, questions }: ExamIdentity, data: ExamView) =>
  data.attempts.some((a) => attemptKey(a) === submittedKey(attempt, questions))

/** What `data` says of the answers to an exam: the first rule that applies. They are submitted; or, if an exam is open, it
 *  is the same one or a different one; otherwise they wait, as the same one may open again. */
export function standingOf(exam: ExamIdentity, data: ExamView): 'submitted' | 'same' | 'different' | 'waiting' {
  if (isSubmitted(exam, data)) return 'submitted'
  if (!data.exam) return 'waiting'
  return sameExam(exam, examIdentity(data, data.exam)) ? 'same' : 'different'
}

/** Whether a question is answered: an option is chosen, or text is typed. */
export const isAnswer = (answer: number | string | undefined) => answer !== undefined && answer !== ''

/** The answer to a question. Its id can be the name of a built-in property, such as `constructor`. */
export const answerTo = <T>(answers: Record<string, T>, question: string) =>
  (Object.hasOwn(answers, question) ? answers[question] : undefined)

export const hasAnswers = (answers: Answers) => Object.values(answers).some(isAnswer)

/** The unsent answers to one exam. This browser stores at most one for each repo and PR, which are in its key. */
export type Draft = { exam: ExamIdentity; answers: Answers }

const storageKey = ({ repo, pr }: Pick<ExamIdentity, 'repo' | 'pr'>) => `agent-ops:exam-draft:v1:${repo}#${pr}`

/** A draft as it is stored: its identity and shape are checked, but each answer still has to be (`validAnswers`). */
export type StoredDraft = { exam: ExamIdentity; answers: Record<string, unknown> }

/** Uses this browser's storage. Drafts are optional, so when it can't be used, or holds no JSON, the result is undefined. */
function withStorage<T>(action: (storage: Storage) => T): T | undefined {
  try {
    return action(window.localStorage)   // even reading this property can throw
  } catch {
    return undefined
  }
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''

const isStrings = (value: unknown) => Array.isArray(value) && value.every((v) => typeof v === 'string')

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const isQuestion = (value: unknown) =>
  Array.isArray(value) && value.length === 4 && isStrings(value.slice(0, 3)) && (value[3] === null || isStrings(value[3]))

const isIdentity = ({ attempt, head_sha, questions }: Record<string, unknown>) =>
  Number.isInteger(attempt) && isText(head_sha) && Array.isArray(questions) && questions.every(isQuestion)

const isStoredAnswers = (value: unknown) =>
  isObject(value) && Object.values(value).some((answer) => typeof answer === 'number' || isText(answer))

const isStored = (value: unknown): value is Omit<ExamIdentity, 'repo' | 'pr'> & Pick<StoredDraft, 'answers'> =>
  isObject(value) && isIdentity(value) && isStoredAnswers(value.answers)

/** The stored draft of a repo and PR, whichever exam it is for. Damaged data counts as no draft. */
function readDraft(of: Pick<ExamIdentity, 'repo' | 'pr'>): StoredDraft | null {
  const stored: unknown = withStorage((storage) => JSON.parse(storage.getItem(storageKey(of)) ?? 'null'))
  if (!isStored(stored)) return null
  const { attempt, head_sha, questions, answers } = stored
  return { exam: { repo: of.repo, pr: of.pr, attempt, head_sha, questions }, answers }
}

/** Deletes the stored draft if it is for `exam`. */
export function deleteDraft(exam: ExamIdentity) {
  const stored = readDraft(exam)
  if (stored && sameExam(stored.exam, exam)) withStorage((storage) => storage.removeItem(storageKey(exam)))
}

/** Stores the whole draft in place of any other of its repo and PR; with no answers, deletes it instead. */
export function saveDraft({ exam, answers }: Draft) {
  if (!hasAnswers(answers)) return deleteDraft(exam)
  const { attempt, head_sha, questions } = exam
  withStorage((storage) => storage.setItem(storageKey(exam), JSON.stringify({ attempt, head_sha, questions, answers })))
}

/** Deletes the stored draft if it is for `exam`, and stores the page's answers, if there are any. */
function replaceDraft(exam: ExamIdentity, page: Draft | null) {
  deleteDraft(exam)
  if (page) saveDraft(page)
}

/** Checks the stored draft against `data`, after a read of it: is its attempt submitted, then is another exam open? Either
 *  way it gives way to the page's answers to the open exam (`page`, null when none is open), if there are any.
 *  Returns the draft as it was stored, or null when there was none or its attempt is submitted. */
export function checkDraft(data: ExamView, page: Draft | null): StoredDraft | null {
  const stored = readDraft(data)
  if (!stored) return null
  const submitted = isSubmitted(stored.exam, data)
  if (submitted || (page && !sameExam(stored.exam, page.exam))) replaceDraft(stored.exam, page)
  return submitted ? null : stored
}

/** Whether `answer` can be one to this question: the number of one of its options, or text that isn't empty. */
const isValid = ([, type, , options]: QuestionIdentity, answer: unknown): answer is number | string =>
  type === 'choice' ? (options ?? []).some((_, i) => i === answer) : isText(answer)

/** The draft's answers to its exam's own questions, without those that can't be one. */
export function validAnswers({ exam, answers }: StoredDraft): Answers {
  return Object.fromEntries(exam.questions.flatMap((q) => {
    const answer = answerTo(answers, q[0])
    return isValid(q, answer) ? [[q[0], answer]] : []
  }))
}
