import type { Question, QuestionAnswers } from '@patisserie/core'

/*
 * Questions the agent asks the user. Claude and Codex have tools of their own for it, which their
 * adapters turn into `question.asked`; any harness can also run `meshd ask-user`, which waits for the
 * answer and prints it.
 */

export const ASK_USAGE = `Usage: meshd ask-user [options] <question…>
  --option "<label>[: what it means]"   an answer to pick from (2 or more); repeat for each
  --multi            more than one may be picked
  --only-options     the user can't write an answer of their own
  --header <label>   a short label for the question, such as "Library"
  --wait <id>        keep waiting for the answer to a question asked before`

/** How long `meshd ask-user` waits for the user before saying it's still waiting: inside a harness's usual command timeout */
export const ASK_WAIT_MS = 100_000

/** At most this many options, and this long a question, from `meshd ask-user` */
const MAX_OPTIONS = 10
const MAX_TEXT = 2_000

export type AskArgs = { wait: string } | { question: Question }

export function parseAskArgs(argv: string[]): AskArgs {
  const question: Question = { id: 'answer', question: '', options: [] }
  const words: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    const value = () => {
      const next = argv[++index]
      if (next === undefined) throw new Error(`${arg} needs a value\n\n${ASK_USAGE}`)
      return next
    }
    switch (arg) {
      case '--option': {
        const [label = '', ...rest] = value().split(':')
        const description = rest.join(':').trim()
        if (!label.trim()) throw new Error(`An option needs a label\n\n${ASK_USAGE}`)
        question.options.push({ label: label.trim().slice(0, MAX_TEXT), ...(description ? { description: description.slice(0, MAX_TEXT) } : {}) })
        break
      }
      case '--multi': question.multiSelect = true; break
      case '--only-options': question.noOther = true; break
      case '--header': question.header = value().slice(0, 40); break
      case '--wait': return { wait: value() }
      case '--': words.push(...argv.slice(index + 1)); index = argv.length; break
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n\n${ASK_USAGE}`)
        words.push(arg)
    }
  }
  question.question = words.join(' ').trim().slice(0, MAX_TEXT)
  if (!question.question) throw new Error(`What's the question?\n\n${ASK_USAGE}`)
  if (question.options.length === 1) throw new Error(`Give at least two options, or none for the user to write an answer\n\n${ASK_USAGE}`)
  if (question.options.length > MAX_OPTIONS) throw new Error(`At most ${MAX_OPTIONS} options`)
  if (question.noOther && question.options.length === 0) throw new Error(`--only-options needs options to pick from\n\n${ASK_USAGE}`)
  return { question }
}

/**
 * An answer as the app sent it, kept to the questions asked: lists of strings, each at most so long.
 * A question with options only, and none of them picked, is skipped
 */
export function cleanAnswers(questions: Question[], given: QuestionAnswers): QuestionAnswers {
  const unanswered = given.unanswered && ['dismissed', 'replied_in_chat', 'expired'].includes(given.unanswered) ? given.unanswered : undefined
  if (unanswered) return { answers: {}, unanswered }
  const answers: Record<string, string[]> = {}
  for (const question of questions) {
    const raw = given.answers?.[question.id]
    const values = (Array.isArray(raw) ? raw : []).filter((value): value is string => typeof value === 'string').map((value) => value.trim().slice(0, 20_000)).filter(Boolean)
    const allowed = question.noOther ? values.filter((value) => question.options.some((option) => option.label === value)) : values
    answers[question.id] = question.multiSelect ? allowed : allowed.slice(0, 1)
  }
  return { answers }
}

/** What's kept in the log of an answer: a secret question's answer goes to the agent only */
export function withoutSecrets(questions: Question[], { answers, unanswered }: QuestionAnswers): QuestionAnswers {
  const kept = Object.fromEntries(Object.entries(answers).map(([id, values]) => [id, questions.find((question) => question.id === id)?.secret ? [] : values]))
  return { answers: kept, ...(unanswered ? { unanswered } : {}) }
}

/** An answer in words, for an agent that asked with `meshd ask-user` (or any harness reading it as text) */
export function describeAnswers(questions: Question[], { answers, unanswered }: QuestionAnswers): string {
  switch (unanswered) {
    case 'dismissed': return 'The user dismissed the question without answering. Carry on as you think best, or ask them in chat.'
    case 'replied_in_chat': return 'No answer came here: a message for you came in instead, and follows.'
    case 'expired': return 'The question went unanswered.'
  }
  const said = (question: Question) => {
    const values = answers[question.id] ?? []
    return values.length ? values.join(', ') : '(no answer)'
  }
  if (questions.length === 1) return `The user answered: ${said(questions[0]!)}`
  return ['The user answered:', ...questions.map((question) => `- ${question.question} ${said(question)}`)].join('\n')
}

/** What an agent with no question tool of its own is told about asking */
export function askContext(cli: string): string {
  return `When you need the user to decide something before you can go on (a choice between approaches, a preference), you can ask with \`${cli} ask-user "<question>" --option "<label>: <what it means>" --option …\`.`
    + ' The app shows the options to pick from, and the command waits for the answer and prints it. If it says it is still waiting, run what it says to keep waiting.'
}
