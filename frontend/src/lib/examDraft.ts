import type { ExamQuestion, ExamView } from './api'

/** The operator's answers, by question id. */
export type Answers = Record<string, number | string>

type QuestionIdentity = [id: string, type: string, prompt: string, options: string[] | null]

/** Which open exam of one repo and PR this is. A restarted exam can have the same attempt and head SHA with other
 *  questions, so its questions count too, in order and in full. Chat, tips and `assisted` don't. */
export type ExamIdentity = { attempt: number; head_sha: string; questions: QuestionIdentity[] }

const questionSet = (questions: ExamQuestion[]): QuestionIdentity[] =>
  questions.map((q) => [q.id, q.type, q.prompt, q.options ?? null])

export function examIdentity(data: ExamView, exam: NonNullable<ExamView['exam']>): ExamIdentity {
  return { attempt: data.attempt, head_sha: data.head_sha ?? '', questions: questionSet(exam.questions) }
}

/** The identity as one string: equal only for the same exam. */
export const identityKey = ({ attempt, head_sha, questions }: ExamIdentity) => JSON.stringify([attempt, head_sha, questions])

/** Whether `data` lists this exam as submitted. Its head SHA can change after that, so it isn't compared. */
export function isSubmitted({ attempt, questions }: ExamIdentity, data: ExamView) {
  const submitted = data.attempts.find((a) => a.attempt === attempt)
  return submitted !== undefined && JSON.stringify(questionSet(submitted.questions)) === JSON.stringify(questions)
}

/** Whether a question is answered: an option is chosen, or text is typed. */
export const isAnswer = (answer: number | string | undefined) => answer !== undefined && answer !== ''

export const hasAnswers = (answers: Answers) => Object.values(answers).some(isAnswer)
