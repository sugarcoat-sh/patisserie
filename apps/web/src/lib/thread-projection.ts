import { pageOf, TurnTimings, workedMs, type BackgroundTask, type Envelope, type Item, type ThreadMeta, type TurnTiming, type UserInput } from '@patisserie/core'

import type { ArtifactPart, Message, MessagePart, PagePart, QuestionPart, SecretPart, ToolKind, ToolState } from '@/services/messages'
import type { ThreadStatus } from '@/services/threads'

/*
 * How a node's thread events become what the chat shows: the events and live items in, messages out,
 * so the same events always render the same conversation.
 *
 * A turn reads as the user's message followed by one assistant message holding every item the
 * agent produced, in order. Steering adds another user message mid-turn, which splits it. The last
 * message of a finished turn says how it ended and how long it took.
 */

/** Approvals waiting on the user, by the item (tool call) they're about */
export type PendingApprovals = Map<string, string>

/**
 * What goes in the conversation, in order: the agent's items, its requests for secrets and questions
 * (by request id), and the end of a turn that had nothing to show. `made`: its parts as last made, and what from
 */
type Entry = { at: number; turnId: string; made?: { from: unknown[]; parts: MessagePart[] } } & (
  | { item: Item; id: string; completedAt?: number }
  | { secret: SecretPart }
  | { question: string }
  | { end: true }
)

/** A thread's conversation from all its events at once (see `Projection`) */
export function projectMessages(threadId: string, events: Envelope[], live: Map<string, Item>, approvals: PendingApprovals): Message[] {
  return new Projection(threadId).messages(events, live, approvals)
}

/**
 * A thread's conversation, kept up as it grows. A reply streams in many times a second, into a thread
 * that may hold thousands of steps, so what's done isn't made again: each event is read once, turns
 * that have ended are kept as they were made until something changes them after all, and a message or
 * part with nothing new in it is the same object as last time, which tells Vue there's nothing to draw
 */
export class Projection {
  private readonly threadId: string
  /** How many of the thread's events are in */
  private read = 0
  private readonly timings = new TurnTimings()
  private readonly entries = new Map<string, Entry>()
  /**
   * The entry each item id means now. Ids once started over whenever pi or Antigravity was started again:
   * one that's done and starts anew in a later turn is another item, not the old one changed
   */
  private readonly latest = new Map<string, string>()
  /** Turns with something to show */
  private readonly shown = new Set<string>()
  /** Turns the agent started itself: no message of the user's begins them, so their first reply says why */
  private readonly woken = new Set<string>()
  /** Turns that only compacted the conversation */
  private readonly compactions = new Set<string>()
  /**
   * Questions, by request id, and the entry each is shown in; and those asked by a tool call (Claude's
   * AskUserQuestion), by the call, which they're shown in place of. The question can come before its
   * call (the harness asks while its call is still on its way), so until the call comes it stands on
   * its own, and moves when it does
   */
  private readonly questions = new Map<string, QuestionPart>()
  private readonly questionAt = new Map<string, string>()
  private readonly asking = new Map<string, string>()
  private readonly awaitingCall = new Map<string, string>()
  /** What each page saved last, by its item */
  private readonly pageStates = new Map<string, unknown>()
  /** Pages as shown, with their versions, by the part each was made from */
  private readonly pages = new WeakMap<PagePart, PagePart>()

  /** The messages of turns that are over, which stay as they are; the turns they're of, and their pages' files */
  private done: Message[] = []
  private readonly doneTurns = new Set<string>()
  private readonly donePages = new Set<string>()
  /** The entries after those: what the next messages are made from */
  private rest = new Map<string, Entry>()
  /** The conversation as last made */
  private last: Message[] = []

  public constructor(threadId: string) {
    this.threadId = threadId
  }

  /** How long each turn has taken, by turn id. `events`: all of the thread's, to which more have only been added since last time */
  public turns(events: Envelope[]): Map<string, TurnTiming> {
    this.catchUp(events)
    return this.timings.turns
  }

  /** The conversation, oldest first: the same array as last time when nothing in it has changed. `events`: as for `turns` */
  public messages(events: Envelope[], live: Map<string, Item>, approvals: PendingApprovals): Message[] {
    this.catchUp(events)
    const messages = this.make(live, approvals)
    const same = messages.length === this.last.length && messages.every((message, index) => message === this.last[index])
    if (!same) this.last = messages
    if ([...this.rest.values()].every((entry) => !('item' in entry) || this.timings.turns.get(entry.turnId)?.ended)) this.settle()
    return this.last
  }

  private catchUp(events: Envelope[]): void {
    for (; this.read < events.length; this.read++) {
      this.timings.add(events[this.read]!)
      this.add(events[this.read]!)
    }
  }

  private add(event: Envelope): void {
    switch (event.type) {
      case 'turn.started':
        if (event.origin === 'harness') this.woken.add(event.turnId)
        if (event.origin === 'compact') this.compactions.add(event.turnId)
        if (this.doneTurns.has(event.turnId)) this.reopen()
        break
      case 'turn.completed':
        if (this.doneTurns.has(event.turnId)) this.reopen()
        // Nothing from the agent, nor the user: an empty reply carries how it ended
        if (!this.shown.has(event.turnId) && this.timings.turns.has(event.turnId)) this.put(`${event.turnId}:end`, { end: true, at: event.ts, turnId: event.turnId })
        break
      case 'page.state':
        this.pageStates.set(event.itemId, event.state)
        this.changed(event.itemId)
        break
      case 'question.asked': {
        this.questions.set(event.requestId, { type: 'question', requestId: event.requestId, questions: event.questions, state: 'waiting' })
        if (event.itemId && this.entries.has(event.itemId)) this.askedBy(event.itemId, event.itemId, event.requestId)
        else {
          const id = `question:${event.requestId}`
          this.questionAt.set(event.requestId, id)
          this.put(id, { question: event.requestId, at: event.ts, turnId: event.turnId ?? id })
          if (event.itemId) this.awaitingCall.set(event.itemId, event.requestId)
        }
        break
      }
      case 'question.answered': {
        const question = this.questions.get(event.requestId)
        if (!question) break
        this.questions.set(event.requestId, {
          ...question,
          state: event.unanswered ? 'unanswered' : 'answered',
          answers: { answers: event.answers, ...(event.unanswered ? { unanswered: event.unanswered } : {}) },
        })
        this.changed(this.questionAt.get(event.requestId)!)
        break
      }
      case 'secret.requested': {
        const id = `secret:${event.requestId}`
        const secret: SecretPart = { type: 'secret', requestId: event.requestId, name: event.name, reason: event.reason, state: 'waiting' }
        // Asked between turns: a message of its own
        this.put(id, { secret, at: event.ts, turnId: event.turnId ?? id })
        break
      }
      case 'secret.resolved': {
        const id = `secret:${event.requestId}`
        const entry = this.entries.get(id)
        if (entry && 'secret' in entry) this.put(id, { secret: { ...entry.secret, state: event.provided ? 'provided' : 'declined' }, at: entry.at, turnId: entry.turnId })
        break
      }
      case 'item.started':
      case 'item.completed':
        this.addItem(event)
        break
    }
  }

  private addItem({ type, item, turnId, ts }: Envelope & { type: 'item.started' | 'item.completed' }): void {
    let id = this.latest.get(item.id) ?? item.id
    const known = this.entries.get(id)
    if (type === 'item.started' && known && 'item' in known && known.completedAt !== undefined && known.turnId !== turnId) {
      id = `${item.id}@${turnId}`
      this.latest.set(item.id, id)
    }
    const early = this.awaitingCall.get(item.id)
    if (early) {
      this.awaitingCall.delete(item.id)
      this.changed(`question:${early}`)
      this.entries.delete(`question:${early}`)
      this.rest.delete(`question:${early}`)
      this.askedBy(item.id, id, early)
    }
    // Another version of a page from a turn that's over: that one is to know of it
    const page = item.kind === 'tool_call' ? pageOf(item) : undefined
    if (page?.source && this.donePages.has(page.source)) this.reopen()
    this.put(id, { item, id, at: this.entries.get(id)?.at ?? ts, turnId, completedAt: type === 'item.completed' ? ts : undefined })
  }

  /** A question asked by a tool call shows in place of the call (`entry`) */
  private askedBy(itemId: string, entry: string, requestId: string): void {
    this.asking.set(itemId, requestId)
    this.questionAt.set(requestId, entry)
    this.changed(entry)
  }

  /** An entry, new or in the place of the one it had */
  private put(id: string, entry: Entry): void {
    this.changed(id)
    if (this.doneTurns.has(entry.turnId)) this.reopen()
    this.entries.set(id, entry)
    this.rest.set(id, entry)
    this.shown.add(entry.turnId)
  }

  /** Something about an entry changed: if its message was done with, it isn't after all */
  private changed(id: string): void {
    if (this.entries.has(id) && !this.rest.has(id)) this.reopen()
  }

  /** Every message is to be looked at again. Rare, and those that turn out the same stay the same */
  private reopen(): void {
    this.done = []
    this.doneTurns.clear()
    this.donePages.clear()
    this.rest = new Map(this.entries)
  }

  /** Every turn so far is over: its messages stay as they are */
  private settle(): void {
    if (!this.rest.size) return
    for (const { turnId } of this.rest.values()) this.doneTurns.add(turnId)
    for (const message of this.last.slice(this.done.length)) {
      for (const part of message.parts) if (part.type === 'page' && part.source) this.donePages.add(part.source)
    }
    this.done = this.last
    this.rest = new Map()
  }

  private make(live: Map<string, Item>, approvals: PendingApprovals): Message[] {
    const { threadId } = this
    const { turns } = this.timings
    const messages = [...this.done]
    /** Each turn's last message, where its footer goes */
    const lastOfTurn = new Map<string, Message>()
    const reply = (id: string, at: number, turnId: string): Message => {
      const message: Message = { id, threadId, parentId: null, role: 'assistant', parts: [], createdAt: at, turnId, turnDone: Boolean(turns.get(turnId)?.ended) }
      if (this.woken.has(turnId) && !lastOfTurn.has(turnId)) message.woken = true
      if (this.compactions.has(turnId)) message.compaction = true
      messages.push(message)
      return message
    }

    for (const [id, entry] of this.rest) {
      const { at, turnId } = entry
      const streaming = 'item' in entry && (this.latest.get(entry.item.id) ?? entry.item.id) === id ? live.get(entry.item.id) : undefined
      const item = 'item' in entry ? streaming ?? entry.item : undefined
      const parts = this.parts(entry, item, approvals)
      if (item?.kind === 'user_message') {
        messages.push({ id: item.id, threadId, parentId: null, role: 'user', parts, createdAt: at })
      } else {
        const last = messages.at(-1)
        const message = last?.role === 'assistant' && last.turnId === turnId ? last : reply('secret' in entry ? entry.secret.requestId : 'question' in entry ? entry.question : id, at, turnId)
        message.parts.push(...parts)
      }
      lastOfTurn.set(turnId, messages.at(-1)!)
    }

    for (const [turnId, message] of lastOfTurn) {
      const timing = turns.get(turnId)
      const ended = timing?.ended
      if (!ended) continue
      let last = message
      // Nothing from the agent (it failed before replying, say): an empty reply carries the footer
      if (last.role === 'user') {
        last = {
          id: `${turnId}:end`, threadId, parentId: null, role: 'assistant', parts: [], createdAt: ended.at, turnId, turnDone: true,
          ...(this.compactions.has(turnId) ? { compaction: true } : {}),
        }
        messages.splice(messages.indexOf(message) + 1, 0, last)
      }
      last.turn = { status: ended.status, durationMs: workedMs(timing), error: ended.error, ...(ended.usage ? { usage: ended.usage } : {}) }
    }
    this.groupPages(messages, this.done.length)
    for (let index = this.done.length; index < messages.length; index++) {
      messages[index]!.parentId = messages[index - 1]?.id ?? null
      const before = this.last[index]
      if (before && sameMessage(before, messages[index]!)) messages[index] = before
    }
    return messages
  }

  /** An entry's parts of its message: those it had, unless what they're made from has changed */
  private parts(entry: Entry, item: Item | undefined, approvals: PendingApprovals): MessagePart[] {
    const ended = this.timings.turns.get(entry.turnId)?.ended
    const question = this.questions.get('question' in entry ? entry.question : item ? this.asking.get(item.id) ?? '' : '')
    // An approval can't still be waiting once its turn is over
    const approval = item && !ended ? approvals.get(item.id) : undefined
    const from = [item, ended, question, approval]
    if (entry.made?.from.every((value, index) => value === from[index])) return entry.made.parts
    const make = (): MessagePart[] => {
      if (question) return [expired(question, ended)]
      if ('secret' in entry) return [entry.secret]
      if (!item || !('item' in entry)) return []
      const current = settled(item, ended)
      if (current.kind === 'user_message') return current.content.map(inputPart)
      const artifact = artifactOf(current)
      return [itemPart(current, approval, entry.completedAt === undefined ? undefined : entry.completedAt - entry.at), ...(artifact ? [artifact] : [])]
    }
    const parts = make()
    entry.made = { from, parts }
    return parts
  }

  /**
   * Pages showing the same file are versions of one page: each gets them all, in order, and what each
   * saved. One with no file (from a node before versions) is a page of its own. `start`: the first
   * message to look in, as none before it has a page in common with those after
   */
  private groupPages(messages: Message[], start: number): void {
    type Version = NonNullable<PagePart['versions']>[number]
    const keyOf = (part: PagePart) => part.source ?? `page:${part.id}`
    const versions = new Map<string, Version[]>()
    const found: { message: Message; index: number; part: PagePart }[] = []
    for (const message of messages.slice(start)) {
      message.parts.forEach((part, index) => {
        if (part.type !== 'page') return
        found.push({ message, index, part })
        const { id, path, title } = part
        versions.set(keyOf(part), [...versions.get(keyOf(part)) ?? [], { id, path, title, saved: this.pageStates.get(id) }])
      })
    }
    for (const { message, index, part } of found) {
      const own = versions.get(keyOf(part))!
      const before = this.pages.get(part)
      const same = before?.versions?.length === own.length
        && before.versions.every((version, at) => version.id === own[at]!.id && version.path === own[at]!.path && version.title === own[at]!.title && version.saved === own[at]!.saved)
      const page = same ? before! : { ...part, versions: own, ...(this.pageStates.has(part.id) ? { saved: this.pageStates.get(part.id) } : {}) }
      this.pages.set(part, page)
      message.parts[index] = page
    }
  }
}

/** Whether a message made again is the one there was: its parts are the same objects when nothing in them changed */
function sameMessage(a: Message, b: Message): boolean {
  return a.id === b.id && a.role === b.role && a.parentId === b.parentId && a.createdAt === b.createdAt
    && a.turnId === b.turnId && a.turnDone === b.turnDone && a.woken === b.woken && a.compaction === b.compaction
    && a.turn?.status === b.turn?.status && a.turn?.durationMs === b.turn?.durationMs && a.turn?.error === b.turn?.error && a.turn?.usage === b.turn?.usage
    && a.parts.length === b.parts.length && a.parts.every((part, index) => part === b.parts[index])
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
