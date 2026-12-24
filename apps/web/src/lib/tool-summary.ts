import type { MessagePart, ToolKind, ToolPart } from '@/services/messages'

import { toolKindOf } from './thread-projection'

/*
 * Tool calls in words: one line per call ("Read src/a.ts", "Ran npm test") and one per run of calls
 * ("Ran 3 commands, read 4 files"). How a finished turn's work is told in one line, too.
 */

export const kindOf = (part: ToolPart): ToolKind => part.kind ?? toolKindOf(part.name)

const str = (value: unknown) => (typeof value === 'string' ? value : value === undefined || value === null ? '' : JSON.stringify(value))

/** The input naming what a call worked on */
function target(part: ToolPart): string {
  const input = part.input
  const value = input.command ?? input.file_path ?? input.path ?? input.file ?? input.notebook_path ?? input.pattern
    ?? input.query ?? input.url ?? input.description ?? input.prompt ?? input.server ?? Object.values(input)[0]
  return str(value).split('\n')[0] ?? ''
}

/** Paths shown shorter: the last two segments */
export function shortPath(path: string): string {
  const parts = path.split('/').filter(Boolean)
  return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : path
}

export type ToolLine = { verb: string; target: string; /** The target is a path */ path?: string; mono: boolean }

/** One call as a line: what it did, and to what */
export function describeTool(part: ToolPart): ToolLine {
  const running = part.state === 'running' || part.state === 'awaiting-approval'
  const what = target(part)
  switch (kindOf(part)) {
    case 'command': return { verb: running ? 'Running' : 'Ran', target: what, mono: true }
    case 'read': return { verb: running ? 'Reading' : 'Read', target: shortPath(what), path: what, mono: true }
    case 'edit': {
      const files = part.changes?.map((change) => change.path) ?? what.split(', ')
      const created = part.changes?.length === 1 && part.changes[0]!.op === 'add'
      const verb = created ? (running ? 'Creating' : 'Created') : running ? 'Editing' : 'Edited'
      return files.length === 1
        ? { verb, target: shortPath(files[0]!), path: files[0], mono: true }
        : { verb, target: `${files.length} files`, mono: false }
    }
    case 'search': return { verb: running ? 'Searching' : 'Searched', target: what, mono: true }
    case 'web': return { verb: part.name === 'WebFetch' || part.input.url ? (running ? 'Fetching' : 'Fetched') : running ? 'Searching the web for' : 'Searched the web for', target: what, mono: false }
    case 'plan': {
      const steps = part.steps ?? []
      const done = steps.filter((step) => step.status === 'done').length
      return { verb: 'Updated the plan', target: steps.length ? `${done}/${steps.length} done` : '', mono: false }
    }
    case 'subagent': return { verb: running ? 'Delegating' : 'Delegated', target: what, mono: false }
    default: return { verb: part.name, target: what, mono: true }
  }
}

const COUNTS: Record<ToolKind, [one: string, many: (n: number) => string]> = {
  command: ['ran a command', (n) => `ran ${n} commands`],
  read: ['read a file', (n) => `read ${n} files`],
  edit: ['edited a file', (n) => `edited ${n} files`],
  search: ['searched once', (n) => `searched ${n} times`],
  web: ['looked something up online', (n) => `looked ${n} things up online`],
  plan: ['updated the plan', () => 'updated the plan'],
  subagent: ['delegated a task', (n) => `delegated ${n} tasks`],
  tool: ['used a tool', (n) => `used ${n} tools`],
}
const ORDER: ToolKind[] = ['edit', 'command', 'read', 'search', 'web', 'subagent', 'tool', 'plan']

/** A run of calls in one line: "Edited 2 files, ran 3 commands" */
export function summarizeTools(parts: ToolPart[]): string {
  const counts = new Map<ToolKind, number>()
  const edited = new Set<string>()
  for (const part of parts) {
    const kind = kindOf(part)
    if (kind === 'edit') {
      for (const path of part.changes?.map((change) => change.path) ?? [target(part)]) edited.add(path)
      counts.set('edit', edited.size)
    } else counts.set(kind, (counts.get(kind) ?? 0) + 1)
  }
  const phrases = ORDER.flatMap((kind) => {
    const n = counts.get(kind)
    if (!n) return []
    const [one, many] = COUNTS[kind]
    return [n === 1 ? one : many(n)]
  })
  const sentence = phrases.join(', ')
  return sentence.charAt(0).toUpperCase() + sentence.slice(1)
}

/** A finished turn's steps in one line: "Thought 3 times, edited 2 files, ran 4 commands" */
export function summarizeWork(parts: MessagePart[]): string {
  const tools = parts.filter((part): part is ToolPart => part.type === 'tool')
  const thoughts = parts.filter((part) => part.type === 'reasoning').length
  const said = parts.filter((part) => part.type === 'text' && part.text.trim()).length
  const bits = [
    tools.length ? summarizeTools(tools) : '',
    said ? (said === 1 ? '1 message' : `${said} messages`) : '',
  ].filter(Boolean)
  if (!bits.length) return thoughts ? (thoughts === 1 ? 'Thought it through' : `Thought ${thoughts} times`) : ''
  return bits.join(', ').replace(/^./, (first) => first.toUpperCase())
}

/** A step in a run of work: a tool call, or the thinking between calls */
export type Step = { part: ToolPart | Extract<MessagePart, { type: 'reasoning' }>; index: number }

/**
 * A message's parts in runs: tool calls next to each other, with any thinking between them, go
 * together; everything else stands alone. `index` is where each part sits in the message, for
 * approving the right one
 */
export type Segment =
  | { type: 'part'; part: MessagePart; index: number }
  | { type: 'tools'; steps: Step[]; tools: ToolPart[] }

export function segment(parts: MessagePart[], offset = 0): Segment[] {
  const segments: Segment[] = []
  let run: Step[] = []
  const flush = () => {
    const tools = run.flatMap((step) => (step.part.type === 'tool' ? [step.part] : []))
    if (tools.length) segments.push({ type: 'tools', steps: run, tools })
    else for (const step of run) if (step.part.type !== 'reasoning' || step.part.text.trim()) segments.push({ type: 'part', ...step })
    run = []
  }
  parts.forEach((part, at) => {
    if (part.type === 'tool' || part.type === 'reasoning') run.push({ part, index: at + offset })
    else {
      flush()
      segments.push({ type: 'part', part, index: at + offset })
    }
  })
  flush()
  return segments
}

/** The same runs, each one that's no different from `before` being the very same object: what shows it needn't be drawn again */
export function keepSame(segments: Segment[], before: Segment[] | undefined): Segment[] {
  return segments.map((segment, index) => {
    const old = before?.[index]
    if (!old) return segment
    if (segment.type === 'part') return old.type === 'part' && old.part === segment.part && old.index === segment.index ? old : segment
    const same = old.type === 'tools' && old.steps.length === segment.steps.length
      && old.steps.every((step, at) => step.part === segment.steps[at]!.part && step.index === segment.steps[at]!.index)
    return same ? old : segment
  })
}

/** Where a finished message's reply starts: the text (and pictures, pages and artifacts) after its last step */
export function replyStart(parts: MessagePart[]): number {
  let start = parts.length
  // What linting found comes after the reply, which goes on being one
  const isReply = (part: MessagePart) => ['text', 'media', 'image', 'page', 'artifact'].includes(part.type) || (part.type === 'notice' && part.code === 'lint')
  while (start > 0 && isReply(parts[start - 1]!)) start--
  return start
}

/** An image the agent made or a tool gave it, which stays in sight when the work around it folds */
export const isShownImage = (part: MessagePart) => part.type === 'image' && part.source !== 'viewed'
