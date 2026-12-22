import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from 'vitest'
import { RpcError, type SpawnedChild, type ThreadMeta, type ThreadsMessage } from '@patisserie/core'

import { createHandlers, type CallChild, type Caller, type HandlersDeps } from '../src/handlers'
import { ChildLog, ChildThreads } from '../src/threads/children'

/*
 * A container started before servers kept their children's threads, and asleep since, never reported
 * its threads: its server didn't know them, so archiving one (or deleting it) fell through to the
 * server's own threads, failed, and stayed on the one device that asked. The server now takes them
 * on when asked about one, waking the container, and from then on answers for them like any other
 */

const meta = (patch: Partial<ThreadMeta> = {}): ThreadMeta => ({
  id: 'old-thread', title: 'From before', cwd: '/workspace', harness: 'claude', approval: 'auto', node: 'old-child', createdAt: 1, updatedAt: 1,
  headSeq: 40, activity: 'idle', preview: '', archived: false, ...patch,
})

const phone: Caller = { pubkey: 'phone', admin: true }

async function setUp() {
  const path = join(await mkdtemp(join(tmpdir(), 'adopt-')), 'meshd.db')
  const children = new ChildThreads({ store: new ChildLog(path) })
  const calls: string[] = []
  const stopped: string[] = []
  const containers: SpawnedChild[] = [{ node: 'old-child', threadId: 'old-thread', state: 'exited', folder: '/code/app' }]
  const callChild = (async (child, caller, method, params) => {
    calls.push(`${caller} → ${child} ${method}`)
    if (method === 'thread.list') return [meta()]
    if (method === 'thread.update') return meta({ ...(params as Partial<ThreadMeta>), headSeq: 41 })
    if (method === 'turn.send') return { ok: true }
    throw new Error(`unexpected ${method}`)
  }) as CallChild
  const threads = {
    has: () => false,
    update: (threadId: string) => {
      throw RpcError.notFound(`No thread ${threadId} on this node`)
    },
    delete: (threadId: string) => {
      throw RpcError.notFound(`No thread ${threadId} on this node`)
    },
  }
  const spawner = {
    childFor: async (threadId: string) => containers.find((container) => container.threadId === threadId),
    discard: async (node: string, forget?: () => Promise<unknown>) => { await forget?.().catch(() => {}); stopped.push(node) },
  }
  const handlers = createHandlers({ threads, spawner, children, callChild } as unknown as HandlersDeps)
  const call = <M extends keyof typeof handlers>(method: M, params: Parameters<(typeof handlers)[M]>[0]) =>
    (handlers[method] as (params: unknown, caller: Caller) => Promise<unknown>)(params, phone)
  return { children, calls, stopped, call, reopen: () => new ChildThreads({ store: new ChildLog(path) }) }
}

test('archiving a thread in a container its server never held takes the thread on, and keeps the archive for every device', async () => {
  const { children, calls, call, reopen } = await setUp()

  expect(await call('thread.update', { threadId: 'old-thread', archived: true })).toMatchObject({ id: 'old-thread', archived: true })
  // The container was woken to say what it has, on the phone's behalf
  expect(calls).toEqual(['phone → old-child thread.list'])
  expect(children.nodeOf('old-thread')).toBe('old-child')

  // Listed, archived and in the server's folder, for a device that connects now or after a restart
  for (const held of [children, reopen()]) {
    const [listed] = held.list() as Extract<ThreadsMessage, { type: 'threads' }>[]
    expect(listed).toMatchObject({ node: 'old-child', folder: '/code/app' })
    expect(listed!.threads).toEqual([expect.objectContaining({ id: 'old-thread', archived: true })])
  }

  // Held from now on: the container isn't asked again
  await call('thread.update', { threadId: 'old-thread', archived: false })
  expect(calls).toHaveLength(1)
  expect(children.meta('old-thread')).toMatchObject({ archived: false })
})

test('a new title, a message and a deletion reach a container its server never held, too', async () => {
  const first = await setUp()
  expect(await first.call('thread.update', { threadId: 'old-thread', title: 'Renamed' })).toMatchObject({ title: 'Renamed' })
  expect(first.calls).toEqual(['phone → old-child thread.list', 'phone → old-child thread.update'])

  const second = await setUp()
  expect(await second.call('turn.send', { threadId: 'old-thread', turnId: 'u', input: [], basedOn: 40, mode: 'queue' })).toEqual({ ok: true })
  expect(second.calls).toEqual(['phone → old-child thread.list', 'phone → old-child turn.send'])

  const third = await setUp()
  await third.call('thread.delete', { threadId: 'old-thread' })
  expect(third.children.wasDeleted('old-thread')).toBe(true)
  // Its only thread: the container goes too, once it has let go of any snapshots (its history isn't here to say)
  expect(third.calls).toEqual(['phone → old-child thread.list', 'phone → old-child thread.delete'])
  expect(third.stopped).toEqual(['old-child'])
})

test('a thread in no container of the server’s is still its own to answer for (or not)', async () => {
  const { calls, call } = await setUp()
  await expect(call('thread.update', { threadId: 'elsewhere', archived: true })).rejects.toThrow(/No thread elsewhere/)
  expect(calls).toEqual([])
})
