import { expect, test } from 'bun:test'

import { threadGroupTree } from '@/lib/thread-grouping'
import type { Thread, ThreadStatus } from '@/services/threads'

const thread = (id: string, status: ThreadStatus, updatedAt: number, folder = '/code/a'): Thread => ({
  id, name: id, description: '', status, serverId: 's', nodeId: 's', folder, updatedAt, seenAt: null, archivedAt: null, meta: null,
})

// Newest first, as the drawer passes them
const threads = [thread('done-new', 'done', 5), thread('err', 'error', 4), thread('ask', 'attention', 3), thread('run', 'running', 2), thread('done-old', 'done', 1)]
const context = { servers: new Map(), now: 10 }

test('status groups follow the chosen order, not recency', () => {
  const groups = threadGroupTree(threads, ['status'], { ...context, statusOrder: ['attention', 'running', 'done', 'error', 'idle'] })
  expect(groups.map((group) => group.key)).toEqual(['/status:attention', '/status:running', '/status:done', '/status:error'])
  // Within a group, still newest first
  expect(groups[2]?.threads.map((t) => t.id)).toEqual(['done-new', 'done-old'])
})

test('status nests with other dimensions, which keep their newest-first order', () => {
  const mixed = [thread('b1', 'done', 5, '/code/b'), thread('a1', 'attention', 4, '/code/a'), thread('b2', 'attention', 3, '/code/b')]
  const groups = threadGroupTree(mixed, ['folder', 'status'], { ...context, statusOrder: ['attention', 'done', 'running', 'error', 'idle'] })
  expect(groups.map((group) => group.label)).toEqual(['b', 'a'])
  expect(groups[0]?.children.map((group) => group.key.split('status:')[1])).toEqual(['attention', 'done'])
})
