import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'
import type { Channel, ChildMessage, Envelope, NewThread, StreamMessage, ThreadMeta, ThreadsMessage, ToChild } from '@patisserie/core'

import { ChildLog, ChildThreads, type ChildThreadsDeps } from '../src/threads/children'

/*
 * A server holds its children's threads, so it can answer for them while the child is asleep, after
 * it restarts, and to a device that wasn't there when anything happened
 */

type TestChannel = Channel & { onmessage: (data: string) => void; sent: unknown[]; open: boolean }
const channel = (): TestChannel => {
  let close!: () => void
  const made = {
    label: 'x', sent: [] as unknown[], open: true, onmessage: null as ((data: string) => void) | null,
    closed: new Promise<void>((resolve) => (close = resolve)),
    send: async (data: string) => void made.sent.push(JSON.parse(data)),
    close: () => {
      made.open = false
      close()
    },
  }
  return made as unknown as TestChannel
}
const tell = (to: TestChannel, message: ChildMessage | { sinceSeq: number }) => to.onmessage(JSON.stringify(message))
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

const request: NewThread = { threadId: 't1', cwd: '/workspace', harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'Fix the tests\nplease' }] }

const meta = (patch: Partial<ThreadMeta> = {}): ThreadMeta => ({
  id: 't1', title: 'Fix the tests', cwd: '/workspace', harness: 'claude', approval: 'auto', node: 'child', createdAt: 1, updatedAt: 1,
  headSeq: 1, activity: 'idle', preview: '', archived: false, ...patch,
})
const event = (seq: number, body: Partial<Envelope> & Pick<Envelope, 'type'>): Envelope => ({ seq, threadId: 't1', ts: seq, ...body }) as Envelope

async function setUp(deps: Partial<ChildThreadsDeps> = {}) {
  const path = join(await mkdtemp(join(tmpdir(), 'children-')), 'meshd.db')
  const open = (more: Partial<ChildThreadsDeps> = {}) => new ChildThreads({ store: new ChildLog(path), ...deps, ...more })
  return { children: open(), reopen: open, store: () => new ChildLog(path) }
}

test('a spawned thread is listed straight away, before its child says anything, and after a restart', async () => {
  const { children, reopen } = await setUp()
  children.spawned('child', request, '/code/app')
  const [listed] = children.list()
  expect(listed).toMatchObject({ type: 'threads', node: 'child', folder: '/code/app' })
  expect((listed as Extract<ThreadsMessage, { type: 'threads' }>).threads[0]).toMatchObject({ id: 't1', title: 'Fix the tests', activity: 'starting', node: 'child' })

  expect(reopen().list()).toEqual(children.list())
})

test('a child is asked for what the server is missing; its events are kept and served without it', async () => {
  const { children, reopen } = await setUp()
  const link = channel()
  children.attach(link, 'child')
  expect(link.sent).toEqual([{ type: 'sync', heads: {} } satisfies ToChild])

  tell(link, { type: 'threads', node: 'child', threads: [meta()] })
  tell(link, { type: 'event', event: event(1, { type: 'thread.created', thread: meta() }) })
  tell(link, { type: 'event', event: event(2, { type: 'turn.started', turnId: 'u', input: [], basedOn: 1, by: 'me' }) })
  tell(link, { type: 'synced' })
  await tick()
  expect(children.mirrored('child')).toBe(true)
  // The summary follows the events
  expect(children.meta('t1')).toMatchObject({ headSeq: 2, activity: 'thinking' })

  // A client watching: what's kept, then a snapshot, then what the child sends on
  const watching = channel()
  children.subscribe('t1', watching)
  tell(watching, { sinceSeq: 1 })
  tell(link, { type: 'live', threadId: 't1', event: { type: 'thread.activity', activity: 'running_tool' } })
  tell(link, { type: 'event', event: event(3, { type: 'turn.completed', turnId: 'u', status: 'completed' }) })
  await tick()
  expect((watching.sent as StreamMessage[]).map((message) => message.type)).toEqual(['turn.started', 'snapshot', 'thread.activity', 'turn.completed'])

  // The child goes to sleep and the server restarts: it all still comes from the server
  link.close()
  const restarted = reopen()
  expect(restarted.mirrored('child')).toBe(true)
  const later = channel()
  restarted.subscribe('t1', later)
  tell(later, { sinceSeq: 0 })
  expect((later.sent as StreamMessage[]).map((message) => message.type)).toEqual(['thread.created', 'turn.started', 'turn.completed', 'snapshot'])

  // When the child is back, it's only asked for what came after
  const again = channel()
  restarted.attach(again, 'child')
  expect(again.sent).toEqual([{ type: 'sync', heads: { t1: 3 } }])
})

test('a thread archived while its child is away is archived for everyone, and the child is told once it’s back', async () => {
  const told: string[] = []
  let childArchived = false
  const { children, reopen } = await setUp({
    archive: async (_child, by, threadId, archived) => {
      told.push(`${by} ${threadId} ${archived}`)
      childArchived = archived
      return meta({ archived, headSeq: 2 })
    },
  })
  children.spawned('child', request, '/code/app')
  expect(children.archive('t1', true, 'phone')).toMatchObject({ archived: true })
  // Not connected: nothing to tell yet
  expect(told).toEqual([])

  // A device that turns up later, after a restart, sees it archived
  const restarted = reopen()
  expect(restarted.meta('t1')).toMatchObject({ archived: true })

  // The child comes back saying it isn't (it never heard): it's told, as the one who archived it
  const link = channel()
  restarted.attach(link, 'child')
  tell(link, { type: 'threads', node: 'child', threads: [meta()] })
  await tick()
  await tick()
  expect(told).toEqual(['phone t1 true'])
  expect(childArchived).toBe(true)
  expect(restarted.meta('t1')).toMatchObject({ archived: true, headSeq: 2 })

  // Taken: from now on the child's word is the thread's, unarchived included
  tell(link, { type: 'thread', node: 'child', meta: meta({ archived: false, headSeq: 3 }) })
  await tick()
  expect(restarted.meta('t1')).toMatchObject({ archived: false })
})

test('a child that turns an archive down isn’t asked again until it’s back; an unarchive meanwhile goes next', async () => {
  const told: boolean[] = []
  let refuse = true
  const { children } = await setUp({
    archive: async (_child, _by, _threadId, archived) => {
      told.push(archived)
      if (refuse) throw new Error('Not allowed')
      return meta({ archived, headSeq: 2 })
    },
  })
  const link = channel()
  children.attach(link, 'child')
  tell(link, { type: 'threads', node: 'child', threads: [meta()] })
  await tick()
  children.archive('t1', true, 'phone')
  for (let i = 0; i < 5; i++) await tick()
  expect(told).toEqual([true])
  expect(children.meta('t1')).toMatchObject({ archived: true })

  // Back again: asked again, and this time it takes it
  refuse = false
  tell(link, { type: 'threads', node: 'child', threads: [meta()] })
  for (let i = 0; i < 5; i++) await tick()
  expect(told).toEqual([true, true])
  expect(children.meta('t1')).toMatchObject({ archived: true, headSeq: 2 })
})

test('a child that never answers `sync` (one from before it) isn’t served from here', async () => {
  const { children } = await setUp()
  children.attach(channel(), 'old')
  expect(children.mirrored('old')).toBe(false)
})

test('a child can only speak for its own threads', async () => {
  const { children } = await setUp()
  children.spawned('child', request, '/code/app')
  const intruder = channel()
  children.attach(intruder, 'other')
  tell(intruder, { type: 'thread', node: 'other', meta: meta({ title: 'Mine now', headSeq: 9 }) })
  tell(intruder, { type: 'event', event: event(1, { type: 'thread.created', thread: meta({ title: 'Mine now' }) }) })
  await tick()
  expect(children.meta('t1')).toMatchObject({ title: 'Fix the tests', node: 'child' })
  expect(children.nodeOf('t1')).toBe('child')
})

test('a deleted thread’s history goes, and only the record that it was deleted is kept, for good', async () => {
  const { children, reopen, store } = await setUp()
  const said: ThreadsMessage[] = []
  children.watch((message) => said.push(message))
  const link = channel()
  children.attach(link, 'child')
  tell(link, { type: 'threads', node: 'child', threads: [meta()] })
  tell(link, { type: 'event', event: event(1, { type: 'thread.created', thread: meta() }) })
  await tick()
  const watching = channel()
  children.subscribe('t1', watching)
  tell(watching, { sinceSeq: 0 })
  // One that hasn't asked for anything yet is closed when it does
  const early = channel()
  children.subscribe('t1', early)

  children.delete('t1')
  expect(said.at(-1)).toEqual({ type: 'threads', node: 'child', threads: [], deleted: [{ id: 't1', deletedAt: expect.any(Number) }] })
  expect(children.meta('t1')).toBeUndefined()
  expect(children.wasDeleted('t1')).toBe(true)
  expect(watching.open).toBe(false)
  tell(early, { sinceSeq: 0 })
  expect(early.open).toBe(false)
  expect(early.sent).toEqual([])

  // The child, not knowing yet, goes on about it: none of that is taken
  tell(link, { type: 'thread', node: 'child', meta: meta({ headSeq: 5 }) })
  tell(link, { type: 'event', event: event(2, { type: 'turn.started', turnId: 'u', input: [], basedOn: 1, by: 'me' }) })
  await tick()
  expect(children.meta('t1')).toBeUndefined()

  // What a device connecting after a restart is told: it was deleted, and nothing else of it
  const restarted = reopen()
  expect(restarted.list()).toEqual([{ type: 'threads', node: 'child', threads: [], deleted: [{ id: 't1', deletedAt: expect.any(Number) }] }])
  expect(store().since('t1', 0)).toEqual([])
  expect(restarted.meta('t1')).toBeUndefined()
})

test('a child removed for good has its threads deleted with it', async () => {
  const { children, reopen } = await setUp()
  children.spawned('child', request, '/code/app')
  children.forget('child')
  const [listed] = children.list() as Extract<ThreadsMessage, { type: 'threads' }>[]
  expect(listed!.threads).toEqual([])
  expect(listed!.deleted?.map((deleted) => deleted.id)).toEqual(['t1'])
  expect(reopen().list()).toEqual(children.list())
})

test('what a child hears of the plan’s limits goes to its server', async () => {
  const heard: unknown[] = []
  const { children } = await setUp({ onLimits: (limits) => heard.push(limits) })
  const link = channel()
  children.attach(link, 'child')
  const limits = { harness: 'claude' as const, at: 1, session: { usedPercent: 12, windowMinutes: 300 } }
  tell(link, { type: 'limits', limits })
  await tick()
  expect(heard).toEqual([limits])
})
