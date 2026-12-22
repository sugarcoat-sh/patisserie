import type { Envelope } from '@patisserie/core'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { ref } from 'vue'

import { clearOldData } from '../src/lib/clear-old-data'
import type { Connections } from '../src/services/connections'
import { Files } from '../src/services/files'
import { Messages } from '../src/services/messages'
import type { Server, Servers } from '../src/services/servers'
import { Threads, type Thread } from '../src/services/threads'
import { oneServer } from './fake-servers'
import { MemoryDatabase, MemoryStorage } from './memory-storage'

/*
 * Settings → Account → Clear old data: this device's copies of old conversations go, and nothing else
 * of theirs, and each server gives back what deleted threads left
 */

beforeEach(() => vi.useFakeTimers({ now: new Date('2026-12-22T12:00:00Z') }))
afterEach(() => vi.useRealTimers())

const DAY = 24 * 60 * 60_000
const said = (threadId: string) => [{ type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me', seq: 1, threadId, ts: 1 }] as unknown as Envelope[]

test('old conversations leave this device but not the list, and servers say what they freed', async () => {
  const thread = (id: string, more: Partial<Thread>): Thread => ({
    id, name: id, description: '', status: 'done', serverId: 'home', nodeId: 'home', folder: '/code', updatedAt: Date.now() - DAY, seenAt: null, archivedAt: null,
    meta: { headSeq: 1, activity: 'idle' } as never, ...more,
  })
  const [threadsStorage, events, changes] = [new MemoryStorage(), new MemoryDatabase(), new MemoryDatabase()]
  const list = [
    thread('recent', {}), thread('archived', { archivedAt: Date.now() }), thread('month', { updatedAt: Date.now() - 31 * DAY }),
    thread('open', { updatedAt: Date.now() - 90 * DAY }), thread('waiting', { archivedAt: Date.now() }),
  ]
  await threadsStorage.set('threads', list)
  await threadsStorage.set('activeThreadId', 'open')
  for (const id of [...list.map(({ id }) => id), 'gone']) {
    await events.set(id, said(id))
    await changes.set(`${id}:turn`, { files: [] })
  }

  // Not connected as the app opens, so nothing is followed or fetched meanwhile
  const servers = oneServer('home', { state: 'offline' }) as unknown as Servers
  const connections = { rpc: async (id: string) => ({ call: async (method: string) => ({ freed: id === 'home' && method === 'data.clear' ? 64 * 1024 * 1024 : 0 }) }) } as unknown as Connections
  Object.assign(servers, { workspaces: ref([]) })
  const threads = await Threads.from({ storage: threadsStorage, servers, connections })
  const messages = await Messages.from({ storage: events, threads, servers, connections })
  messages.outbox.add('waiting', { id: 'm', text: 'Still to go' } as never)
  const files = new Files({ storage: changes, threads, servers, connections } as never)

  const server = (id: string, state: Server['state'], capabilities: string[]) => ({ id, name: id, state, info: { capabilities } })
  const workspaces = ref([server('home', 'connected', ['clear-data']), server('tidy', 'connected', ['clear-data']), server('old', 'connected', []), server('away', 'offline', ['clear-data'])])
  const app = { messages, files, connections, servers: { workspaces } as unknown as Servers }
  expect(await clearOldData(app)).toBe('This device: 3 conversations cleared. home: 64.0 MB freed. tidy: nothing to clear. old: needs an update first. away: not connected.')
  const kept = (storage: MemoryDatabase) => ['recent', 'archived', 'month', 'open', 'waiting', 'gone'].filter((id) => [...storage.data.keys()].some((key) => key === id || key.startsWith(`${id}:`) || key.startsWith(`events/${id}/`)))
  expect(kept(events)).toEqual(['recent', 'open', 'waiting'])
  expect(kept(changes)).toEqual(['recent', 'open'])
  expect(threads.threads.value.map(({ id }) => id)).toEqual(list.map(({ id }) => id))
  expect(await clearOldData(app)).toMatch(/^This device: nothing to clear\./)
})
