import type { Server } from '@/services/servers'
import { threadSortTime, type Thread, type ThreadStatus } from '@/services/threads'
import { DEFAULT_STATUS_ORDER } from '@/services/settings'
import { threadStatuses } from '@/lib/thread-status'
import type { ThreadGroupDimension } from '@/services/settings'

/*
 * Composable thread grouping. The user picks dimensions in order (e.g. server → folder → date)
 * and each nests inside the previous one. Threads come in newest first, so groups appear in
 * order of their newest thread, and date buckets fall naturally into time order. Status groups
 * are the exception: they follow the order the user chose (needs attention first, say).
 */

export type ThreadGroup = {
  /** Path of every enclosing group, so it's stable for remembering collapsed groups */
  key: string
  dimension: ThreadGroupDimension
  label: string
  /** Secondary text, e.g. server state, or the server a folder is on */
  detail?: string
  /** Hover text, e.g. the full folder path */
  title?: string
  depth: number
  /** Threads anywhere inside this group */
  count: number
  children: ThreadGroup[]
  /** Threads directly in this group (innermost level only) */
  threads: Thread[]
}

export type ThreadListRow =
  | { type: 'group', group: ThreadGroup, collapsed: boolean }
  | { type: 'thread', thread: Thread }

export type ThreadGroupingContext = {
  servers: Map<string, Server>
  now: number
  /** The order status groups show in; statuses missing from it go last */
  statusOrder?: ThreadStatus[]
}

/** `rank` puts groups in a fixed order instead of newest first */
type GroupInfo = Pick<ThreadGroup, 'label' | 'detail' | 'title'> & { key: string, rank?: number }

/** Last segment of a working directory: ~/code/patisserie -> patisserie */
export const folderName = (path: string) => path.split('/').filter(Boolean).at(-1) ?? path

/** What a thread's folder is called: its name, or for a thread with none of the user's, that */
export const threadFolderName = (thread: Pick<Thread, 'folder' | 'scratch'>) => (thread.scratch ? 'No folder' : folderName(thread.folder))

const DAY = 24 * 60 * 60 * 1000

const startOfDay = (timestamp: number) => {
  const date = new Date(timestamp)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

const dateBucket = (timestamp: number, now: number): GroupInfo => {
  const today = startOfDay(now)
  if (timestamp >= today) return { key: 'today', label: 'Today' }
  if (timestamp >= today - DAY) return { key: 'yesterday', label: 'Yesterday' }
  if (timestamp >= today - 6 * DAY) return { key: 'week', label: 'Previous 7 days' }
  if (timestamp >= today - 29 * DAY) return { key: 'month', label: 'Previous 30 days' }
  return { key: 'older', label: 'Older' }
}

const serverStateLabels = { connected: undefined, connecting: 'connecting…', offline: 'offline' } as const

/** How each dimension groups a thread. `outer` is the set of dimensions already grouped above */
const dimensions: Record<
  ThreadGroupDimension,
  (thread: Thread, context: ThreadGroupingContext, outer: Set<ThreadGroupDimension>) => GroupInfo
> = {
  server: (thread, { servers }) => {
    const server = servers.get(thread.serverId)
    return {
      key: thread.serverId,
      label: server?.name ?? 'Unknown server',
      detail: server ? serverStateLabels[server.state] : undefined,
    }
  },

  // The same path on two servers is two folders, unless we're already inside a server group
  // Threads with no folder of the user's are grouped together, each server's apart
  folder: (thread, { servers }, outer) => {
    const key = thread.scratch ? '\0scratch' : thread.folder
    const title = thread.scratch ? 'Threads with no folder' : thread.folder
    if (outer.has('server')) return { key, label: threadFolderName(thread), title }
    const serverName = servers.get(thread.serverId)?.name ?? 'Unknown server'
    return {
      key: `${thread.serverId}:${key}`,
      label: threadFolderName(thread),
      detail: serverName,
      title: `${title} on ${serverName}`,
    }
  },

  date: (thread, { now }) => dateBucket(threadSortTime(thread), now),

  status: (thread, { statusOrder = DEFAULT_STATUS_ORDER }) => {
    const rank = statusOrder.indexOf(thread.status)
    return { key: thread.status, label: threadStatuses[thread.status].label, rank: rank === -1 ? statusOrder.length : rank }
  },
}

function buildGroups(
  threads: Thread[],
  [dimension, ...rest]: ThreadGroupDimension[],
  context: ThreadGroupingContext,
  outer: Set<ThreadGroupDimension>,
  parentKey: string,
  depth: number,
): ThreadGroup[] {
  const groups = new Map<string, ThreadGroup>()
  const ranks = new Map<string, number>()

  for (const thread of threads) {
    const { rank, ...info } = dimensions[dimension](thread, context, outer)
    const key = `${parentKey}/${dimension}:${info.key}`

    let group = groups.get(key)
    if (!group) {
      group = { ...info, key, dimension, depth, count: 0, children: [], threads: [] }
      groups.set(key, group)
      if (rank !== undefined) ranks.set(key, rank)
    }
    group.threads.push(thread)
  }

  for (const group of groups.values()) {
    group.count = group.threads.length
    if (rest.length) {
      group.children = buildGroups(group.threads, rest, context, new Set([...outer, dimension]), group.key, depth + 1)
      group.threads = []
    }
  }

  // Ranked groups in rank order; the rest stay newest first (a stable sort keeps their order)
  return [...groups.values()].sort((a, b) => (ranks.get(a.key) ?? 0) - (ranks.get(b.key) ?? 0))
}

/**
 * The grouped list as a tree (outermost groups first). Empty when there's no grouping.
 * @param threads Newest first
 * @param groupBy Dimensions, outermost first
 */
export function threadGroupTree(
  threads: Thread[],
  groupBy: ThreadGroupDimension[],
  context: ThreadGroupingContext,
): ThreadGroup[] {
  return groupBy.length ? buildGroups(threads, groupBy, context, new Set(), '', 0) : []
}

/**
 * Flatten the grouped list into rows (used for compact previews).
 * @param threads Newest first
 * @param groupBy Dimensions, outermost first. Empty gives a flat list
 * @param collapsed Keys of collapsed groups (their contents are skipped)
 */
export function threadListRows(
  threads: Thread[],
  groupBy: ThreadGroupDimension[],
  context: ThreadGroupingContext,
  collapsed: Set<string> = new Set(),
): ThreadListRow[] {
  if (!groupBy.length) return threads.map((thread) => ({ type: 'thread', thread }))

  const rows: ThreadListRow[] = []
  const visit = (groups: ThreadGroup[]) => {
    for (const group of groups) {
      const isCollapsed = collapsed.has(group.key)
      rows.push({ type: 'group', group, collapsed: isCollapsed })
      if (isCollapsed) continue
      if (group.children.length) visit(group.children)
      else rows.push(...group.threads.map((thread) => ({ type: 'thread' as const, thread })))
    }
  }
  visit(buildGroups(threads, groupBy, context, new Set(), '', 0))

  return rows
}
