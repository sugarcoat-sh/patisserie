import { createServer, type Socket } from 'node:net'
import { afterAll, describe, expect, test, vi } from 'vitest'

import { generateKeypair, MeshSync, randomKey, RelayPool, sealRecord, type NodeRecord } from '../src'
import { startRelay } from '../tools/dev-relay'

/*
 * One relay going away mustn't take the mesh with it. Two real relays, and a third that takes the
 * connection and never answers, as a relay that's down often looks from here.
 */

const [first, second] = [await startRelay(0), await startRelay(0)]
afterAll(() => Promise.all([first.stop(), second.stop()]))
const url = (relay: { port: number }) => `ws://localhost:${relay.port}`
const hung: Socket[] = []
const silent = createServer((socket) => void hung.push(socket))
await new Promise<void>((resolve) => silent.listen(0, resolve))
afterAll(() => (hung.forEach((socket) => socket.destroy()), silent.close()))
const DOWN = `ws://localhost:${(silent.address() as { port: number }).port}`

const [account, admin, node] = [generateKeypair(), generateKeypair(), generateKeypair()]
const record: NodeRecord = { type: 'node', subject: node.pubkey, name: 'n', capabilities: [], tags: [] }
const filter = { kinds: [30078], '#p': [account.pubkey] }

test('a relay that’s down doesn’t hide what the others hold', async () => {
  const meshKey = randomKey()
  const writer = new MeshSync({ relays: new RelayPool([url(first)]), me: admin, account: account.pubkey, meshKeys: [meshKey] })
  await writer.publish(record)

  const reader = new RelayPool([DOWN, url(first)])
  expect(await reader.query(filter)).toHaveLength(1)
  reader.close()
}, 20_000)

test('a record only one relay took reaches the others when a member fills them in', async () => {
  const meshKey = randomKey()
  const writer = new MeshSync({ relays: new RelayPool([url(first)]), me: admin, account: account.pubkey, meshKeys: [meshKey] })
  await writer.publish({ ...record, name: 'only on the first' })
  const onSecond = new RelayPool([url(second)])
  expect(await onSecond.query(filter)).toHaveLength(0)

  // A member reading both relays passes it on to the one that lacks it
  const member = new MeshSync({ relays: new RelayPool([url(first), url(second)]), me: node, account: account.pubkey, meshKeys: [meshKey] })
  await member.refresh()
  await member.fillRelays()
  expect(await onSecond.query(filter)).toHaveLength(1)
  onSecond.close()
}, 20_000)

test('publishing an event again while it’s still on its way out settles both', async () => {
  const pool = new RelayPool([url(first)])
  const event = sealRecord(record, admin, account.pubkey, [randomKey()])
  await expect(Promise.all([pool.publish(event), pool.publish(event)])).resolves.toBeDefined()
  pool.close()
}, 20_000)

test('filling in sends a relay only what it lacks', async () => {
  const meshKey = randomKey()
  const [held, missing] = [sealRecord({ ...record, name: 'held' }, admin, account.pubkey, [meshKey]), sealRecord({ ...record, subject: admin.pubkey }, admin, account.pubkey, [meshKey])]
  const pool = new RelayPool([url(second)])
  await pool.publish(held)
  const sent: string[] = []
  const publish = pool['pool'].publish.bind(pool['pool'])
  pool['pool'].publish = (urls, event) => (sent.push(event.id), publish(urls, event))
  await pool.fill(filter, [held, missing])
  expect(sent).toEqual([missing.id])
  pool.close()
}, 20_000)

test('a relay that refuses us shows as blocking, in its words; one that takes it, as ok', async () => {
  const { WebSocketServer } = await import('ws')
  const refusing = new WebSocketServer({ port: 0 })
  refusing.on('connection', (socket) => socket.on('message', (raw) => {
    const [type, event] = JSON.parse(String(raw))
    if (type === 'EVENT') socket.send(JSON.stringify(['OK', event.id, false, 'banned: too many rate-limit violations']))
  }))
  await new Promise((resolve) => refusing.once('listening', resolve))
  const refusingUrl = `ws://localhost:${(refusing.address() as { port: number }).port}`

  const pool = new RelayPool([refusingUrl, url(first)])
  await pool.publish(sealRecord(record, admin, account.pubkey, [randomKey()]))
  await expect.poll(() => pool.status().map(({ state, reason }) => ({ state, reason }))).toEqual([
    { state: 'blocking', reason: 'banned: too many rate-limit violations' },
    { state: 'ok', reason: undefined },
  ])
  expect(pool.watch.log.filter((entry) => entry.direction === 'sent').map(({ outcome, what }) => ({ outcome, what }))).toEqual(expect.arrayContaining([
    { outcome: 'blocked', what: `node:${node.pubkey}` },
    { outcome: 'ok', what: `node:${node.pubkey}` },
  ]))
  pool.close()
  refusing.close()
}, 20_000)

test('a relay that can’t be reached shows as unreachable', async () => {
  const pool = new RelayPool(['ws://localhost:1'])
  await pool.publish(sealRecord(record, admin, account.pubkey, [randomKey()])).catch(() => {})
  expect(pool.status()[0]!.state).toBe('unreachable')
  pool.close()
}, 20_000)

test('a record that lapses tells relays when they may delete it; one already lapsed doesn’t', () => {
  const expiration = (expires: number) => sealRecord({ ...record, expires }, admin, account.pubkey, [randomKey()], 1_000).tags.find(([name]) => name === 'expiration')
  expect(expiration(2_000)).toEqual(['expiration', '2000'])
  expect(expiration(500)).toBeUndefined()
})

test('a refusal in a relay’s own words, with no prefix, still counts as refusing', () => {
  const pool = new RelayPool([])
  pool.watch.failed('wss://a.example', 'Policy violated and pubkey is not in our web of trust.')
  pool.watch.failed('wss://b.example', 'couldn’t connect')
  expect(pool.watch.status(['wss://a.example', 'wss://b.example']).map(({ state }) => state)).toEqual(['blocking', 'unreachable'])
})

test.each(['capped', 'refused', 'check refused', 'write refused'] as const)('repair stops on a %s relay', async (mode) => {
  const { WebSocketServer } = await import('ws')
  const server = new WebSocketServer({ port: 0 })
  await new Promise((resolve) => server.once('listening', resolve))
  const pool = new RelayPool([url(server.address() as { port: number })])
  // Made at the same second: repair goes newest first, so a clock ticking over between them would swap them
  const createdAt = Math.floor(Date.now() / 1000)
  const events = [record, { ...record, subject: admin.pubkey }].map((entry) => sealRecord(entry, admin, account.pubkey, [randomKey()], createdAt))
  let writes = 0
  const checks: string[][] = []
  server.on('connection', (socket) => socket.on('message', (raw) => {
    const [type, id, query] = JSON.parse(String(raw))
    if (type === 'EVENT') {
      writes++
      socket.send(JSON.stringify(['OK', id.id, false, 'rate-limited: slow down']))
    }
    if (type !== 'REQ') return
    if (query.ids) checks.push(query.ids)
    if (mode === 'refused' || (query.ids && mode === 'check refused')) {
      socket.send(JSON.stringify(['CLOSED', id, 'rate-limited: slow down']))
      return
    }
    if (mode === 'capped' && query.ids) socket.send(JSON.stringify(['EVENT', id, events[0]]))
    socket.send(JSON.stringify(['EOSE', id]))
  }))
  try {
    await pool.fill(filter, events)
    expect(checks).toEqual(mode === 'refused' ? [] : [events.map((event) => event.id)])
    if (mode === 'write refused') await expect(pool.publish(events[1]!)).rejects.toThrow(/refusing/)
    expect(writes).toBe(mode === 'write refused' ? 1 : 0)
    expect(pool.watch.traffic.sent.events).toBe(writes)
    if (mode === 'capped') expect(pool.watch.traffic.received.events).toBe(1)
    else expect(pool.status()[0]?.state).toBe('blocking')
  } finally {
    pool.close()
    server.close()
  }
})

test('synthetic EOSE before CLOSED does not reset subscription backoff', () => {
  vi.useFakeTimers()
  const pool = new RelayPool([url(first)])
  const subscribe = vi.spyOn(pool['pool'], 'subscribeMany').mockImplementation(([url], _, params) => {
    params.oneose?.()
    params.onclose?.([{ url: url!, reason: 'rate-limited: slow down' }])
    return { close: async () => {} }
  })
  try {
    const stop = pool.subscribe(filter, () => {})
    vi.advanceTimersByTime(29_999)
    expect(subscribe).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1)
    expect(pool.watch.retries).toBe(2)
    stop()
    vi.advanceTimersByTime(300_000)
    expect(subscribe).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
    pool.close()
  }
})

describe('when the device wakes up', () => {
  /** A relay that notes what it's asked for, and can stop answering on the connections it has */
  async function relay() {
    const { WebSocketServer } = await import('ws')
    const server = new WebSocketServer({ port: 0 })
    await new Promise((resolve) => server.once('listening', resolve))
    const asked: { connection: number; since?: number }[] = []
    let [connections, deaf] = [0, 0]
    const stored: unknown[] = []
    server.on('connection', (socket) => {
      const connection = ++connections
      socket.on('message', (raw) => {
        if (connection <= deaf) return
        const [type, id, ask] = JSON.parse(String(raw))
        if (type !== 'REQ') return
        if (ask.kinds) {
          asked.push({ connection, since: ask.since })
          for (const event of stored) socket.send(JSON.stringify(['EVENT', id, event]))
        }
        socket.send(JSON.stringify(['EOSE', id]))
      })
    })
    return { url: url(server.address() as { port: number }), asked, stored, silence: () => (deaf = connections), stop: () => server.close() }
  }

  test('a connection that still works stays; one that says nothing is made again', async () => {
    const { url, asked, silence, stop } = await relay()
    const pool = new RelayPool([url])
    pool.subscribe(filter, () => {})
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await pool.wake(false)
    expect(asked).toHaveLength(1)

    silence()
    await pool.wake(false)
    await vi.waitFor(() => expect(asked.map(({ connection }) => connection)).toEqual([1, 2]))
    expect(pool.status()[0]!.state).not.toBe('unreachable')
    pool.close()
    stop()
  }, 20_000)

  test('after a long sleep it’s made again at once, and asked only for what may be new', async () => {
    const { url, asked, stored, stop } = await relay()
    const event = sealRecord(record, admin, account.pubkey, [randomKey()])
    stored.push(event)
    const pool = new RelayPool([url])
    const heard = vi.fn()
    pool.subscribe(filter, heard)
    await vi.waitFor(() => expect(heard).toHaveBeenCalledOnce())
    // Not yet sure it had sent all it holds: asked for everything
    await pool.wake(true)
    await vi.waitFor(() => expect(asked).toEqual([{ connection: 1, since: undefined }, { connection: 2, since: undefined }]))
    await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(2))

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10 * 60_000)
    await pool.wake(true)
    vi.restoreAllMocks()
    await vi.waitFor(() => expect(asked).toHaveLength(3))
    expect(asked[2]!.since).toBe(event.created_at - 60 * 60)
    pool.close()
    stop()
  }, 20_000)

  test('told so twice at once, by the app and by a beat that came late, what’s being connected isn’t cut short', async () => {
    const { url, asked, stop } = await relay()
    const pool = new RelayPool([url])
    pool.subscribe(filter, () => {})
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await Promise.all([pool.wake(true), pool.wake(true)])
    await vi.waitFor(() => expect(asked).toHaveLength(2))
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(asked.map(({ connection }) => connection)).toEqual([1, 2])
    pool.close()
    stop()
  }, 20_000)

  test('one relay that works is enough to go on with; one that can’t be reached doesn’t count, nor hold it up', async () => {
    const [works, gone] = [await relay(), await relay()]
    const pool = new RelayPool([DOWN, works.url, gone.url])
    pool.subscribe(filter, () => {})
    await vi.waitFor(() => expect([works, gone].map(({ asked }) => asked.length)).toEqual([1, 1]))
    gone.silence()
    const started = Date.now()
    await pool.wake(false)
    expect(Date.now() - started).toBeLessThan(500)
    // With none that works, what’s sent has to wait until they've all been made anew
    works.silence()
    gone.silence()
    await vi.waitFor(() => expect(gone.asked).toHaveLength(2))
    gone.silence()
    await pool.wake(false)
    await vi.waitFor(() => expect(works.asked.map(({ connection }) => connection)).toEqual([1, 2]))
    pool.close()
    works.stop()
    gone.stop()
  }, 20_000)

  test('a relay that never answers isn’t connected to over and over while another works', async () => {
    const [works, mute] = [await relay(), await relay()]
    const pool = new RelayPool([works.url, mute.url])
    pool.subscribe(filter, () => {})
    await vi.waitFor(() => expect(mute.asked).toHaveLength(1))
    const [back, renewed] = [vi.fn(), vi.spyOn(pool as unknown as { renew: (url: string) => void }, 'renew')]
    // Whatever connection it's on
    const silencing = setInterval(mute.silence, 5)
    const stop = pool.keepAlive({ onback: back, everyMs: 100, answerMs: 50 })
    await new Promise((resolve) => setTimeout(resolve, 2_000))
    // About ten checks: after 100 ms, 200, 400, 800…
    expect(renewed.mock.calls.length).toBeGreaterThan(1)
    expect(renewed.mock.calls.length).toBeLessThan(7)
    expect(renewed.mock.calls.every(([url]) => url === mute.url)).toBe(true)
    // It was never out of reach of them all
    expect(back).not.toHaveBeenCalled()
    clearInterval(silencing)
    stop()
    pool.close()
    works.stop()
    mute.stop()
  }, 20_000)

  test('events held already aren’t passed on again', async () => {
    const { url, stored, asked, stop } = await relay()
    const [held, fresh] = [sealRecord(record, admin, account.pubkey, [randomKey()]), sealRecord({ ...record, name: 'new' }, admin, account.pubkey, [randomKey()])]
    stored.push(held, fresh)
    const pool = new RelayPool([url])
    const heard: string[] = []
    pool.subscribe(filter, (event) => heard.push(event.id), (id) => id === held.id)
    await vi.waitFor(() => expect(asked).toHaveLength(1))
    await vi.waitFor(() => expect(heard).toEqual([fresh.id]))
    pool.close()
    stop()
  }, 20_000)
})
