import { afterAll, expect, test } from 'vitest'

import {
  deletionRequests, foldMesh, generateKeypair, KIND, MeshView, openRecord, RelayPool, randomKey, reclaimable, sealRecord, wrapKeys, worthRepairing,
  type MeshRecord,
} from '../src'
import { startRelay } from '../tools/dev-relay'

const [account, server, external, unadopted] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]
const [alive, gone, lapsed] = [generateKeypair(), generateKeypair(), generateKeypair()]
const meshKey = randomKey()
const seal = (record: MeshRecord, signer = server) => sealRecord(record, signer, account.pubkey, [meshKey])
const node = (subject: string, parent?: string) => ({ type: 'node' as const, subject, name: subject.slice(0, 6), capabilities: [], tags: [], ...(parent ? { parent } : {}) })

/** A server with three containers' worth of records: one alive, one revoked, one whose record lapsed */
function mesh() {
  const byAccount = [
    seal(node(server.pubkey), account),
    seal({ type: 'delegation', subject: server.pubkey, role: 'spawner' }, account),
    seal(node(external.pubkey), account),
    seal({ type: 'link', from: server.pubkey, to: external.pubkey }, account),
    seal({ type: 'link', from: server.pubkey, to: gone.pubkey }, account),
  ]
  const byServer = {
    alive: seal(node(alive.pubkey, server.pubkey)),
    gone: seal(node(gone.pubkey, server.pubkey)),
    // Lapsed: sealed without its expiration tag once past it, and not a member any more
    lapsed: seal({ ...node(lapsed.pubkey, server.pubkey), expires: 1 }),
    revoke: seal({ type: 'revocation', subject: gone.pubkey, at: Math.floor(Date.now() / 1000) - 10 }),
    toAlive: seal({ type: 'link', from: server.pubkey, to: alive.pubkey }),
    toGone: seal({ type: 'link', from: server.pubkey, to: gone.pubkey }),
    goneOut: seal({ type: 'link', from: gone.pubkey, to: external.pubkey }),
    lapsedOut: seal({ type: 'link', from: lapsed.pubkey, to: external.pubkey }),
    aliveOut: seal({ type: 'link', from: alive.pubkey, to: external.pubkey }),
    // Neither a child nor revoked: a server the view lacks right now keeps its links
    toUnadopted: seal({ type: 'link', from: server.pubkey, to: unadopted.pubkey }),
    keyForGone: wrapKeys(`key:${gone.pubkey}`, [meshKey], server, gone.pubkey, account.pubkey),
    keyForAlive: wrapKeys(`key:${alive.pubkey}`, [meshKey], server, alive.pubkey, account.pubkey),
  }
  const events = [...byAccount, ...Object.values(byServer)]
  const view = foldMesh(account.pubkey, events.flatMap((event) => openRecord(event, [meshKey]) ?? []))
  return { byAccount, byServer, events, view }
}

test('only the author’s records about its own gone containers are reclaimed', () => {
  const { byServer, events, view } = mesh()
  expect(view.nodes.has(alive.pubkey)).toBe(true)
  expect(view.nodes.has(gone.pubkey)).toBe(false)
  const found = reclaimable(events, { author: server.pubkey, view, meshKeys: [meshKey], alive: new Set() })
  const reasons = new Map(found.map(({ event, reason }) => [event, reason]))
  expect(reasons).toEqual(new Map([
    [byServer.gone, 'gone-node'],
    [byServer.lapsed, 'gone-node'],
    [byServer.toGone, 'gone-link'],
    [byServer.goneOut, 'gone-link'],
    [byServer.lapsedOut, 'gone-link'],
    [byServer.keyForGone, 'gone-key'],
  ]))
})

test('a container the server still has keeps its records, whatever the view says', () => {
  const { byServer, events } = mesh()
  // A view that's missing records: nothing but the server itself
  const partial = foldMesh(account.pubkey, mesh().byAccount.slice(0, 2).flatMap((event) => openRecord(event, [meshKey]) ?? []))
  const found = reclaimable(events, { author: server.pubkey, view: partial, meshKeys: [meshKey], alive: new Set([alive.pubkey, lapsed.pubkey]) })
  const kept = found.map(({ event }) => event)
  expect(kept).not.toContain(byServer.alive)
  expect(kept).not.toContain(byServer.aliveOut)
  expect(kept).not.toContain(byServer.lapsed)
  expect(kept).not.toContain(byServer.toUnadopted)
})

test('an admin’s records are never reclaimed', () => {
  const { events, view } = mesh()
  expect(reclaimable(events, { author: account.pubkey, view, meshKeys: [meshKey], alive: new Set() })).toEqual([])
})

test('repair passes on what’s in use, not what’s about gone nodes', () => {
  const { byAccount, byServer, view } = mesh()
  const repaired = (event: Parameters<typeof worthRepairing>[0]) => worthRepairing(event, view, [meshKey])
  expect(repaired(byServer.alive)).toBe(true)
  expect(repaired(byServer.aliveOut)).toBe(true)
  expect(repaired(byServer.keyForAlive)).toBe(true)
  expect(repaired(byServer.revoke)).toBe(true)
  for (const dead of [byServer.gone, byServer.lapsed, byServer.toGone, byServer.goneOut, byServer.keyForGone]) expect(repaired(dead)).toBe(false)
  // An admin's link to a revoked node is dead too; one we can't open is passed on as before
  expect(repaired(byAccount[4]!)).toBe(false)
  expect(worthRepairing(byServer.alive, new MeshView(account.pubkey), [])).toBe(true)
})

test('deletion requests name each slot and copy, in batches, signed by the author only', () => {
  const records = Array.from({ length: 120 }, (_, index) => seal({ type: 'link', from: server.pubkey, to: index.toString(16).padStart(64, '0') }))
  const requests = deletionRequests([...records, seal(node(server.pubkey), account)], server)
  expect(requests).toHaveLength(3)
  for (const request of requests) {
    expect(request.kind).toBe(KIND.deletion)
    expect(request.pubkey).toBe(server.pubkey)
    expect(request.tags).toContainEqual(['k', String(KIND.record)])
  }
  const a = requests.flatMap((request) => request.tags.filter(([name]) => name === 'a').map(([, value]) => value))
  expect(a).toHaveLength(120)
  expect(a[0]).toBe(`${KIND.record}:${server.pubkey}:link:${server.pubkey}:${'0'.repeat(64)}`)
  expect(requests.flatMap((request) => request.tags.filter(([name]) => name === 'e'))).toHaveLength(120)
})

const capped = await startRelay(0, { cap: 7 })
afterAll(() => capped.stop())

test('a capped relay is read in full, a page at a time, and honours deletion requests', async () => {
  const pool = new RelayPool([`ws://localhost:${capped.port}`])
  try {
    const now = Math.floor(Date.now() / 1000)
    const records = Array.from({ length: 30 }, (_, index) =>
      sealRecord({ type: 'link', from: server.pubkey, to: index.toString(16).padStart(64, '0') }, server, account.pubkey, [meshKey], now - index))
    for (const record of records) await pool.publish(record)
    const filter = { kinds: [KIND.record], authors: [server.pubkey] }
    expect(await pool.query(filter)).toHaveLength(7)
    const [all] = await pool.queryAll(filter, { pageSize: 5 })
    expect(all?.complete).toBe(true)
    expect(all?.events).toHaveLength(30)

    for (const request of deletionRequests(records.slice(0, 10), server)) {
      expect(await pool.publishEach(request)).toEqual([{ url: `ws://localhost:${capped.port}` }])
    }
    const [left] = await pool.queryAll(filter, { pageSize: 5 })
    expect(left?.events).toHaveLength(20)
  } finally {
    pool.close()
  }
}, 30_000)

test('more records in one second than a relay returns at once are reported as a partial read', async () => {
  const pool = new RelayPool([`ws://localhost:${capped.port}`])
  try {
    const signer = generateKeypair()
    const second = Math.floor(Date.now() / 1000)
    for (let index = 0; index < 10; index++) {
      await pool.publish(sealRecord({ type: 'link', from: signer.pubkey, to: index.toString(16).padStart(64, '0') }, signer, account.pubkey, [meshKey], second))
    }
    const [read] = await pool.queryAll({ kinds: [KIND.record], authors: [signer.pubkey] })
    expect(read?.complete).toBe(false)
    expect(read?.events).toHaveLength(7)
  } finally {
    pool.close()
  }
}, 30_000)
