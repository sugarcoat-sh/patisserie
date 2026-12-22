import { afterAll, expect, test, vi } from 'vitest'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { generateKeypair, KIND, Peers, RelayPool, type Keypair } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { sleep } from '../src/platform'

/*
 * A node that hears an offer before it knows the sender is a member (it has just started, and not
 * read the mesh yet) holds it, and answers once it does: the dialer isn't left waiting for a timeout.
 */

const relay = await startRelay(0)
afterAll(() => relay.stop())

const peers = (me: Keypair, accept: () => boolean, instance?: string) => new Peers({
  me,
  instance,
  relays: new RelayPool([`ws://localhost:${relay.port}`]),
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
  await vi.waitFor(() => expect(one.closed()).toBe(true))
  expect(two.closed()).toBe(false)
  // The latest goes: the node still has the device
  again.window.stop()
  await vi.waitFor(() => expect(node.get(deviceKey.pubkey)?.instance).toBe('two'), { timeout: 10_000 })

  // Removed from the mesh: every window is
  const three = await open('three')
  node.prune(() => false)
  await vi.waitFor(() => expect([two.closed(), three.closed()]).toEqual([true, true]))
  await vi.waitFor(() => expect(node.connected()).toEqual([]))

  // Neither says it's a window: the same peer, started again
  const before = await open()
  const after = await open()
  await vi.waitFor(() => expect(before.closed()).toBe(true))
  expect(after.closed()).toBe(false)
  for (const { window } of [one, two, three, before, after]) window.stop()
  node.stop()
}, 30_000)
