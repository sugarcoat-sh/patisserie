import { connect, createServer, type Socket } from 'node:net'

import { afterAll, expect, test, vi } from 'vitest'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { generateKeypair, KIND, Peers, RelayPool, unseal, type Keypair, type Relays } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { sleep } from '../src/platform'

/*
 * A node that hears an offer before it knows the sender is a member (it has just started, and not
 * read the mesh yet) holds it, and answers once it does: the dialer isn't left waiting for a timeout.
 */

const relay = await startRelay(0)
afterAll(() => relay.stop())

const peers = (me: Keypair, accept: () => boolean, instance?: string, relays: Relays = new RelayPool([`ws://localhost:${relay.port}`])) => new Peers({
  me,
  instance,
  relays,
  createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
  iceServers: () => [],
  accept,
})

test('an offer heard too early is answered once the sender is known', async () => {
  let known = false
  const [nodeKey, dialerKey] = [generateKeypair(), generateKeypair()]
  const node = peers(nodeKey, () => known)
  const dialer = peers(dialerKey, () => false)
  node.start()
  dialer.start()
  await sleep(100)

  const connected = dialer.connect(nodeKey.pubkey)
  await sleep(500)
  expect(node.get(dialerKey.pubkey)).toBeUndefined()

  // The node reads the mesh, and now the dialer is a member
  known = true
  node.reconsider()
  const peer = await Promise.race([connected, sleep(5_000).then(() => null)])
  expect(peer).not.toBeNull()

  node.stop()
  dialer.stop()
}, 10_000)

test('a node that comes up while it’s being dialed is reached then: the offer goes again when it says so, and in a while if it doesn’t', async () => {
  for (const announces of [true, false]) {
    const [nodeKey, dialerKey] = [generateKeypair(), generateKeypair()]
    const dialer = peers(dialerKey, () => false)
    const up = vi.fn()
    dialer.onup = up
    dialer.start()
    await vi.waitFor(() => expect(relay.subscribed(KIND.sealed, dialerKey.pubkey)).toBe(true))
    const connected = dialer.connect(nodeKey.pubkey)
    // The offer has come and gone
    await sleep(700)

    const started = Date.now()
    const node = peers(nodeKey, () => true)
    node.start()
    await vi.waitFor(() => expect(relay.subscribed(KIND.sealed, nodeKey.pubkey)).toBe(true))
    if (announces) await node.announce([dialerKey.pubkey])
    expect((await connected).pubkey).toBe(nodeKey.pubkey)
    if (announces) {
      expect(Date.now() - started).toBeLessThan(2_500)
      expect(up).toHaveBeenCalledExactlyOnceWith(nodeKey.pubkey)
    }
    node.stop()
    dialer.stop()
  }
}, 30_000)

test('two windows of the app on one device are both connected; one that dials again, or a node, replaces its last connection', async () => {
  const [nodeKey, deviceKey] = [generateKeypair(), generateKeypair()]
  const node = peers(nodeKey, () => true)
  /** What each window says, as the node hears it */
  const heard: string[] = []
  node.onpeer = (peer) => (peer.onchannel = (channel) => (channel.onmessage = (data) => void heard.push(String(data))))
  node.start()
  const open = async (instance?: string) => {
    const window = peers(deviceKey, () => false, instance)
    window.start()
    await sleep(100)
    const peer = await window.connect(nodeKey.pubkey)
    let closed = false
    void peer.closed.then(() => (closed = true))
    const channel = await peer.open('control')
    return { window, say: (text: string) => channel.send(text), closed: () => closed }
  }
  const one = await open('one')
  const two = await open('two')
  await one.say('from one')
  await two.say('from two')
  await vi.waitFor(() => expect(heard.toSorted()).toEqual(['from one', 'from two']))

  // The first window, its connection lost without the node knowing
  const again = await open('one')
  await vi.waitFor(() => expect(one.closed()).toBe(true), { timeout: 10_000 })
  expect(two.closed()).toBe(false)
  // The latest goes: the node still has the device
  again.window.stop()
  await vi.waitFor(() => expect(node.get(deviceKey.pubkey)?.instance).toBe('two'), { timeout: 10_000 })

  // Removed from the mesh: every window is
  const three = await open('three')
  // Up at the window's end, which can be a moment before the node's
  await vi.waitFor(() => expect(node.get(deviceKey.pubkey)?.instance).toBe('three'), { timeout: 10_000 })
  node.prune(() => false)
  await vi.waitFor(() => expect([two.closed(), three.closed()]).toEqual([true, true]), { timeout: 10_000 })
  await vi.waitFor(() => expect(node.connected()).toEqual([]))

  // Neither says it's a window: the same peer, started again
  const before = await open()
  const after = await open()
  await vi.waitFor(() => expect(before.closed()).toBe(true), { timeout: 10_000 })
  expect(after.closed()).toBe(false)
  for (const { window } of [one, two, three, before, after]) window.stop()
  node.stop()
}, 30_000)

test('connecting to a peer whose offer is being answered comes to that one connection, rather than a second that replaces it in use', async () => {
  // Which key is lower decides whose offer wins when both dial at once
  await Promise.all([true, false].map(async (dialerLower) => {
    const [low, high] = [generateKeypair(), generateKeypair()].sort((a, b) => (a.pubkey < b.pubkey ? -1 : 1)) as [Keypair, Keypair]
    const [dialerKey, nodeKey] = dialerLower ? [low, high] : [high, low]
    // An offer of the node's own would get there only once the dialer is connected
    const relays = new RelayPool([`ws://localhost:${relay.port}`])
    const publish = relays.publish.bind(relays)
    relays.publish = async (event) => {
      if ((unseal(event, dialerKey)?.message as { type?: string }).type === 'offer') await sleep(1_500)
      return publish(event)
    }
    let back: ReturnType<Peers['connect']> | undefined
    const node = peers(nodeKey, () => {
      // As its answer is on the way
      queueMicrotask(() => (back ??= node.connect(dialerKey.pubkey)))
      return true
    }, undefined, relays)
    const dialer = peers(dialerKey, () => true)
    node.start()
    dialer.start()
    await vi.waitFor(() => {
      expect(relay.subscribed(KIND.sealed, nodeKey.pubkey)).toBe(true)
      expect(relay.subscribed(KIND.sealed, dialerKey.pubkey)).toBe(true)
    })

    const connected = await dialer.connect(nodeKey.pubkey)
    let closed = false
    void connected.closed.then(() => (closed = true))
    expect(await back).toBe(node.get(dialerKey.pubkey))
    await sleep(2_500)
    expect(closed).toBe(false)
    expect(dialer.get(nodeKey.pubkey)).toBe(connected)
    node.stop()
    dialer.stop()
  }))
}, 45_000)

test('a peer removed from the mesh while it was connecting is turned away once it has', async () => {
  const [nodeKey, deviceKey] = [generateKeypair(), generateKeypair()]
  let member = true
  const node = peers(nodeKey, () => {
    // Removed right after its offer was taken, when there's no connection to close yet
    queueMicrotask(() => {
      member = false
      node.prune(() => false)
    })
    return member
  })
  const device = peers(deviceKey, () => false)
  node.start()
  device.start()
  await vi.waitFor(() => expect(relay.subscribed(KIND.sealed, nodeKey.pubkey)).toBe(true))
  await device.connect(nodeKey.pubkey).then((peer) => peer.closed, () => {})
  expect(node.connected()).toEqual([])
  node.stop()
  device.stop()
}, 15_000)

test('a connection given up on fails at once, and the next try starts over rather than joining it', async () => {
  const [nodeKey, dialerKey] = [generateKeypair(), generateKeypair()]
  const dialer = peers(dialerKey, () => false)
  dialer.start()
  await vi.waitFor(() => expect(relay.subscribed(KIND.sealed, dialerKey.pubkey)).toBe(true))
  // Nobody's there to answer
  const first = dialer.connect(nodeKey.pubkey)
  first.catch(() => {})
  await sleep(500)
  dialer.abandon(nodeKey.pubkey)
  await expect(first).rejects.toThrow('Gave up connecting')

  const node = peers(nodeKey, () => true)
  node.start()
  await vi.waitFor(() => expect(relay.subscribed(KIND.sealed, nodeKey.pubkey)).toBe(true))
  const started = Date.now()
  expect((await dialer.connect(nodeKey.pubkey)).pubkey).toBe(nodeKey.pubkey)
  // Sooner than the first one's offer would have gone again
  expect(Date.now() - started).toBeLessThan(3_000)
  // Nothing of the first is left to get in the way of the second
  dialer.abandon(nodeKey.pubkey)
  expect(dialer.get(nodeKey.pubkey)).toBeDefined()
  node.stop()
  dialer.stop()
}, 10_000)

/** Network links to the relay that can go quiet: open connections stay open, and carry nothing */
async function network() {
  const sockets: Socket[] = []
  const proxy = createServer((client) => {
    const upstream = connect(relay.port, 'localhost')
    client.pipe(upstream)
    upstream.pipe(client)
    for (const socket of [client, upstream]) sockets.push(socket.on('error', () => {}))
  })
  await new Promise<void>((resolve) => proxy.listen(0, resolve))
  return {
    url: `ws://localhost:${(proxy.address() as { port: number }).port}`,
    quiet: () => sockets.splice(0).forEach((socket) => {
      socket.unpipe()
      socket.on('data', () => {})
    }),
    close: () => {
      sockets.forEach((socket) => socket.destroy())
      proxy.close()
    },
  }
}

test('a node whose connection to the relay died without a word finds out, says it’s back, and can be reached', async () => {
  const [nodeKey, deviceKey] = [generateKeypair(), generateKeypair()]
  const home = await network()
  const pool = new RelayPool([home.url])
  const node = peers(nodeKey, () => true, undefined, pool)
  const device = peers(deviceKey, () => false)
  const [back, up] = [vi.fn(() => void node.announce([deviceKey.pubkey])), vi.fn()]
  device.onup = up
  device.start()
  node.start()
  const stop = pool.keepAlive({ onback: back, everyMs: 400, answerMs: 300 })
  await sleep(1_500)
  // As long as the relay answers, nothing is made of it
  expect(back).not.toHaveBeenCalled()

  home.quiet()
  await vi.waitFor(() => expect(up).toHaveBeenCalledWith(nodeKey.pubkey), { timeout: 5_000 })
  expect(back).toHaveBeenCalledOnce()
  expect((await device.connect(nodeKey.pubkey)).pubkey).toBe(nodeKey.pubkey)

  stop()
  node.stop()
  device.stop()
  pool.close()
  home.close()
}, 20_000)

test('an answer that got lost goes again when the offer does', async () => {
  const [nodeKey, deviceKey] = [generateKeypair(), generateKeypair()]
  const url = `ws://localhost:${relay.port}`
  const [pool, sent] = [new RelayPool([url]), vi.fn()]
  const node = peers(nodeKey, () => true, undefined, {
    subscribe: (...args) => pool.subscribe(...args),
    query: (filter) => pool.query(filter),
    // The first never arrives
    publish: async (event) => {
      sent()
      if (sent.mock.calls.length > 1) await pool.publish(event)
    },
  })
  const device = peers(deviceKey, () => false)
  node.start()
  device.start()
  await vi.waitFor(() => expect([nodeKey, deviceKey].every(({ pubkey }) => relay.subscribed(KIND.sealed, pubkey))).toBe(true))
  const started = Date.now()
  expect((await device.connect(nodeKey.pubkey)).pubkey).toBe(nodeKey.pubkey)
  expect(sent).toHaveBeenCalledTimes(2)
  // Not after giving up on it, which takes half a minute
  expect(Date.now() - started).toBeLessThan(8_000)
  node.stop()
  device.stop()
}, 20_000)

test('a connection that was closed is never given out again, not even at once', async () => {
  const [nodeKey, deviceKey] = [generateKeypair(), generateKeypair()]
  const [node, device] = [peers(nodeKey, () => true), peers(deviceKey, () => false)]
  node.start()
  device.start()
  await vi.waitFor(() => expect([nodeKey, deviceKey].every(({ pubkey }) => relay.subscribed(KIND.sealed, pubkey))).toBe(true))
  const first = await device.connect(nodeKey.pubkey)
  first.close()
  expect(device.get(nodeKey.pubkey)).toBeUndefined()
  expect(device.connected()).toEqual([])
  const second = await device.connect(nodeKey.pubkey)
  expect(second).not.toBe(first)
  expect((await second.open('control')).label).toBe('control')
  node.stop()
  device.stop()
}, 20_000)
