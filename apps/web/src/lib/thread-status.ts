import { isUnseen, type Thread, type ThreadStatus } from '@/services/threads'
import type { Server } from '@/services/servers'

/*
 * How a thread's status is shown:
 *   Orange + pulsing ring: Requires attention
 *   Spinner: Running
 *   Green + pulsing ring: Completed, not viewed yet
 *   Green: Completed
 *   Hollow gray ring: Not started
 *   Red: The agent's run failed
 *   Hollow red ring: Can't reach the thread's server (overrides the thread's own status)
 * Threads a thread's agent started aren't listed, so one waiting for the user shows on its parent:
 * `waitingBelow` (see Threads.waitingBelow) makes the parent's status "needs attention"
 */
export type ThreadDisplayStatus = ThreadStatus | 'offline'

/** `fill` colours the dot (and its pulse ring); `dot` adds per-status styling. Running renders a spinner instead. */
export const threadStatuses: Record<ThreadDisplayStatus, { label: string, fill: string, dot: string }> = {
  attention: { label: 'Needs attention', fill: 'bg-status-attention', dot: 'ring-4 ring-status-attention/30' },
  running: { label: 'Running', fill: 'bg-status-running', dot: '' },
  done: { label: 'Completed', fill: 'bg-status-done', dot: 'ring-4 ring-status-done/15' },
  idle: { label: 'Not started', fill: '', dot: 'border-2 border-status-idle' },
  error: { label: 'Failed', fill: 'bg-status-error', dot: 'ring-4 ring-status-error/20' },
  offline: { label: "Can't reach server", fill: '', dot: 'border-2 border-status-error' },
}

export const threadDisplayStatus = (thread: Thread, server?: Server, waitingBelow = false): ThreadDisplayStatus =>
  server?.state === 'offline' ? 'offline' : waitingBelow ? 'attention' : thread.status

/** Finished while the user was elsewhere */
export const hasUnseenResult = (thread: Thread, server?: Server, waitingBelow = false) =>
  threadDisplayStatus(thread, server, waitingBelow) === 'done' && isUnseen(thread)

export const threadStatusLabel = (thread: Thread, server?: Server, waitingBelow = false) => {
  if (hasUnseenResult(thread, server, waitingBelow)) return 'Completed · not viewed yet'
  if (waitingBelow && thread.status !== 'attention' && server?.state !== 'offline') return 'A thread it started needs attention'
  return threadStatuses[threadDisplayStatus(thread, server, waitingBelow)].label
}

/** Pulse when the thread wants the user's eye: it needs them, or finished while they were away */
export const threadStatusPulses = (thread: Thread, server?: Server, waitingBelow = false) =>
  threadDisplayStatus(thread, server, waitingBelow) === 'attention' || hasUnseenResult(thread, server, waitingBelow)
