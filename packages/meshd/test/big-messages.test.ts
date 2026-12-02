import { afterAll, expect, test } from 'vitest'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { chunksOf, generateKeypair, MeshView, Peers, readChunk, RelayPool, type Channel, type Keypair, type MeshSync, type Pubkey } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { createChannelRouter } from '../src/channels'

/*
 * Messages bigger than WebRTC carries whole (an image read with fs.read is megabytes) go in chunks and
 * arrive whole, in order with the rest, directly and through a node passing them on. A is a device;
 * B and C are nodes, and C echoes what it gets
 */

const nostr = await startRelay(0)
afterAll(() => nostr.stop())

const [account, a, b, c] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]
const view = new MeshView(account.pubkey)
view.admins.set(a.pubkey, { type: 'delegation', subject: a.pubkey, role: 'admin' })
for (const node of [b, c]) view.nodes.set(node.pubkey, { type: 'node', subject: node.pubkey, name: 'n', capabilities: ['relay'], tags: [] })
const mesh = { view } as MeshSync

const peers = (me: Keypair) => {
  const made = new Peers({
    me,
    relays: new RelayPool([`ws://localhost:${nostr.port}`]),
    createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
    iceServers: () => [],
    accept: () => true,
  })
  made.start()
  return made
}

const echo = (channel: Channel) => (channel.onmessage = (data) => void channel.send(data))
const node = (me: Keypair, parent?: Pubkey) => {
  const nodePeers = peers(me)
  const route = createChannelRouter({
    me, mesh, peers: nodePeers, parent,
    serve: { control: echo, events: echo, threads: (channel) => channel.close(), childThreads: (channel) => channel.close() },
  })
  nodePeers.onpeer = (peer) => (peer.onchannel = (channel) => route(channel, peer.pubkey))
  return nodePeers
}

// C is B's child, as a thread's container is its server's: it takes B's word on who a channel is from
const [bPeers, cPeers, aPeers] = [node(b), node(c, b.pubkey), peers(a)]
afterAll(() => [aPeers, bPeers, cPeers].forEach((each) => each.stop()))

const collect = (channel: Channel, count: number) => new Promise<(string | Uint8Array)[]>((resolve) => {
  const got: (string | Uint8Array)[] = []
  channel.onmessage = (data) => {
    got.push(data)
    if (got.length === count) resolve(got)
  }
})

const big = 'é'.repeat(1_500_000) + JSON.stringify({ end: true })
const bytes = Uint8Array.from({ length: 1_000_000 }, (_, index) => index % 251)

const roundTrip = async (channel: Channel) => {
  const back = collect(channel, 4)
  void channel.send('before')
  void channel.send(big)
  void channel.send(bytes)
  void channel.send('after')
  const [first, text, binary, last] = await back
  expect(first).toBe('before')
  expect(typeof text === 'string' && text.length === big.length && text === big).toBe(true)
  expect(binary).toBeInstanceOf(Uint8Array)
  expect(Buffer.from(binary as Uint8Array).equals(Buffer.from(bytes))).toBe(true)
  expect(last).toBe('after')
}

test('a message bigger than a connection carries arrives whole and in order', async () => {
  await roundTrip(await (await aPeers.connect(c.pubkey)).open('control'))
}, 30_000)

test('and through a node passing it on (the app reaching a thread’s container through its server)', async () => {
  await roundTrip(await (await aPeers.connect(b.pubkey)).open(`relay:${c.pubkey}:control`))
}, 30_000)

test('chunks are only chunks: other binary messages pass as they are', () => {
  const chunks = chunksOf(new TextEncoder().encode('hello world'), true, 14)
  expect(chunks.length).toBe(3)
  expect(chunks.map((chunk) => readChunk(chunk)?.last)).toEqual([false, false, true])
  expect(readChunk(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10))).toBeNull()
})
