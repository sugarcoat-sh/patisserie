import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, expect, test, vi } from 'vitest'

import { generateKeypair, KIND, MeshSync, randomKey, RelayPool, type NodeRecord } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { NostrCleaner } from '../src/nostr-cleanup'

/* A server's old containers' records, on a relay that caps every answer as public ones do */

const relay = await startRelay(0, { cap: 4 })
const dir = mkdtempSync(join(tmpdir(), 'nostr-cleanup-'))
afterAll(async () => {
  await relay.stop()
  rmSync(dir, { recursive: true, force: true })
})

test('a server deletes the records of its gone containers, keeps the rest, and keeps a copy', async () => {
  const url = `ws://localhost:${relay.port}`
  const [account, server, external, alive, gone, lapsed] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]
  const meshKey = randomKey()
  const node = (subject: string, parent?: string): NodeRecord => ({ type: 'node', subject, name: subject.slice(0, 6), capabilities: [], tags: [], ...(parent ? { parent } : {}) })

  // A second apart, as they'd have been written: more in one second than a relay returns at once can't all be read
  vi.useFakeTimers({ toFake: ['Date'] })
  let tick = Date.now() - 100_000
  const step = () => vi.setSystemTime(tick += 1000)

  const adminPool = new RelayPool([url])
  const admin = new MeshSync({ relays: adminPool, me: account, account: account.pubkey, meshKeys: [meshKey] })
  step()
  await admin.publish(node(server.pubkey))
  step()
  await admin.publish({ type: 'delegation', subject: server.pubkey, role: 'spawner' })
  step()
  await admin.publish(node(external.pubkey))
  step()
  await admin.publish({ type: 'link', from: server.pubkey, to: external.pubkey })

  const pool = new RelayPool([url])
  const mesh = new MeshSync({ relays: pool, me: server, account: account.pubkey, meshKeys: [meshKey] })
  step()
  await mesh.publish(node(alive.pubkey, server.pubkey))
  step()
  await mesh.publish(node(gone.pubkey, server.pubkey))
  step()
  await mesh.publish({ ...node(lapsed.pubkey, server.pubkey), expires: 1 })
  step()
  await mesh.publish({ type: 'link', from: server.pubkey, to: alive.pubkey })
  step()
  await mesh.publish({ type: 'link', from: server.pubkey, to: gone.pubkey })
  step()
  await mesh.publish({ type: 'link', from: gone.pubkey, to: external.pubkey })
  step()
  await mesh.publish({ type: 'link', from: lapsed.pubkey, to: external.pubkey })
  step()
  await mesh.publish({ type: 'link', from: alive.pubkey, to: external.pubkey })
  step()
  await mesh.shareKey(gone.pubkey)
  step()
  await mesh.publish({ type: 'revocation', subject: gone.pubkey, at: Math.floor(Date.now() / 1000) })
  vi.useRealTimers()
  // As its subscription would have, over time: one capped query can't load the mesh
  mesh.fromParent(admin.records())
  await vi.waitFor(() => expect(mesh.view.nodes.has(server.pubkey)).toBe(true))

  const cleaner = new NostrCleaner({ me: server, account: account.pubkey, relays: pool, mesh, stateDir: dir, alive: async () => [alive.pubkey] })
  const dead = [
    `key:${gone.pubkey}`,
    `link:${gone.pubkey}:${external.pubkey}`,
    `link:${lapsed.pubkey}:${external.pubkey}`,
    `link:${server.pubkey}:${gone.pubkey}`,
    `node:${gone.pubkey}`,
    `node:${lapsed.pubkey}`,
  ].sort()

  const preview = await cleaner.run({ dryRun: true })
  expect(preview.records.map((record) => record.tag)).toEqual(dead)
  expect(preview.records.every((record) => record.relays === 1 && record.bytes > 0)).toBe(true)
  // The live container's node and links, and the revocation
  expect(preview.kept.records).toBe(4)
  expect(preview.unread).toEqual([])
  expect(preview.relays).toBeUndefined()

  const filter = { kinds: [KIND.record], authors: [server.pubkey] }
  const cleaned = await cleaner.run({ dryRun: false })
  expect(cleaned.relays).toEqual([{ url, requested: 1, remaining: 0 }])
  const [held] = await pool.queryAll(filter)
  expect(held!.events.map((event) => event.tags.find(([name]) => name === 'd')?.[1]).sort()).toEqual([
    `link:${alive.pubkey}:${external.pubkey}`,
    `link:${server.pubkey}:${alive.pubkey}`,
    `node:${alive.pubkey}`,
    `revoke:${gone.pubkey}`,
  ].sort())
  expect(readFileSync(cleaned.archive!, 'utf8').trim().split('\n')).toHaveLength(6)
  expect(readdirSync(join(dir, 'nostr-archive'))).toHaveLength(1)
  // Forgotten here, so never passed on again
  expect(mesh.records().some((event) => dead.includes(event.tags.find(([name]) => name === 'd')?.[1] ?? ''))).toBe(false)

  const again = await cleaner.run({ dryRun: false })
  expect(again.records).toEqual([])
  expect(again.relays).toBeUndefined()

  for (const stop of [() => mesh.stop(), () => admin.stop(), () => pool.close(), () => adminPool.close()]) stop()
}, 60_000)

test('nothing is touched before the mesh is loaded, or when the runtime can’t list its containers', async () => {
  const pool = new RelayPool([`ws://localhost:${relay.port}`])
  const [account, server] = [generateKeypair(), generateKeypair()]
  const mesh = new MeshSync({ relays: pool, me: server, account: account.pubkey, meshKeys: [randomKey()] })
  const cleaner = new NostrCleaner({ me: server, account: account.pubkey, relays: pool, mesh, stateDir: dir, alive: async () => { throw new Error('Docker is down') } })
  await expect(cleaner.run({ dryRun: true })).rejects.toThrow('isn’t loaded')
  mesh.view.nodes.set(server.pubkey, { type: 'node', subject: server.pubkey, name: 's', capabilities: [], tags: [] })
  await expect(cleaner.run({ dryRun: false })).rejects.toThrow('Docker is down')
  pool.close()
})
