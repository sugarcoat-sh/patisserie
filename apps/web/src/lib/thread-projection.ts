import { pageOf, turnTimings, workedMs, type BackgroundTask, type Envelope, type Item, type ThreadMeta, type TurnTiming, type UserInput } from '@patisserie/core'

import type { ArtifactPart, Message, MessagePart, PagePart, QuestionPart, SecretPart, ToolKind, ToolState } from '@/services/messages'
import type { ThreadStatus } from '@/services/threads'

/*
 * How a node's thread events become what the chat shows. Pure functions: the events and live
 * items in, messages out, so the same events always render the same conversation.
 *
 * A turn reads as the user's message followed by one assistant message holding every item the
 * agent produced, in order. Steering adds another user message mid-turn, which splits it. The last
 * message of a finished turn says how it ended and how long it took.
 */

/** Approvals waiting on the user, by the item (tool call) they're about */
export type PendingApprovals = Map<string, string>

/** What goes in the conversation, in order: the agent's items, and its requests for secrets and questions */
type Entry =
  | { item: Item; id: string; at: number; turnId: string; completedAt?: number }
  | { secret: SecretPart; at: number; turnId: string }
  | { question: QuestionPart; at: number; turnId: string }

export function projectMessages(threadId: string, events: Envelope[], live: Map<string, Item>, approvals: PendingApprovals): Message[] {
  const items = new Map<string, Entry>()
  /**
   * The entry each item id means now. Ids once started over whenever pi or Antigravity was started again:
   * one that's done and starts anew in a later turn is another item, not the old one changed
   */
  const latest = new Map<string, string>()
  const turns = turnTimings(events)
  /** Turns the agent started itself: no message of the user's begins them, so their first reply says why */
  const woken = new Set<string>()
  /** Turns that only compacted the conversation */
  const compactions = new Set<string>()
  /**
   * Questions, by request id; and those asked by a tool call (Claude's AskUserQuestion), by the call,
   * which they're shown in place of. The question can come before its call (the harness asks while
   * its call is still on its way), so until the call comes it stands on its own, and moves when it does
   */
  const questions = new Map<string, QuestionPart>()
  const asking = new Map<string, QuestionPart>()
  const awaitingCall = new Map<string, QuestionPart>()
  /** What each page saved last, by its item */
  const pageStates = new Map<string, unknown>()
  for (const event of events) {
    if (event.type === 'turn.started' && event.origin === 'harness') woken.add(event.turnId)
    if (event.type === 'turn.started' && event.origin === 'compact') compactions.add(event.turnId)
    if (event.type === 'page.state') {
      pageStates.set(event.itemId, event.state)
      continue
    }
    if (event.type === 'question.asked') {
      const question: QuestionPart = { type: 'question', requestId: event.requestId, questions: event.questions, state: 'waiting' }
      questions.set(event.requestId, question)
      if (event.itemId && items.has(event.itemId)) asking.set(event.itemId, question)
      else {
        items.set(`question:${event.requestId}`, { question, at: event.ts, turnId: event.turnId ?? `question:${event.requestId}` })
        if (event.itemId) awaitingCall.set(event.itemId, question)
      }
      continue
    }
    if (event.type === 'question.answered') {
      const question = questions.get(event.requestId)
      if (!question) continue
      question.state = event.unanswered ? 'unanswered' : 'answered'
      question.answers = { answers: event.answers, ...(event.unanswered ? { unanswered: event.unanswered } : {}) }
      continue
    }
    if (event.type === 'secret.requested') {
      const secret: SecretPart = { type: 'secret', requestId: event.requestId, name: event.name, reason: event.reason, state: 'waiting' }
      // Asked between turns: a message of its own
      items.set(`secret:${event.requestId}`, { secret, at: event.ts, turnId: event.turnId ?? `secret:${event.requestId}` })
      continue
    }
    if (event.type === 'secret.resolved') {
      const entry = items.get(`secret:${event.requestId}`)
      if (entry && 'secret' in entry) entry.secret = { ...entry.secret, state: event.provided ? 'provided' : 'declined' }
      continue
    }
    if (event.type !== 'item.started' && event.type !== 'item.completed') continue
    const early = awaitingCall.get(event.item.id)
    if (early) {
      awaitingCall.delete(event.item.id)
      items.delete(`question:${early.requestId}`)
      asking.set(event.item.id, early)
    }
    let id = latest.get(event.item.id) ?? event.item.id
    const known = items.get(id)
    if (event.type === 'item.started' && known && 'item' in known && known.completedAt !== undefined && known.turnId !== event.turnId) {
      id = `${event.item.id}@${event.turnId}`
      latest.set(event.item.id, id)
    }
    const at = items.get(id)?.at ?? event.ts
    items.set(id, { item: event.item, id, at, turnId: event.turnId, completedAt: event.type === 'item.completed' ? event.ts : undefined })
  }

  const messages: Message[] = []
  /** Each turn's last message, where its footer goes */
  const lastOfTurn = new Map<string, Message>()
  const reply = (id: string, at: number, turnId: string): Message => {
    const message: Message = { id, threadId, parentId: messages.at(-1)?.id ?? null, role: 'assistant', parts: [], createdAt: at, turnId, turnDone: Boolean(turns.get(turnId)?.ended) }
    if (woken.has(turnId) && !lastOfTurn.has(turnId)) message.woken = true
    if (compactions.has(turnId)) message.compaction = true
    messages.push(message)
    return message
  }

  for (const entry of items.values()) {
    if ('secret' in entry || 'question' in entry) {
      const part = 'secret' in entry ? entry.secret : expired(entry.question, turns.get(entry.turnId)?.ended)
      const last = messages.at(-1)
      const message = last?.role === 'assistant' && last.turnId === entry.turnId ? last : reply(part.requestId, entry.at, entry.turnId)
      message.parts.push(part)
      lastOfTurn.set(entry.turnId, message)
      continue
    }
    const { item, id, at, turnId, completedAt } = entry
    const ended = turns.get(turnId)?.ended
    const streaming = (latest.get(item.id) ?? item.id) === id ? live.get(item.id) : undefined
    const current = settled(streaming ?? item, ended)
    if (current.kind === 'user_message') {
      messages.push({ id: item.id, threadId, parentId: messages.at(-1)?.id ?? null, role: 'user', parts: current.content.map(inputPart), createdAt: at })
    } else {
      const last = messages.at(-1)
      const message = last?.role === 'assistant' && last.turnId === turnId ? last : reply(id, at, turnId)
      const question = asking.get(item.id)
      if (question) message.parts.push(expired(question, ended))
      // An approval can't still be waiting once its turn is over
      else message.parts.push(itemPart(current, ended ? undefined : approvals.get(item.id), completedAt === undefined ? undefined : completedAt - at))
      const artifact = artifactOf(current)
      if (artifact) message.parts.push(artifact)
    }
    lastOfTurn.set(turnId, messages.at(-1)!)
  }

  for (const [turnId, timing] of turns) {
    const { ended } = timing
    if (!ended) continue
    let last = lastOfTurn.get(turnId)
    // Nothing from the agent (it failed before replying, say): an empty reply carries the footer
    if (!last || last.role === 'user') {
      const after = last ? messages.indexOf(last) + 1 : messages.length
      last = {
        id: `${turnId}:end`, threadId, parentId: last?.id ?? null, role: 'assistant', parts: [], createdAt: ended.at, turnId, turnDone: true,
        ...(woken.has(turnId) && !last ? { woken: true } : {}), ...(compactions.has(turnId) ? { compaction: true } : {}),
      }
      messages.splice(after, 0, last)
    }
    last.turn = { status: ended.status, durationMs: workedMs(timing), error: ended.error, ...(ended.usage ? { usage: ended.usage } : {}) }
  }
  groupPages(messages, pageStates)
  return messages
}

/**
 * Pages showing the same file are versions of one page: each gets them all, in order, and what each
 * saved. One with no file (from a node before versions) is a page of its own
 */
function groupPages(messages: Message[], states: Map<string, unknown>): void {
  const bySource = new Map<string, PagePart[]>()
  const pages: PagePart[] = []
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type !== 'page') continue
      if (states.has(part.id)) part.saved = states.get(part.id)
      pages.push(part)
      const key = part.source ?? `page:${part.id}`
      bySource.set(key, [...bySource.get(key) ?? [], part])
    }
  }
  for (const part of pages) {
    part.versions = (bySource.get(part.source ?? `page:${part.id}`) ?? [part]).map(({ id, path, title, saved }) => ({ id, path, title, saved }))
  }
}

/** A question still waiting when its turn has ended never got its answer: the agent stopped waiting (a restart, say) */
function expired(question: QuestionPart, ended: TurnTiming['ended']): QuestionPart {
  return question.state === 'waiting' && ended ? { ...question, state: 'unanswered', answers: { answers: {}, unanswered: 'expired' } } : question
}

/** claude.ai's links to an artifact: claude.ai/artifact/{id} or claude.ai/code/artifact/{uuid} */
const ARTIFACT_URL = /https:\/\/claude\.ai\/(?:code\/)?artifact\/[\w-]+/

/** A page Claude published with Claude Code's Artifact tool (`publish`, the default action): a link to it */
function artifactOf(item: Item): ArtifactPart | undefined {
  if (item.kind !== 'tool_call' || item.server || item.name !== 'Artifact' || item.status !== 'completed' || item.isError) return undefined
  const input = asRecord(item.input)
  if (input.action !== undefined && input.action !== 'publish') return undefined
  const url = ARTIFACT_URL.exec(typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''))?.[0]
  if (!url) return undefined
  const file = typeof input.file_path === 'string' ? input.file_path.split('/').at(-1) : undefined
  const title = (typeof input.title === 'string' && input.title) || file?.replace(/\.[^.]+$/, '') || 'Artifact'
  return { type: 'artifact', id: `${item.id}:artifact`, url, title }
}

/**
 * An item still in progress when its turn has ended never got its own ending (the node restarted
 * mid-command, say): it ended with the turn
 */
function settled(item: Item, ended: TurnTiming['ended']): Item {
  if (item.status !== 'in_progress' || !ended) return item
  return { ...item, status: ended.status === 'completed' ? 'completed' : 'failed' }
}

/** What the user sent, as shown: an attached file as the file (read from the thread's folder), not the text telling the agent of it */
function inputPart(input: UserInput): MessagePart {
  if (input.type === 'image') return { type: 'media', url: `data:${input.mimeType};base64,${input.data}`, mimeType: input.mimeType }
  const { file } = input
  if (file && typeof file.path === 'string') return { type: 'media', url: '', mimeType: file.mimeType || 'application/octet-stream', alt: file.name, path: file.path, size: file.size }
  return { type: 'text', text: input.text }
}

/** `durationMs`: how long the item took, once it's done */
function itemPart(item: Item, approvalId: string | undefined, durationMs: number | undefined): MessagePart {
  const tool = (kind: ToolKind, name: string, input: Record<string, unknown>, output?: unknown, extra: Partial<Extract<MessagePart, { type: 'tool' }>> = {}): MessagePart => ({
    type: 'tool',
    id: item.id,
    kind,
    name,
    input,
    output: output === undefined || output === null ? undefined : typeof output === 'string' ? output : JSON.stringify(output, null, 2),
    state: toolState(item, approvalId),
    approvalId,
    durationMs,
    ...extra,
  })
  /** What the harness itself was given, when it says (Claude's edits carry the old and new text) */
  const rawInput = asRecord((item.raw as { input?: unknown } | undefined)?.input ?? {})

  switch (item.kind) {
    case 'assistant_message': return { type: 'text', text: item.text }
    case 'reasoning': return { type: 'reasoning', text: item.text ?? item.summary ?? '', durationMs }
    case 'notice': return item.code === 'container_rebuilt' || item.code === 'compacted'
      ? {
          type: 'notice', id: item.id, code: item.code, text: item.text,
          state: item.status === 'in_progress' ? 'working' : item.status === 'failed' ? 'error' : 'done',
          ...(item.compaction ? { compaction: item.compaction } : {}),
        }
      : { type: 'text', text: item.text }
    case 'user_message': return { type: 'text', text: '' }
    case 'command': return tool('command', 'Bash', { command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) }, item.output, item.exitCode === undefined ? {} : { exitCode: item.exitCode })
    case 'file_change': return tool('edit', 'Edit', { ...rawInput, file: item.changes.map((change) => change.path).join(', ') }, undefined, { changes: item.changes })
    case 'tool_call': {
      const page = pageOf(item)
      if (page) return { type: 'page', id: item.id, path: page.path, title: page.title, state: 'done', ...(page.source ? { source: page.source } : {}) }
      const name = item.server ? `${item.server}/${item.name}` : item.name
      return tool(item.server ? 'tool' : toolKindOf(item.name), name, asRecord(item.input), item.output)
    }
    case 'web_search': return tool('web', 'WebSearch', { query: item.query }, item.results)
    case 'plan': return tool('plan', 'Plan', { steps: item.steps.map((step) => `${step.status === 'done' ? '✓' : '·'} ${step.text}`).join('\n') }, undefined, { steps: item.steps })
    case 'subagent': return tool('subagent', 'Task', { description: item.description, ...rawInput })
    case 'image': return {
      type: 'image', id: item.id, source: item.source, path: item.path, caption: item.caption,
      state: item.status === 'in_progress' ? 'working' : item.status === 'failed' || item.error || !item.path ? 'error' : 'done',
      ...(item.error ? { error: item.error } : !item.path && item.status !== 'in_progress' ? { error: 'The image didn’t come through.' } : {}),
    }
    // A kind from a newer node: shown as a step, rather than not at all
    default: {
      const kind = (item as { kind?: unknown }).kind
      return tool('tool', typeof kind === 'string' ? kind : 'Unknown', asRecord((item as { raw?: unknown }).raw ?? {}))
    }
  }
}

/** What a harness's tool does, from its name: Claude's Read, Grep, WebFetch; Codex's and pi's lowercase ones */
export function toolKindOf(name: string): ToolKind {
  const lower = name.toLowerCase()
  if (/^(read|view|cat|open|notebookread|read_file)$/.test(lower)) return 'read'
  if (/^(glob|grep|ls|find|search|list|list_dir|list_files|codebase_search|toolsearch)$/.test(lower)) return 'search'
  if (/^(webfetch|fetch|web_fetch|websearch|web_search|browse)$/.test(lower)) return 'web'
  if (/^(write|edit|multiedit|notebookedit|apply_patch|str_replace|create)$/.test(lower)) return 'edit'
  if (/^(bash|shell|exec|exec_command|run)$/.test(lower)) return 'command'
  if (/^(todowrite|update_plan|plan)$/.test(lower)) return 'plan'
  if (/^(task|agent|spawn_agent)$/.test(lower)) return 'subagent'
  return 'tool'
}

function toolState(item: Item, approvalId: string | undefined): ToolState {
  if (approvalId) return 'awaiting-approval'
  return item.status === 'in_progress' ? 'running' : item.status === 'failed' ? 'error' : 'done'
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : { input: value }

/**
 * Whether something the agent left running keeps its thread running once the turn is over: a monitor,
 * a background subagent, anything that wakes the agent when it has news. A background command doesn't:
 * it's as likely a dev server, which never ends, as a build, and a thread would spin for as long as it ran
 */
export const keepsThreadRunning = (task: BackgroundTask): boolean => task.kind !== 'local_bash'

/** The status dot for a thread, from what its node reports */
export function threadStatus(meta: Pick<ThreadMeta, 'activity' | 'lastTurn' | 'background'>): ThreadStatus {
  if (meta.activity === 'awaiting_approval') return 'attention'
  if (meta.activity !== 'idle') return 'running'
  // Its turn is over, but the agent isn't done until what it's waiting on wakes it (even after a failed turn)
  if (meta.background?.some(keepsThreadRunning)) return 'running'
  if (meta.lastTurn === 'failed') return 'error'
  return meta.lastTurn ? 'done' : 'idle'
}
