import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, vi } from 'vitest'
import { generateKeypair, MeshView, type Peer, type MeshSync, type NodeRecord, type SpawnedChild, type ThreadMeta } from '@patisserie/core'

import { Directory } from '../src/directory'
import { Spawner, type ContainerRuntime, type SpawnerDeps } from '../src/spawn'

const me = { pubkey: 'me', secret: new Uint8Array() }
const now = () => Math.floor(Date.now() / 1000)
const record = (subject: string, expires = now() + 7 * 86_400): NodeRecord => ({ type: 'node', subject, name: subject, capabilities: [], tags: [], parent: 'me', expires })
const meta = (patch: Partial<ThreadMeta>): ThreadMeta => ({ id: 't', activity: 'idle', archived: false, updatedAt: Date.now(), ...patch }) as ThreadMeta

function setup(children: SpawnedChild[], nodes: NodeRecord[], threads: Record<string, ThreadMeta[]>, deleted: string[] = []) {
  const calls: string[] = []
  const published: unknown[] = []
  const runtime: ContainerRuntime = {
    run: async () => {},
    stop: async (node) => void calls.push(`stop ${node}`),
    list: async () => children,
    suspend: async (node) => void calls.push(`suspend ${node}`),
    resume: async (node) => void calls.push(`resume ${node}`),
  }
  const view = new MeshView('account')
  for (const node of nodes) view.nodes.set(node.subject, node)
  const mesh = { view, publish: async (entry: unknown) => void published.push(entry) } as unknown as MeshSync
  const spawner = new Spawner({ me, config: { stateDir: join(tmpdir(), 'sweep-none') }, mesh, runtime, threadsOf: (node: string) => threads[node] ?? [], wasDeleted: (id: string) => deleted.includes(id), idleMs: 60_000 } as unknown as SpawnerDeps)
  return { spawner, calls, published, view }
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

test('a child and its spawner’s links are renewed together', async () => {
  const { spawner, published, view } = setup([{ node: 'old', threadId: 'x', state: 'exited' }], [record('me'), record('old', now() + 3_600)], {})
  for (const signer of ['me', 'admin']) {
    view.expiringLinks.push({ signer, at: now(), record: { type: 'link', from: signer, to: 'old', expires: now() + 3_600 } })
  }
  await spawner.sweep()
  const expires = (published[1] as NodeRecord).expires!
  expect(expires).toBeGreaterThan(now() + 6 * 86_400)
  expect(published).toEqual([{ type: 'link', from: 'me', to: 'old', expires }, record('old', expires)])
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

test('a legacy image receives explicit sibling links in both directions without reviving an unlink', async () => {
  const older = record('older')
  const legacy = { ...record('legacy'), siblingLinks: ['older', 'denied'] }
  const newer = { ...record('newer'), siblingLinks: ['legacy'] }
  const { spawner, published, view } = setup([], [record('me'), older, legacy, newer], {})
  view.links.set('legacy', new Set(['older']))
  view.links.set('newer', new Set(['legacy']))
  await spawner.legacyLinks('legacy')
  expect(published).toEqual([
    { type: 'link', from: 'legacy', to: 'older', expires: legacy.expires },
    { type: 'link', from: 'newer', to: 'legacy', expires: newer.expires },
    { ...legacy, siblingLinks: undefined },
  ])
})

test('idle servers only list children at the minute sweep and retry disconnected children promptly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reconnect-'))
  vi.useFakeTimers()
  const view = new MeshView('account')
  view.nodes.set('me', record('me'))
  view.spawners.set('me', { type: 'delegation', role: 'spawner', subject: 'me' })
  const mesh = { view }
  const directory = new Directory(dir, 'me', view, (next) => { mesh.view = next })
  const key = generateKeypair()
  const node = key.pubkey
  const children: SpawnedChild[] = []
  const list = vi.fn(async () => children)
  const connect = vi.fn(async () => {})
  const runtime = { list, exchange: async () => '', resume: async () => {} }
  const spawner = new Spawner({ me, mesh, directory, runtime, connect } as unknown as SpawnerDeps)
  try {
    spawner.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(1)
    directory.add(record(node), key)
    children.push({ node, threadId: 't', state: 'running' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledWith(node)
    let disconnect!: () => void
    const closed = new Promise<void>((resolve) => { disconnect = resolve })
    directory.connected({ pubkey: node, closed, open: () => new Promise(() => {}) } as unknown as Peer)
    list.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(1)
    disconnect()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(2)
    children[0]!.state = 'exited'
    await spawner.sweep()
    list.mockClear()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(list).toHaveBeenCalledTimes(1)
    expect(await spawner.wake(node)).toBe(true)
    children[0]!.state = 'running'
    await vi.advanceTimersByTimeAsync(10_000)
    expect(connect).toHaveBeenCalledTimes(3)
  } finally {
    spawner.stopSweeping()
    vi.useRealTimers()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a deleted thread’s container goes once it has let go of the thread’s snapshots, or can’t', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const child: SpawnedChild = { node: 'child', threadId: 'gone', state: 'exited' }
  const { spawner, calls } = setup([child], [record('me'), record('child')], {}, ['gone'])
  let forgotten = () => {}
  const removing = spawner.discard('child', () => new Promise<void>((resolve) => { forgotten = resolve }).then(() => void calls.push('forgot')))
  // The minute sweep doesn't take it for one left over meanwhile
  await spawner.sweep()
  expect(calls).toEqual([])
  forgotten()
  await removing
  expect(calls).toEqual(['forgot', 'stop child'])

  calls.length = 0
  await spawner.discard('child', async () => { throw new Error('its image is gone') })
  expect(calls).toEqual(['stop child'])
  // One this server stopped in the middle of removing goes at the next sweep
  calls.length = 0
  await spawner.sweep()
  expect(calls).toEqual(['stop child'])
  vi.restoreAllMocks()
})
