import type { Envelope, Item, ThreadMeta, TurnStatus, UserInput } from '@patisserie/core'

import type { Message, MessagePart, ToolState } from '@/services/messages'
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

/**
 * How long each turn has taken, not counting time the agent spent waiting on the user (approvals).
 * Overlapping approvals count once
 */
export type TurnTiming = {
  startedAt: number
  /** Time spent waiting on the user so far, closed periods only */
  waitedMs: number
  /** While an approval is open: since when the agent has been waiting */
  waitingSince?: number
  ended?: { status: TurnStatus; at: number; error?: string }
}

export function turnTimings(events: Envelope[]): Map<string, TurnTiming> {
  const turns = new Map<string, TurnTiming>()
  /** Open approvals, and the turn each belongs to (resolutions don't say) */
  const open = new Map<string, TurnTiming>()
  for (const event of events) {
    switch (event.type) {
      case 'turn.started':
        turns.set(event.turnId, { startedAt: event.ts, waitedMs: 0 })
        break
      case 'approval.requested': {
        const turn = turns.get(event.turnId)
        if (!turn) break
        turn.waitingSince ??= event.ts
        open.set(event.approvalId, turn)
        break
      }
      case 'approval.resolved': {
        const turn = open.get(event.approvalId)
        open.delete(event.approvalId)
        if (turn) settle(turn, event.ts, [...open.values()].includes(turn))
        break
      }
      case 'turn.completed': {
        const turn = turns.get(event.turnId)
        if (!turn) break
        settle(turn, event.ts, false)
        turn.ended = { status: event.status, at: event.ts, error: event.error }
        break
      }
    }
  }
  return turns
}

/** A waiting period ends at `at`, unless another approval of the same turn is still open */
function settle(turn: TurnTiming, at: number, stillWaiting: boolean): void {
  if (turn.waitingSince === undefined || stillWaiting) return
  turn.waitedMs += Math.max(0, at - turn.waitingSince)
  turn.waitingSince = undefined
}

/** The time a finished turn spent working */
const workedMs = ({ startedAt, waitedMs, ended }: TurnTiming) => Math.max(0, (ended?.at ?? startedAt) - startedAt - waitedMs)

export function projectMessages(threadId: string, events: Envelope[], live: Map<string, Item>, approvals: PendingApprovals): Message[] {
  const items = new Map<string, { item: Item; at: number; turnId: string; completedAt?: number }>()
  const turns = turnTimings(events)
  for (const event of events) {
    if (event.type !== 'item.started' && event.type !== 'item.completed') continue
    const at = items.get(event.item.id)?.at ?? event.ts
    items.set(event.item.id, { item: event.item, at, turnId: event.turnId, completedAt: event.type === 'item.completed' ? event.ts : undefined })
  }

  const messages: Message[] = []
  /** Each turn's last message, where its footer goes */
  const lastOfTurn = new Map<string, Message>()
  const reply = (id: string, at: number): Message => {
    const message: Message = { id, threadId, parentId: messages.at(-1)?.id ?? null, role: 'assistant', parts: [], createdAt: at }
    messages.push(message)
    return message
  }

  for (const { item, at, turnId, completedAt } of items.values()) {
    const ended = turns.get(turnId)?.ended
    const current = settled(live.get(item.id) ?? item, ended)
    if (current.kind === 'user_message') {
      messages.push({ id: item.id, threadId, parentId: messages.at(-1)?.id ?? null, role: 'user', parts: current.content.map(inputPart), createdAt: at })
    } else {
      const last = messages.at(-1)
      const message = last?.role === 'assistant' ? last : reply(item.id, at)
      // An approval can't still be waiting once its turn is over
      message.parts.push(itemPart(current, ended ? undefined : approvals.get(item.id), completedAt === undefined ? undefined : completedAt - at))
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
      last = { id: `${turnId}:end`, threadId, parentId: last?.id ?? null, role: 'assistant', parts: [], createdAt: ended.at }
      messages.splice(after, 0, last)
    }
    last.turn = { status: ended.status, durationMs: workedMs(timing), error: ended.error }
  }
  return messages
}

/**
 * An item still in progress when its turn has ended never got its own ending (the node restarted
 * mid-command, say): it ended with the turn
 */
function settled(item: Item, ended: TurnTiming['ended']): Item {
  if (item.status !== 'in_progress' || !ended) return item
  return { ...item, status: ended.status === 'completed' ? 'completed' : 'failed' }
}

function inputPart(input: UserInput): MessagePart {
  return input.type === 'text'
    ? { type: 'text', text: input.text }
    : { type: 'media', url: `data:${input.mimeType};base64,${input.data}`, mimeType: input.mimeType }
}

/** `durationMs`: how long the item took, once it's done */
function itemPart(item: Item, approvalId: string | undefined, durationMs: number | undefined): MessagePart {
  const tool = (name: string, input: Record<string, unknown>, output?: unknown): MessagePart => ({
    type: 'tool',
    name,
    input,
    output: output === undefined ? undefined : typeof output === 'string' ? output : JSON.stringify(output, null, 2),
    state: toolState(item, approvalId),
    approvalId,
  })

  switch (item.kind) {
    case 'assistant_message': return { type: 'text', text: item.text }
    case 'reasoning': return { type: 'reasoning', text: item.text ?? item.summary ?? '', durationMs }
    case 'notice': return { type: 'text', text: item.text }
    case 'user_message': return { type: 'text', text: '' }
    case 'command': return tool('Bash', { command: item.command }, item.output)
    case 'file_change': return tool('Edit', { file: item.changes.map((change) => change.path).join(', ') })
    case 'tool_call': return tool(item.server ? `${item.server}/${item.name}` : item.name, asRecord(item.input), item.output)
    case 'web_search': return tool('WebSearch', { query: item.query }, item.results)
    case 'plan': return tool('Plan', { steps: item.steps.map((step) => `${step.status === 'done' ? '✓' : '·'} ${step.text}`).join('\n') })
    case 'subagent': return tool('Task', { description: item.description })
  }
}

function toolState(item: Item, approvalId: string | undefined): ToolState {
  if (approvalId) return 'awaiting-approval'
  return item.status === 'in_progress' ? 'running' : item.status === 'failed' ? 'error' : 'done'
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' ? (value as Record<string, unknown>) : { input: value }

/** The status dot for a thread, from what its node reports */
export function threadStatus(meta: Pick<ThreadMeta, 'activity' | 'lastTurn'>): ThreadStatus {
  if (meta.activity === 'awaiting_approval') return 'attention'
  if (meta.activity !== 'idle') return 'running'
  if (meta.lastTurn === 'failed') return 'error'
  return meta.lastTurn ? 'done' : 'idle'
}
