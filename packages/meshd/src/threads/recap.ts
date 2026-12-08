import type { Envelope, UserInput } from '@patisserie/core'

/** About 25k tokens of conversation: enough to carry on from, short of crowding out the work */
export const RECAP_MAX_CHARS = 100_000
/** One message's share at most, so a long paste or report doesn't push the rest out */
const MESSAGE_MAX_CHARS = 8_000

/**
 * The conversation a thread had, as text for an agent taking it up in a new harness session (its
 * container was lost, and the old session with it): what the user wrote and what the agent answered,
 * with how much it did between, newest kept when it doesn't all fit. What the agent ran and read isn't
 * in it; the files it left in the thread's folder are
 */
export function recap(events: Envelope[], { maxChars = RECAP_MAX_CHARS }: { maxChars?: number } = {}): string {
  const lines: string[] = []
  let steps = 0
  const flushSteps = () => {
    if (steps > 0) lines.push(`[the agent took ${steps} ${steps === 1 ? 'step' : 'steps'}: commands, edits, tool calls]`)
    steps = 0
  }
  for (const event of events) {
    if (event.type !== 'item.completed') continue
    const { item } = event
    if (item.kind === 'user_message') {
      flushSteps()
      const text = clip(textOf(item.content))
      if (text) lines.push(`User: ${text}`)
    } else if (item.kind === 'assistant_message') {
      flushSteps()
      const text = clip(item.text.trim())
      if (text) lines.push(`Agent: ${text}`)
    } else if (item.kind !== 'reasoning' && item.kind !== 'notice') steps++
  }
  flushSteps()

  // Newest first until the budget runs out, then back in order
  const kept: string[] = []
  let used = 0
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index]!
    if (used + line.length > maxChars && kept.length > 0) {
      kept.push(`[${index + 1} earlier ${index === 0 ? 'entry' : 'entries'} left out]`)
      break
    }
    kept.push(line)
    used += line.length + 2
  }
  return kept.reverse().join('\n\n')
}

const textOf = (content: UserInput[]): string =>
  content.map((part) => (part.type === 'text' ? part.text : `[${part.mimeType} attached]`)).join('\n').trim()

const clip = (text: string): string =>
  text.length <= MESSAGE_MAX_CHARS ? text : `${text.slice(0, MESSAGE_MAX_CHARS)} […${text.length - MESSAGE_MAX_CHARS} more characters]`
