import { afterAll, expect, test } from 'vitest'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { generateKeypair, Peers, RelayPool, type Keypair } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { sleep } from '../src/platform'

/*
 * A node that hears an offer before it knows the sender is a member (it has just started, and not
 * read the mesh yet) holds it, and answers once it does: the dialer isn't left waiting for a timeout.
 */

const relay = await startRelay(0)
afterAll(() => relay.stop())

const peers = (me: Keypair, accept: () => boolean) => new Peers({
  me,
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
