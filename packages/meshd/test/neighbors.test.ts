import { expect, test, vi } from 'vitest'
import { randomKey, type MeshRecord, type MeshSync, type Peers } from '@patisserie/core'

import { Neighbors } from '../src/neighbors'

/** A server in a mesh the test changes, with nodes that answer (`reachable`) or don't */
function setUp() {
  const nodes = new Map<string, { subject: string; capabilities: string[] }>()
  const published: string[][] = []
  const mesh = { view: { nodes, revoked: new Set() }, meshKeys: [randomKey()], publish: async (record: MeshRecord) => void (record.type === 'neighbors' && published.push(record.nodes)) }
  const connected = new Set<string>()
  const reachable = new Set<string>()
  const dialed: string[] = []
  const peers = {
    get: (node: string) => (connected.has(node) ? {} : undefined),
    connected: () => [...connected],
    connect: async (node: string) => {
      dialed.push(node)
      await new Promise((resolve) => setTimeout(resolve, 200))
      if (!reachable.has(node)) throw new Error('Unreachable')
      connected.add(node)
    },
  }
  const neighbors = new Neighbors({ me: 'me', mesh: mesh as unknown as MeshSync, peers: peers as unknown as Peers, log: () => {} })
  return { neighbors, dialed, published, reachable, join: (...joined: string[]) => joined.forEach((node) => nodes.set(node, { subject: node, capabilities: ['relay'] })) }
}

test('a server connects to the others as soon as it knows of them, and says so once it has', async () => {
  vi.useFakeTimers()
  const { neighbors, dialed, published, reachable, join } = setUp()
  reachable.add('b')
  neighbors.start()
  // The mesh is read a moment after it starts, a record at a time
  for (const node of ['me', 'b', 'gone']) {
    join(node)
    neighbors.meshChanged()
  }
  await vi.advanceTimersByTimeAsync(1_000)
  expect(dialed).toEqual(['b', 'gone'])
  expect(published).toEqual([['b']])

  // Another joins; the one that couldn't be reached isn't dialed again just for that
  reachable.add('c')
  join('c')
  neighbors.meshChanged()
  await vi.advanceTimersByTimeAsync(1_000)
  expect(dialed).toEqual(['b', 'gone', 'c'])

  neighbors.meshChanged()
  neighbors.stop()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(dialed).toHaveLength(3)
  vi.useRealTimers()
})
