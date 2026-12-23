import type { Envelope, Item, TurnStatus, Usage } from './events'
import type { HarnessId } from './mesh'

/*
 * What each finished turn used, from a thread's events. Pure, so a server recording its threads' usage
 * (`usage.turns`) and a device working it out from the events it holds count the same way.
 */

/**
 * How long a turn has taken, not counting time the agent spent waiting on the user (approvals, and
 * secrets it asked for). Overlapping waits count once
 */
export type TurnTiming = {
  startedAt: number
  /** Time spent waiting on the user so far, closed periods only */
  waitedMs: number
  /** While an approval is open: since when the agent has been waiting */
  waitingSince?: number
  ended?: { status: TurnStatus; at: number; error?: string; usage?: Usage }
}

/** How long each turn has taken, kept up as events come: each is added once, in order */
export class TurnTimings {
  /** By turn id, in the order they started */
  readonly turns = new Map<string, TurnTiming>()
  /** Open approvals, secrets and questions, and the turn each belongs to (resolutions don't say) */
  private readonly open = new Map<string, TurnTiming>()

  add(event: Envelope): void {
    switch (event.type) {
      case 'turn.started':
        this.turns.set(event.turnId, { startedAt: event.ts, waitedMs: 0 })
        break
      case 'approval.requested': {
        const turn = this.turns.get(event.turnId)
        if (!turn) break
        turn.waitingSince ??= event.ts
        this.open.set(event.approvalId, turn)
        break
      }
      case 'approval.resolved':
        this.resolved(event.approvalId, event.ts)
        break
      // The agent waits for a secret, or an answer, as it waits for an approval
      case 'secret.requested':
      case 'question.asked': {
        const turn = event.turnId ? this.turns.get(event.turnId) : undefined
        if (!turn || turn.ended) break
        turn.waitingSince ??= event.ts
        this.open.set(event.requestId, turn)
        break
      }
      case 'secret.resolved':
      case 'question.answered':
        this.resolved(event.requestId, event.ts)
        break
      case 'turn.completed': {
        const turn = this.turns.get(event.turnId)
        if (!turn) break
        settle(turn, event.ts, false)
        turn.ended = { status: event.status, at: event.ts, error: event.error, usage: event.usage }
        break
      }
    }
  }

  private resolved(id: string, at: number): void {
    const turn = this.open.get(id)
    this.open.delete(id)
    if (turn) settle(turn, at, [...this.open.values()].includes(turn))
  }
}

/** Every turn in `events` and how long it has taken, by turn id */
export function turnTimings(events: Envelope[]): Map<string, TurnTiming> {
  const timings = new TurnTimings()
  for (const event of events) timings.add(event)
  return timings.turns
}

/** A waiting period ends at `at`, unless another approval of the same turn is still open */
function settle(turn: TurnTiming, at: number, stillWaiting: boolean): void {
  if (turn.waitingSince === undefined || stillWaiting) return
  turn.waitedMs += Math.max(0, at - turn.waitingSince)
  turn.waitingSince = undefined
}

/** The time a turn spent working, up to when it ended */
export const workedMs = ({ startedAt, waitedMs, ended }: TurnTiming) => Math.max(0, (ended?.at ?? startedAt) - startedAt - waitedMs)

/** One finished turn and what it used (`usage.turns`) */
export type TurnUsage = {
  threadId: string
  turnId: string
  /** The thread's title when the turn ended: all there is to name it by once the thread is deleted */
  title: string
  harness?: HarnessId
  model?: string
  /** Epoch ms it ended */
  at: number
  /** Time spent working, not waiting on the user */
  durationMs: number
  status: TurnStatus
  /** Tokens and cost, as the harness reported them */
  usage?: Usage
  /** Tool calls and commands it ran */
  tools: number
}

/** Items that are the agent doing something, rather than saying or thinking it */
const NOT_TOOLS = new Set(['user_message', 'assistant_message', 'reasoning', 'notice'])
export const isToolCall = (item: Item): boolean => !NOT_TOOLS.has(item.kind)

/**
 * Every finished turn and what it used. For partial histories, the supplied thread provides the
 * starting model, and a turn whose start is missing counts no time
 */
export function turnUsage(events: Envelope[], thread: { title: string; harness?: HarnessId; model?: string }): TurnUsage[] {
  const timings = turnTimings(events)
  const tools = new Map<string, number>()
  for (const event of events) {
    if (event.type === 'item.started' && isToolCall(event.item)) tools.set(event.turnId, (tools.get(event.turnId) ?? 0) + 1)
  }
  let harness = thread.harness
  let model = thread.model
  return events.flatMap((event): TurnUsage[] => {
    if (event.type === 'thread.created') {
      model = event.thread.model
      harness = event.thread.harness
    }
    if (event.type === 'thread.updated' && event.patch.harness) harness = event.patch.harness
    if (event.type === 'thread.updated' && 'model' in event.patch) model = event.patch.model
    if (event.type !== 'turn.completed') return []
    const timing = timings.get(event.turnId)
    return [{
      threadId: event.threadId,
      turnId: event.turnId,
      title: thread.title,
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      at: event.ts,
      durationMs: timing ? workedMs(timing) : 0,
      status: event.status,
      ...(event.usage ? { usage: event.usage } : {}),
      tools: tools.get(event.turnId) ?? 0,
    }]
  })
}
