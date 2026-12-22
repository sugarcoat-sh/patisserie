import { afterAll, afterEach, beforeAll, expect, test, vi } from 'vitest'
import { ref, shallowRef } from 'vue'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { generateKeypair, KIND, MeshView, Peers, RelayPool, serveRpc, type Api, type Handlers, type Keypair, type Pubkey } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { createChannelRouter } from '../../../packages/meshd/src/channels'
import { Connections } from '@/services/connections'
import { Servers } from '@/services/servers'

/*
 * The app's connections, with real WebRTC between it and nodes in this process. Whether a node can be
 * reached directly is whether it answers the app's offers: an unreachable one leaves them unanswered.
 */

const relay = await startRelay(0)
const url = `ws://localhost:${relay.port}`
const [account, device, near, far] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]
const stops: (() => void)[] = []

beforeAll(() => vi.stubGlobal('RTCPeerConnection', RTCPeerConnection))
afterEach(() => stops.splice(0).forEach((stop) => stop()))
afterAll(() => {
  vi.unstubAllGlobals()
  void relay.stop()
})

const view = (nodes: Keypair[]) => {
  const mesh = new MeshView(account.pubkey)
  mesh.admins.set(device.pubkey, { type: 'delegation', subject: device.pubkey, role: 'admin' })
  for (const { pubkey } of nodes) mesh.nodes.set(pubkey, { type: 'node', subject: pubkey, name: 'n', capabilities: ['relay', 'harness:claude'], tags: [] })
  return mesh
}

/** A node that answers calls by its name, and sends what it's asked on a stream. `accepts`: who can reach it directly */
function node(me: Keypair, name: string, mesh: MeshView, accepts: () => Pubkey[], slow = Promise.resolve()) {
  const peers = new Peers({
    me,
    relays: new RelayPool([url]),
    createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
    iceServers: () => [],
    accept: (pubkey) => accepts().includes(pubkey),
  })
  const handlers = { 'peer.info': () => ({ name }), 'thread.list': async () => (await slow, []) } as unknown as Handlers<Api, unknown>
  const route = createChannelRouter({
    me, mesh: { view: mesh } as never, peers,
    serve: {
      control: (channel) => serveRpc(channel, handlers, {}),
      events: (channel) => (channel.onmessage = (data) => void channel.send(data)),
      threads: (channel) => channel.close(),
      childThreads: (channel) => channel.close(),
    },
  })
  peers.onpeer = (peer) => (peer.onchannel = (channel) => route(channel, peer.pubkey))
  peers.start()
  stops.push(() => peers.stop())
  return peers
}

function app(mesh: MeshView) {
  const deps = {
    relays: new RelayPool([url]),
    identity: { keys: shallowRef({ device, account: account.pubkey, meshKeys: [] }) },
    mesh: { view: shallowRef(mesh) },
  }
  stops.push(() => (deps.identity.keys.value = null as never))
  return new Connections(deps as never)
}

const listening = (...keys: Keypair[]) => vi.waitFor(() => expect(keys.every(({ pubkey }) => relay.subscribed(KIND.sealed, pubkey))).toBe(true), { timeout: 5_000 })

test('what’s reached through another server moves to a direct connection once there is one, and calls under way still get their answer', async () => {
  const mesh = view([near, far])
  mesh.neighbors.set(near.pubkey, [far.pubkey])
  let answer = () => {}
  const reachable = new Set([near.pubkey])
  node(near, 'near', mesh, () => [device.pubkey, far.pubkey])
  const farNode = node(far, 'far', mesh, () => [...reachable], new Promise((resolve) => (answer = resolve)))
  const connections = app(mesh)
  await listening(near, far, device)

  const rpc = await connections.rpc(far.pubkey)
  expect(connections.relayedVia.value[far.pubkey]).toEqual([near.pubkey])
  const stream = await connections.channel(far.pubkey, 'events:t')
  const closed = vi.fn()
  void stream.closed.then(closed)
  const underWay = rpc.call('thread.list', {})
  underWay.catch(() => {})
  await rpc.call('peer.info')

  // It can be reached after all: the app has been trying all along
  reachable.add(device.pubkey)
  farNode.reconsider()
  await vi.waitFor(() => expect(connections.relayedVia.value).toEqual({}), { timeout: 10_000 })
  expect(connections.states.value[far.pubkey]).toBe('connected')
  // Streams are for whoever had them to open again; a call isn't
  await vi.waitFor(() => expect(closed).toHaveBeenCalled())
  answer()
  expect(await underWay).toEqual([])

  const direct = await connections.rpc(far.pubkey)
  expect(direct).not.toBe(rpc)
  expect(await direct.call('peer.info')).toEqual({ name: 'far' })
  expect(connections.states.value[far.pubkey]).toBe('connected')
}, 40_000)

test('a server that restarts is reached again as soon as it’s up', async () => {
  const mesh = view([near])
  const connections = app(mesh)
  const servers = new Servers({ mesh: { view: ref(mesh) } as never, connections })
  const running = node(near, 'first', mesh, () => [device.pubkey])
  await listening(near, device)
  await vi.waitFor(() => expect(servers.get(near.pubkey)?.info?.name).toBe('first'), { timeout: 15_000 })

  running.stop()
  await vi.waitFor(() => expect(servers.get(near.pubkey)?.state).not.toBe('connected'), { timeout: 5_000 })
  // It takes a moment to come up, by when the app's offer has come and gone
  await new Promise((resolve) => setTimeout(resolve, 1_000))
  const started = Date.now()
  const again = node(near, 'second', mesh, () => [device.pubkey])
  await vi.waitFor(() => expect(relay.subscribed(KIND.sealed, near.pubkey)).toBe(true))
  await again.announce([device.pubkey])
  await vi.waitFor(() => expect(servers.get(near.pubkey)?.info?.name).toBe('second'), { timeout: 15_000 })
  expect(servers.get(near.pubkey)?.state).toBe('connected')
  expect(Date.now() - started).toBeLessThan(3_000)
}, 40_000)
