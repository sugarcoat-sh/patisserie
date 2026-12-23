import { connect, createServer, type Socket } from 'node:net'

import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from 'vitest'
import { ref, shallowRef } from 'vue'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import { generateKeypair, KIND, MeshView, Peers, RelayPool, serveRpc, type Api, type Handlers, type Keypair, type Pubkey } from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

import { createChannelRouter } from '../../../packages/meshd/src/channels'
import { Connections } from '@/services/connections'
import { Servers } from '@/services/servers'
import { MemoryStorage } from './memory-storage'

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

/** Connections to nodes made up to `dead` get no more answers, as if the device had been cut off from them */
let [made, dead] = [0, 0]

/** A way to the relay that can go quiet, as it does for a phone that's been asleep: open connections stay open and carry nothing */
async function phoneNetwork() {
  const sockets: Socket[] = []
  let up = true
  const proxy = createServer((client) => {
    if (!up) return void client.destroy()
    const upstream = connect(relay.port, 'localhost')
    client.pipe(upstream)
    upstream.pipe(client)
    for (const socket of [client, upstream]) {
      sockets.push(socket)
      socket.on('error', () => {})
    }
  })
  await new Promise<void>((resolve) => proxy.listen(0, resolve))
  stops.push(() => {
    sockets.forEach((socket) => socket.destroy())
    proxy.close()
  })
  return {
    url: `ws://localhost:${(proxy.address() as { port: number }).port}`,
    quiet: () => sockets.splice(0).forEach((socket) => {
      socket.unpipe()
      socket.on('data', () => {})
    }),
    drop: () => sockets.splice(0).forEach((socket) => socket.destroy()),
    set: (now: boolean) => (up = now),
  }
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
  const handlers = { 'thread.list': async () => (await slow, []) } as unknown as Handlers<Api, unknown>
  const route = createChannelRouter({
    me, mesh: { view: mesh } as never, peers,
    serve: {
      control: (channel) => {
        const mine = ++made
        const unless = (answer: unknown) => () => (mine > dead ? answer : new Promise(() => {}))
        serveRpc(channel, { ...handlers, 'peer.info': unless({ name }), 'peer.ping': unless(null) } as unknown as Handlers<Api, unknown>, {})
      },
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

function app(mesh: MeshView, through = url, storage?: MemoryStorage) {
  const deps = {
    storage,
    relays: new RelayPool([through]),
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

/** The app on a phone, connected to a server through a network of its own */
async function phone() {
  const mesh = view([near])
  const network = await phoneNetwork()
  const connections = app(mesh, network.url)
  const servers = new Servers({ mesh: { view: ref(mesh) } as never, connections })
  node(near, 'near', mesh, () => [device.pubkey])
  await listening(near, device)
  await vi.waitFor(() => expect(servers.get(near.pubkey)?.info?.name).toBe('near'), { timeout: 15_000 })
  /** On a connection made since the last one died */
  const back = (timeout: number) => vi.waitFor(async () => {
    expect(made).toBeGreaterThan(dead)
    expect(servers.get(near.pubkey)?.state).toBe('connected')
  }, { timeout, interval: 20 })
  return { servers, network, back }
}

test('a server that took another to reach is tried that way at once the next time the app starts, and directly again once that works', async () => {
  const mesh = view([near, far])
  mesh.neighbors.set(near.pubkey, [far.pubkey])
  const reachable = new Set<Pubkey>()
  node(near, 'near', mesh, () => [device.pubkey, far.pubkey])
  const farNode = node(far, 'far', mesh, () => [near.pubkey, ...reachable])
  await listening(near, far)
  const storage = new MemoryStorage()
  await app(mesh, url, storage).rpc(far.pubkey)
  expect(await storage.get('detoured')).toEqual([far.pubkey])

  const again = app(mesh, url, storage)
  const started = Date.now()
  await again.rpc(far.pubkey)
  expect(again.relayedVia.value[far.pubkey]).toEqual([near.pubkey])
  // Less than a direct connection alone is given otherwise
  expect(Date.now() - started).toBeLessThan(2_000)

  reachable.add(device.pubkey)
  farNode.reconsider()
  await vi.waitFor(() => expect(again.relayedVia.value).toEqual({}), { timeout: 10_000 })
  expect(await storage.get('detoured')).toEqual([])
}, 40_000)

test('a server busy asking its harnesses about themselves isn’t taken for a dead one', async () => {
  const mesh = view([near])
  const connections = app(mesh)
  const servers = new Servers({ mesh: { view: ref(mesh) } as never, connections })
  let busy = false
  const peers = new Peers({
    me: near, relays: new RelayPool([url]), iceServers: () => [], accept: () => true,
    createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
  })
  // From before pings, too
  const info = vi.fn(() => (busy ? new Promise(() => {}) : { name: 'near' }))
  peers.onpeer = (peer) => (peer.onchannel = (channel) => serveRpc(channel, { 'peer.info': info } as unknown as Handlers<Api, unknown>, {}))
  peers.start()
  stops.push(() => peers.stop())
  await vi.waitFor(() => expect(servers.get(near.pubkey)?.info?.name).toBe('near'), { timeout: 15_000 })
  const before = await connections.rpc(near.pubkey)
  busy = true
  await servers.recheck()
  expect(await connections.rpc(near.pubkey)).toBe(before)
  expect(servers.get(near.pubkey)?.state).toBe('connected')
}, 30_000)

describe('back in the app after a phone was asleep', () => {
  test('connections that died without a word are made again at once', async () => {
    const { servers, network, back } = await phone()
    network.quiet()
    dead = made
    const dial = vi.spyOn(servers.connections, 'rpc')
    void servers.recheck(true)
    await back(3_000)
    // The first try gets there: it used to be given the connection just dropped, and wait before the next
    expect(dial).toHaveBeenCalledOnce()
  }, 30_000)

  test('so are ones that died on the way from one network to another, which has to be found out first', async () => {
    const { servers, network, back } = await phone()
    network.quiet()
    dead = made
    void servers.recheck()
    await back(5_000)
  }, 30_000)

  test('a network that takes a moment to come back is waited for, not given up on', async () => {
    const { servers, network, back } = await phone()
    network.set(false)
    network.drop()
    dead = made
    void servers.recheck(true)
    await new Promise((resolve) => setTimeout(resolve, 3_000))
    network.set(true)
    await back(6_000)
  }, 30_000)

  test('a connection that still works is left alone', async () => {
    const { servers } = await phone()
    const before = made
    await servers.recheck()
    expect(made).toBe(before)
    expect(servers.get(near.pubkey)?.state).toBe('connected')
  }, 30_000)
})
