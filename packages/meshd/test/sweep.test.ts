import { expect, test } from 'vitest'
import type { MeshSync, NodeRecord, SpawnedChild, ThreadMeta } from '@patisserie/core'

import { Spawner, type ContainerRuntime, type SpawnerDeps } from '../src/spawn'

const me = { pubkey: 'me', secret: new Uint8Array() }
const now = () => Math.floor(Date.now() / 1000)
const record = (subject: string, expires = now() + 7 * 86_400): NodeRecord => ({ type: 'node', subject, name: subject, capabilities: [], tags: [], parent: 'me', expires })
const meta = (patch: Partial<ThreadMeta>): ThreadMeta => ({ id: 't', activity: 'idle', archived: false, updatedAt: Date.now(), ...patch }) as ThreadMeta

function setup(children: SpawnedChild[], nodes: NodeRecord[], threads: Record<string, ThreadMeta[]>) {
  const calls: string[] = []
  const published: unknown[] = []
  const runtime: ContainerRuntime = {
    run: async () => {},
    stop: async (node) => void calls.push(`stop ${node}`),
    list: async () => children,
    suspend: async (node) => void calls.push(`suspend ${node}`),
    resume: async (node) => void calls.push(`resume ${node}`),
  }
  const view = { nodes: new Map(nodes.map((node) => [node.subject, node])), spawners: new Map() }
  const mesh = { view, publish: async (entry: unknown) => void published.push(entry) } as unknown as MeshSync
  const spawner = new Spawner({ me, mesh, runtime, threadsOf: (node: string) => threads[node] ?? [], idleMs: 60_000 } as unknown as SpawnerDeps)
  return { spawner, calls, published }
}

test('a sweep removes revoked children, suspends archived and idle ones, and leaves busy ones', async () => {
  const children: SpawnedChild[] = ['gone', 'archived', 'idle', 'busy', 'fresh'].map((node) => ({ node, threadId: node, state: 'running' }))
  const { spawner, calls } = setup(children, [record('me'), ...['archived', 'idle', 'busy', 'fresh'].map((node) => record(node))], {
    gone: [meta({ id: 'gone' })],
    archived: [meta({ archived: true, updatedAt: Date.now() })],
    idle: [meta({ updatedAt: Date.now() - 120_000 })],
    busy: [meta({ activity: 'thinking', updatedAt: Date.now() - 120_000 })],
    fresh: [meta({ updatedAt: Date.now() })],
  })
  await spawner.sweep()
  expect(calls).toEqual(['stop gone', 'suspend archived', 'suspend idle'])
})

test('another server’s containers on the same Docker daemon are left alone, even ones this server can’t place in the mesh', async () => {
  const children: SpawnedChild[] = ['unknown', 'theirs'].map((node) => ({ node, threadId: node, state: 'running' }))
  const theirs: NodeRecord = { ...record('theirs', now() + 3_600), parent: 'them' }
  const { spawner, calls, published } = setup(children, [record('me'), theirs], { unknown: [], theirs: [] })
  await spawner.sweep()
  expect(calls).toEqual([])
  expect(published).toEqual([])
})

test('nothing is swept until the mesh is loaded', async () => {
  const { spawner, calls } = setup([{ node: 'gone', threadId: 'x', state: 'running' }], [], {})
  await spawner.sweep()
  expect(calls).toEqual([])
})

test('a record about to lapse is renewed', async () => {
  const { spawner, published } = setup([{ node: 'old', threadId: 'x', state: 'exited' }], [record('me'), record('old', now() + 3_600)], {})
  await spawner.sweep()
  expect(published).toHaveLength(1)
  expect((published[0] as NodeRecord).expires).toBeGreaterThan(now() + 6 * 86_400)
})

test('waking starts a suspended child of ours, once, and nothing else', async () => {
  const { spawner, calls } = setup([{ node: 'sleepy', threadId: 'x', state: 'exited' }, { node: 'up', threadId: 'y', state: 'running' }], [record('me'), record('sleepy'), record('up')], {})
  expect(await Promise.all([spawner.wake('sleepy'), spawner.wake('sleepy')])).toEqual([true, true])
  expect(await spawner.wake('up')).toBe(false)
  expect(await spawner.wake('stranger')).toBe(false)
  expect(calls).toEqual(['resume sleepy'])
})

test('a child whose agent left something running in the background isn’t suspended, however long it has been idle', async () => {
  const children: SpawnedChild[] = ['watching', 'done'].map((node) => ({ node, threadId: node, state: 'running' }))
  const { spawner, calls } = setup(children, [record('me'), record('watching'), record('done')], {
    watching: [meta({ updatedAt: Date.now() - 120_000, background: [{ id: 'w', kind: 'monitor', description: 'Watch the deploy' }] })],
    done: [meta({ updatedAt: Date.now() - 120_000, background: [] })],
  })
  await spawner.sweep()
  expect(calls).toEqual(['suspend done'])
})
