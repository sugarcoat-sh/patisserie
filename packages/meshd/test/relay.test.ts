import { afterAll, beforeAll, expect, test, vi } from 'vitest'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { generateKeypair, KIND, MeshView, Peers, RelayPool, relayNodes, Routes, type Channel, type Keypair, type MeshSync, type Pubkey } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { createChannelRouter } from '../src/channels'

/*
 * Routing through the mesh, with real WebRTC connections. A is a device; B, C and D are nodes, none
 * of them public. Who can connect to whom:
 *
 *   A ── B ── C ── D
 *
 * A wants D. "Can't connect" is a node refusing the offer, as an unreachable NAT would leave it
 * unanswered. Nodes publish who they're connected to; here the map is given.
 */

const nostr = await startRelay(0)
afterAll(() => nostr.stop())

const [account, a, b, c, d] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]

const view = new MeshView(account.pubkey)
view.admins.set(a.pubkey, { type: 'delegation', subject: a.pubkey, role: 'admin' })
for (const node of [b, c, d]) view.nodes.set(node.pubkey, { type: 'node', subject: node.pubkey, name: 'n', capabilities: ['relay'], tags: [] })
view.neighbors.set(b.pubkey, [c.pubkey])
view.neighbors.set(c.pubkey, [d.pubkey])
const mesh = { view } as MeshSync

/** Who each one answers */
const reachable: Record<Pubkey, Pubkey[]> = {
  [b.pubkey]: [a.pubkey, c.pubkey],
  [c.pubkey]: [b.pubkey, d.pubkey],
  [d.pubkey]: [c.pubkey],
}

const peers = (me: Keypair) => {
  const made = new Peers({
    me,
    relays: new RelayPool([`ws://localhost:${nostr.port}`]),
    createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
    iceServers: () => [],
    accept: (pubkey) => reachable[me.pubkey]?.includes(pubkey) ?? false,
  })
  made.start()
  return made
}

/** A node serving `control` by saying who it believes the channel is from */
const node = (me: Keypair) => {
  const nodePeers = peers(me)
  const route = createChannelRouter({
    me,
    mesh,
    peers: nodePeers,
    serve: {
      control: (channel, origin) => void channel.send(`hello ${origin}`),
      events: (channel) => channel.close(),
      threads: (channel) => channel.close(),
      childThreads: (channel) => channel.close(),
    },
  })
  nodePeers.onpeer = (peer) => (peer.onchannel = (channel) => route(channel, peer.pubkey))
  return nodePeers
}

const [bPeers, cPeers, dPeers, aPeers] = [node(b), node(c), node(d), peers(a)]
afterAll(() => [aPeers, bPeers, cPeers, dPeers].forEach((each) => each.stop()))

beforeAll(async () => {
  await vi.waitFor(() => expect([a, b, c, d].every(({ pubkey }) => nostr.subscribed(KIND.sealed, pubkey))).toBe(true), { timeout: 5_000 })
})

const firstMessage = (channel: Channel) => new Promise<string>((resolve) => (channel.onmessage = (data) => resolve(String(data))))
const closesUnanswered = async (channel: Channel) => {
  const got: unknown[] = []
  channel.onmessage = (data) => got.push(data)
  await channel.closed
  return got.filter((data) => typeof data === 'string')
}

// Retried: on a loaded machine (CI's), real WebRTC connections now and then stall here past the
// timeout (about 1 run in 50 locally with the CPU busy). Not understood yet; a retry starts it afresh
test('A reaches D through B and C, and D knows it’s A', { timeout: 30_000, retry: 2 }, async () => {
  const routes = new Routes({ me: a, peers: aPeers, relays: () => relayNodes(view), neighbors: () => view.neighbors })

  const channel = await routes.open(d.pubkey, 'control')
  expect(await firstMessage(channel)).toBe(`hello ${a.pubkey}`)
  expect(routes.relaysFor(d.pubkey)).toEqual([b.pubkey, c.pubkey])

  // The next channel takes the route that worked, without waiting on direct again
  const started = Date.now()
  expect(await firstMessage(await routes.open(d.pubkey, 'control'))).toBe(`hello ${a.pubkey}`)
  expect(Date.now() - started).toBeLessThan(3_000)
})

test('a node along the way can’t pass as someone else to the end of the route', async () => {
  // B, on the route, opens a sealed channel to D through C claiming it's from A: it can't finish the handshake
  const forged = await (await bPeers.connect(c.pubkey)).open(`from:${a.pubkey}:relay:${d.pubkey}:sealed:control`)
  await forged.send(Uint8Array.of(1, 2, ...new Uint8Array(32).fill(7)))
  await new Promise((resolve) => setTimeout(resolve, 500))
  await forged.send(new Uint8Array(21))
  expect(await closesUnanswered(forged)).toEqual([])
}, 30_000)

test('a node won’t pass on an unsealed channel for an origin it can’t check', async () => {
  // B asks C to take an unsealed channel on to D "from A": C can't check that, so refuses
  const unsealed = await (await bPeers.connect(c.pubkey)).open(`from:${a.pubkey}:relay:${d.pubkey}:control`)
  expect(await closesUnanswered(unsealed)).toEqual([])
}, 30_000)
