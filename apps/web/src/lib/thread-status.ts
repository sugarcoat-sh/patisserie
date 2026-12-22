import { isUnseen, type Thread, type ThreadStatus } from '@/services/threads'
import type { Server } from '@/services/servers'

/*
 * How a thread's status is shown:
 *   Orange + three pulses: Requires attention
 *   Spinner: Running (or its turn is over, but it left a command, monitor or subagent running that will wake it)
 *   Green + outline and three pulses: Completed, not viewed yet
 *   Green: Completed
 *   Hollow gray ring: Not started
 *   Red: The agent's run failed
 *   Hollow red ring: Can't reach the thread's server (overrides the thread's own status)
 * Threads a thread's agent started aren't listed, so how they're doing shows on their parent:
 * `below` (see Threads.below) makes the parent's status "needs attention" when one is waiting for
 * the user, or running when one is still at work and the parent has nothing more pressing to show
 */
export type ThreadDisplayStatus = ThreadStatus | 'offline'

/** What a thread's sub-threads add to its status (see Threads.below) */
export type Below = 'attention' | 'running' | undefined

/** `fill` colours the dot (and its pulse ring); `dot` adds per-status styling. Running renders a spinner instead. */
export const threadStatuses: Record<ThreadDisplayStatus, { label: string, fill: string, dot: string }> = {
  attention: { label: 'Needs attention', fill: 'bg-status-attention', dot: 'ring-4 ring-status-attention/30' },
  running: { label: 'Running', fill: 'bg-status-running', dot: '' },
  done: { label: 'Completed', fill: 'bg-status-done', dot: 'ring-4 ring-status-done/15' },
  idle: { label: 'Not started', fill: '', dot: 'border-2 border-status-idle' },
  error: { label: 'Failed', fill: 'bg-status-error', dot: 'ring-4 ring-status-error/20' },
  offline: { label: "Can't reach server", fill: '', dot: 'border-2 border-status-error' },
}

export const threadDisplayStatus = (thread: Thread, server?: Server, below?: Below): ThreadDisplayStatus => {
  if (server?.state === 'offline') return 'offline'
  if (below === 'attention') return 'attention'
  if (below === 'running' && thread.status !== 'attention') return 'running'
  return thread.status
}

/** A turn is under way, which can be stopped and steered: running, and not just what it left in the background */
export const inTurn = (thread: Thread): boolean => thread.status === 'running' && thread.meta?.activity !== 'idle'

/** Finished while the user was elsewhere */
export const hasUnseenResult = (thread: Thread, server?: Server, below?: Below) =>
  threadDisplayStatus(thread, server, below) === 'done' && isUnseen(thread)

export const threadStatusLabel = (thread: Thread, server?: Server, below?: Below) => {
  if (hasUnseenResult(thread, server, below)) return 'Completed · not viewed yet'
  if (server?.state !== 'offline' && thread.status !== 'attention') {
    if (below === 'attention') return 'A thread it started needs attention'
    // Its turn is over: what keeps it running is what it left in the background, or a thread it started
    if (thread.status === 'running' && !inTurn(thread)) return 'Running in the background'
    if (below === 'running' && thread.status !== 'running') return 'A thread it started is running'
  }
  return threadStatuses[threadDisplayStatus(thread, server, below)].label
}

/** Pulse when the thread wants the user's eye: it needs them, or finished while they were away */
export const threadStatusPulses = (thread: Thread, server?: Server, below?: Below) =>
  threadDisplayStatus(thread, server, below) === 'attention' || hasUnseenResult(thread, server, below)
