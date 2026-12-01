import { describe, expect, test } from 'vitest'

import { foldMesh, generateKeypair, MAX_HOPS, planRoutes, routeLabel, type Keypair, type MeshRecord, type NodeRecord, type Signed } from '../src'

const [account, a, b, c, d, e] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]
const [A, B, C, D, E] = [a, b, c, d, e].map((key) => key.pubkey) as [string, string, string, string, string]

describe('planRoutes', () => {
  test('finds the shortest path from each first hop to the target', () => {
    // A ── B ── C ── D, and B ── E
    const neighbors = new Map([[A, [B]], [B, [C, E]], [C, [D]]])
    expect(planRoutes({ target: D, firstHops: [B], neighbors })).toEqual([[B, C, D]])
    expect(planRoutes({ target: D, firstHops: [E, B], neighbors })).toEqual([[B, C, D], [E, B, C, D]])
  })

  test('a connection either end reports works both ways', () => {
    expect(planRoutes({ target: D, firstHops: [B], neighbors: new Map([[D, [C]], [C, [B]]]) })).toEqual([[B, C, D]])
  })

  test('a first hop with no known path still tries the target directly', () => {
    expect(planRoutes({ target: D, firstHops: [B], neighbors: new Map() })).toEqual([[B, D]])
  })

  test('never routes through the nodes to avoid, nor straight to the target as its own hop', () => {
    const neighbors = new Map([[B, [A]], [A, [D]]])
    expect(planRoutes({ target: D, firstHops: [B, D], neighbors, avoid: [A] })).toEqual([[B, D]])
  })

  test('leaves out routes longer than the hop limit', () => {
    const chain = Array.from({ length: MAX_HOPS + 2 }, () => generateKeypair().pubkey)
    const neighbors = new Map(chain.slice(0, -1).map((node, index) => [node, [chain[index + 1]!]]))
    const target = chain.at(-1)!
    expect(planRoutes({ target, firstHops: [chain[1]!], neighbors })[0]).toHaveLength(MAX_HOPS + 1)
    expect(planRoutes({ target, firstHops: [chain[0]!], neighbors })).toEqual([])
  })
})

describe('routeLabel', () => {
  test('names every hop after the first, sealed for the last', () => {
    expect(routeLabel([B, C, D], 'control')).toBe(`relay:${C}:relay:${D}:sealed:control`)
    expect(routeLabel([B, D], 'control')).toBe(`relay:${D}:sealed:control`)
  })
})

describe('neighbors records', () => {
  const T = 1_000_000
  const signed = (signer: Keypair, record: MeshRecord, at = T): Signed => ({ signer: signer.pubkey, at, record })
  const node = (subject: Keypair): NodeRecord => ({ type: 'node', subject: subject.pubkey, name: 'n', capabilities: ['relay'], tags: [] })
  const members = [node(b), node(c)].map((record) => signed(account, record))

  test('a node says who it’s connected to, and only for itself', () => {
    const view = foldMesh(account.pubkey, [
      ...members,
      signed(b, { type: 'neighbors', subject: B, nodes: [C], expires: T + 60 }),
      signed(c, { type: 'neighbors', subject: B, nodes: [], expires: T + 60 }, T + 5),
    ], T + 10)
    expect(view.neighbors.get(B)).toEqual([C])
  })

  test('drops what expired, and nodes that aren’t members', () => {
    const view = foldMesh(account.pubkey, [
      ...members,
      signed(b, { type: 'neighbors', subject: B, nodes: [C, E], expires: T + 60 }),
      signed(c, { type: 'neighbors', subject: C, nodes: [B], expires: T + 5 }),
    ], T + 10)
    expect(view.neighbors.get(B)).toEqual([C])
    expect(view.neighbors.has(C)).toBe(false)
  })
})
