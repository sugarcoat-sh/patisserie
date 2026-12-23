import { describe, expect, test, vi } from 'vitest'

import { matchFilter } from 'nostr-tools/filter'

import {
  foldMesh, generateKeypair, MeshSync, meshKeysTag, now, openRecord, randomKey, sealRecord, seal, unseal, unwrapKeys, withinScope, wrapKeys,
  type Event, type Filter, type Keypair, type MeshRecord, type NodeRecord, type Relays, type Signed,
} from '../src'

const account = generateKeypair()
const admin = generateKeypair()
const spawner = generateKeypair()
const child = generateKeypair()
const other = generateKeypair()

const T = 1_000_000
const signed = (signer: Keypair, record: MeshRecord, at = T): Signed => ({ signer: signer.pubkey, at, record })
const node = (subject: Keypair, extra: Partial<NodeRecord> = {}): NodeRecord =>
  ({ type: 'node', subject: subject.pubkey, name: 'n', capabilities: [], tags: [], ...extra })

/** The usual chain: account → admin → spawner (also a node) → child */
const chain = (): Signed[] => [
  signed(account, { type: 'delegation', subject: admin.pubkey, role: 'admin' }),
  signed(admin, { type: 'delegation', subject: spawner.pubkey, role: 'spawner', scope: { tags: ['project:*'] } }),
  signed(admin, node(spawner)),
  signed(spawner, node(child, { parent: spawner.pubkey, tags: ['project:foo'] })),
]

describe('foldMesh', () => {
  test('follows the chain from the account down to a spawned child', () => {
    const view = foldMesh(account.pubkey, chain(), T + 10)
    expect(view.isAdmin(admin.pubkey)).toBe(true)
    expect(view.spawners.has(spawner.pubkey)).toBe(true)
    expect(view.nodes.has(child.pubkey)).toBe(true)
  })

  test('ignores records from keys with no authority', () => {
    const view = foldMesh(account.pubkey, [signed(other, node(child))], T + 10)
    expect(view.nodes.size).toBe(0)
  })

  test('only the account appoints admins', () => {
    const records = [...chain(), signed(admin, { type: 'delegation', subject: other.pubkey, role: 'admin' })]
    expect(foldMesh(account.pubkey, records, T + 10).isAdmin(other.pubkey)).toBe(false)
  })

  test('a spawner cannot register a child outside its scope, or someone else\'s child', () => {
    const records = [
      ...chain(),
      signed(spawner, node(other, { parent: spawner.pubkey, tags: ['infra'] })),
      signed(spawner, node(generateKeypair(), { parent: admin.pubkey })),
    ]
    expect(foldMesh(account.pubkey, records, T + 10).nodes.size).toBe(2)
  })

  test('a revoked admin keeps what it signed before revocation, and nothing after', () => {
    const records = [
      ...chain(),
      signed(account, { type: 'revocation', subject: admin.pubkey, at: T + 5 }),
      signed(admin, node(other), T + 6),
    ]
    const view = foldMesh(account.pubkey, records, T + 10)
    expect(view.isAdmin(admin.pubkey)).toBe(false)
    expect(view.nodes.has(spawner.pubkey)).toBe(true)
    expect(view.nodes.has(other.pubkey)).toBe(false)
  })

  test('a node removed and then adopted again is back, with its grants', () => {
    const removed = signed(admin, { type: 'revocation', subject: spawner.pubkey, at: T + 5 }, T + 5)
    const view = foldMesh(account.pubkey, [...chain(), removed, signed(admin, node(spawner), T + 6)], T + 10)
    expect(view.nodes.has(spawner.pubkey)).toBe(true)
    expect(view.spawners.has(spawner.pubkey)).toBe(true)
    expect(view.revoked.has(spawner.pubkey)).toBe(false)
  })

  test('removing a node after adopting it again removes it, and an adoption from before doesn’t count', () => {
    const remove = (at: number) => signed(admin, { type: 'revocation', subject: spawner.pubkey, at }, at)
    const removedAgain = foldMesh(account.pubkey, [...chain(), remove(T + 5), signed(admin, node(spawner), T + 6), remove(T + 7)], T + 10)
    expect(removedAgain.nodes.has(spawner.pubkey)).toBe(false)
    expect(foldMesh(account.pubkey, [...chain(), remove(T + 5)], T + 10).nodes.has(spawner.pubkey)).toBe(false)
  })

  test('adopting a removed admin device as a node doesn’t bring it back', () => {
    const second = generateKeypair()
    const records = [
      ...chain(),
      signed(account, { type: 'delegation', subject: second.pubkey, role: 'admin' }),
      signed(account, { type: 'revocation', subject: second.pubkey, at: T + 5 }),
      signed(admin, node(second), T + 6),
    ]
    const view = foldMesh(account.pubkey, records, T + 10)
    expect(view.isAdmin(second.pubkey)).toBe(false)
    expect(view.nodes.has(second.pubkey)).toBe(false)
  })

  test('expired children drop out', () => {
    const records = [...chain().slice(0, 3), signed(spawner, node(child, { parent: spawner.pubkey, expires: T + 5 }))]
    expect(foldMesh(account.pubkey, records, T + 10).nodes.has(child.pubkey)).toBe(false)
  })

  test('a spawner revokes its own children', () => {
    const records = [...chain(), signed(spawner, { type: 'revocation', subject: child.pubkey, at: T + 1 }, T + 1)]
    expect(foldMesh(account.pubkey, records, T + 10).nodes.has(child.pubkey)).toBe(false)
  })

  test('the newest link record wins, so an unlink removes a link', () => {
    const link = (type: 'link' | 'unlink', at: number) => signed(admin, { type, from: spawner.pubkey, to: child.pubkey }, at)
    expect(foldMesh(account.pubkey, [...chain(), link('link', T + 1)], T + 10).linked(spawner.pubkey, child.pubkey)).toBe(true)
    expect(foldMesh(account.pubkey, [...chain(), link('link', T + 1), link('unlink', T + 2)], T + 10).linked(spawner.pubkey, child.pubkey)).toBe(false)
  })

  test('a spawner only passes on links it holds', () => {
    const records = [
      ...chain(),
      signed(admin, node(other)),
      signed(spawner, { type: 'link', from: child.pubkey, to: other.pubkey }),
    ]
    expect(foldMesh(account.pubkey, records, T + 10).linked(child.pubkey, other.pubkey)).toBe(false)

    records.push(signed(admin, { type: 'link', from: spawner.pubkey, to: other.pubkey, expires: T + 11 }))
    expect(foldMesh(account.pubkey, records, T + 11).linked(child.pubkey, other.pubkey)).toBe(false)
    expect(foldMesh(account.pubkey, records, T + 10).linked(child.pubkey, other.pubkey)).toBe(true)
  })
})

describe('link requests', () => {
  const request = (from: Keypair, to: Keypair, at = T + 1) =>
    signed(from, { type: 'link-request', from: from.pubkey, to: to.pubkey, reason: 'tests' }, at)

  test('a node asks for itself, and the request stands until answered', () => {
    const records = [...chain(), request(child, spawner)]
    expect(foldMesh(account.pubkey, records, T + 10).linkRequests).toHaveLength(1)

    const answered = [...records, signed(admin, { type: 'unlink', from: child.pubkey, to: spawner.pubkey }, T + 2)]
    expect(foldMesh(account.pubkey, answered, T + 10).linkRequests).toHaveLength(0)
  })

  test('nobody asks on another node\'s behalf', () => {
    const records = [...chain(), signed(spawner, { type: 'link-request', from: child.pubkey, to: spawner.pubkey, reason: '' }, T + 1)]
    expect(foldMesh(account.pubkey, records, T + 10).linkRequests).toHaveLength(0)
  })
})

describe('scopes', () => {
  test('attenuation', () => {
    expect(withinScope({ paths: ['~/code/foo/*'] }, { paths: ['~/code/*'] })).toBe(true)
    expect(withinScope({ paths: ['~/other/*'] }, { paths: ['~/code/*'] })).toBe(false)
    expect(withinScope(undefined, { tags: ['project:*'] })).toBe(false)
    expect(withinScope({ tags: ['x'] }, undefined)).toBe(true)
  })
})

describe('records and keys on the wire', () => {
  test('a record round-trips with the mesh key, and not without it', () => {
    const meshKey = randomKey()
    const event = sealRecord(node(child), admin, account.pubkey, [meshKey])
    expect(openRecord(event, [randomKey(), meshKey])?.signer).toBe(admin.pubkey)
    expect(openRecord(event, [randomKey()])).toBeNull()
  })

  test('a record cannot claim another record\'s slot', () => {
    const meshKey = randomKey()
    const event = sealRecord(node(child), admin, account.pubkey, [meshKey])
    event.tags = event.tags.map(([name, value]) => [name!, name === 'd' ? `node:${other.pubkey}` : value!])
    expect(openRecord(event, [meshKey])).toBeNull()
  })

  test('the mesh key unwraps only for its recipient', () => {
    const meshKey = randomKey()
    const older = randomKey()
    const wrap = wrapKeys('key:x', [meshKey, older], admin, child.pubkey, account.pubkey)
    expect(unwrapKeys(wrap, child)?.keys).toEqual([meshKey, older])
    expect(unwrapKeys(wrap, other)).toBeNull()
  })

  test('sealed messages reveal their sender only to the recipient', () => {
    const event = seal({ hello: 1 }, admin, child.pubkey)
    expect(event.pubkey).not.toBe(admin.pubkey)
    expect(unseal(event, child)).toMatchObject({ from: admin.pubkey, message: { hello: 1 } })
    expect(unseal(event, other)).toBeNull()
  })
})

describe('MeshSync', () => {
  /** Relays in memory: replaceable events by author and d-tag, as a real relay keeps them */
  const memoryRelays = (): Relays => {
    const events: Event[] = []
    const listeners: { filter: Filter; onEvent: (event: Event) => void }[] = []
    return {
      async publish(event) {
        events.push(event)
        listeners.filter(({ filter }) => matchFilter(filter, event)).forEach(({ onEvent }) => onEvent(event))
      },
      subscribe(filter, onEvent) {
        events.filter((event) => matchFilter(filter, event)).forEach(onEvent)
        const listener = { filter, onEvent }
        listeners.push(listener)
        return () => listeners.splice(listeners.indexOf(listener), 1)
      },
      async query(filter) {
        return events.filter((event) => matchFilter(filter, event))
      },
    }
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 120))

  test('a child uses the parent feed, falls back after disconnection, and never repairs', async () => {
    vi.useFakeTimers()
    const relays = { ...memoryRelays(), fill: vi.fn(async () => {}) }
    const subscribe = vi.spyOn(relays, 'subscribe')
    const query = vi.spyOn(relays, 'query')
    const meshKeys = [randomKey()]
    const sync = new MeshSync({ relays, me: child, account: account.pubkey, meshKeys, child: true, parentFeed: true })
    try {
      sync.start()
      const event = sealRecord(node(child), account, account.pubkey, meshKeys)
      const wrongAccount = sealRecord(node(other), account, child.pubkey, meshKeys)
      sync.fromParent([event, wrongAccount, { ...JSON.parse(JSON.stringify(event)), created_at: event.created_at + 1 }])
      vi.advanceTimersByTime(6 * 60 * 60_000)
      expect(sync.view.nodes.has(child.pubkey)).toBe(true)
      expect(sync.view.nodes.has(other.pubkey)).toBe(false)
      expect(subscribe).not.toHaveBeenCalled()
      expect(relays.fill).not.toHaveBeenCalled()
      sync.waitForParent()
      vi.advanceTimersByTime(10_000)
      expect(subscribe).toHaveBeenCalledTimes(1)
      expect(query).not.toHaveBeenCalled()
      sync.fromParent([event])
      await relays.publish(sealRecord(node(other), account, account.pubkey, meshKeys))
      vi.advanceTimersByTime(100)
      expect(sync.view.nodes.has(other.pubkey)).toBe(false)
    } finally {
      sync.stop()
      vi.useRealTimers()
    }
  })

  test('after a rotation, a revoked node reads nothing new and the others carry on', async () => {
    const relays = memoryRelays()
    const meshKey = randomKey()
    const adminSync = new MeshSync({ relays, me: admin, account: account.pubkey, meshKeys: [meshKey] })
    adminSync.start()
    await adminSync.publish({ type: 'delegation', subject: admin.pubkey, role: 'admin' }, account)
    for (const peer of [child, other]) {
      await adminSync.publish(node(peer))
      await adminSync.shareKey(peer.pubkey)
    }
    await settle()

    const childSync = new MeshSync({ relays, me: child, account: account.pubkey })
    const otherSync = new MeshSync({ relays, me: other, account: account.pubkey })
    childSync.start()
    otherSync.start()
    await settle()
    expect(otherSync.view.nodes.has(child.pubkey)).toBe(true)

    await adminSync.publish({ type: 'revocation', subject: other.pubkey, at: now() })
    await settle()
    await adminSync.rotate()
    await adminSync.publish({ type: 'link', from: child.pubkey, to: child.pubkey })
    await settle()

    expect(childSync.meshKeys).toHaveLength(2)
    expect(childSync.view.linked(child.pubkey, child.pubkey)).toBe(true)
    expect(otherSync.meshKeys).toHaveLength(1)
    expect(otherSync.view.linked(child.pubkey, child.pubkey)).toBe(false)
    for (const sync of [adminSync, childSync, otherSync]) sync.stop()
  })

  test('a key wrapped by an admin counts even when the record making them admin arrives later', async () => {
    const meshKey = randomKey()
    // What the relays hold, published by the admin device; delivered below in the awkward order
    const scratch = memoryRelays()
    const adminSync = new MeshSync({ relays: scratch, me: admin, account: account.pubkey, meshKeys: [meshKey] })
    await adminSync.publish({ type: 'delegation', subject: admin.pubkey, role: 'admin' }, account)
    await adminSync.publish(node(child))
    await adminSync.shareKey(child.pubkey)
    const held = await scratch.query({})
    const isWrap = (event: Event) => event.tags.some(([name, value]) => name === 'd' && value === meshKeysTag(child.pubkey))

    const relays = memoryRelays()
    const childSync = new MeshSync({ relays, me: child, account: account.pubkey })
    childSync.start()
    expect(held.filter(isWrap)).toHaveLength(1)
    for (const event of held.filter(isWrap)) await relays.publish(event)
    await settle()
    expect(childSync.meshKeys).toHaveLength(0)

    for (const event of held.filter((event) => !isWrap(event))) await relays.publish(event)
    await settle()
    expect(childSync.meshKeys).toHaveLength(1)
    expect(childSync.view.nodes.has(child.pubkey)).toBe(true)
    childSync.stop()
  })
})

test('bundled links are confined to siblings, and an explicit unlink survives renewal', () => {
  const records = [
    ...chain(),
    signed(admin, node(admin)),
    signed(spawner, node(other, { parent: spawner.pubkey, siblingLinks: [child.pubkey, admin.pubkey] }), T + 5),
  ]
  const view = foldMesh(account.pubkey, records, T + 10)
  expect(view.targetsOf(other.pubkey).map((target) => target.subject)).toEqual([child.pubkey])
  expect(view.linked(child.pubkey, other.pubkey)).toBe(false)
  records.push(signed(admin, { type: 'unlink', from: other.pubkey, to: child.pubkey }, T + 2))
  expect(foldMesh(account.pubkey, records, T + 10).targetsOf(other.pubkey)).toEqual([])
})

test('expired explicit links stop granting access even on a relay that keeps them', () => {
  const link = signed(spawner, { type: 'link', from: spawner.pubkey, to: child.pubkey, expires: T + 10 })
  expect(foldMesh(account.pubkey, [...chain(), link], T + 9).expiringLinks).toEqual([link])
  expect(foldMesh(account.pubkey, [...chain(), link], T + 10).targetsOf(spawner.pubkey)).toEqual([])
})

describe('MeshSync, folding again', () => {
  // Children, as those only fold: other members now and then open what they hold, to pass it on
  const quiet: Relays = { publish: async () => {}, subscribe: () => () => {}, query: async () => [] }
  const holding = (sync: MeshSync, events: Event[]) => sync.fromParent(events)

  test('opens each record once, however often it folds', async () => {
    vi.useFakeTimers()
    try {
      const key = randomKey()
      const events = [
        sealRecord(node(spawner), account, account.pubkey, [key]),
        sealRecord(node(other, { name: 'before' }), account, account.pubkey, [key], T),
      ]
      const decrypted = vi.spyOn(JSON, 'parse')
      const sync = new MeshSync({ relays: quiet, me: admin, account: account.pubkey, meshKeys: [key], child: true, parentFeed: true })
      sync.start()
      holding(sync, events)
      vi.advanceTimersByTime(100)
      expect(sync.view.nodes.size).toBe(2)
      const opened = decrypted.mock.calls.length
      vi.advanceTimersByTime(10 * 60_000)
      expect(decrypted.mock.calls.length).toBe(opened)
      // A newer record in a slot is read, and only that one
      holding(sync, [sealRecord(node(other, { name: 'after' }), account, account.pubkey, [key], T + 1)])
      vi.advanceTimersByTime(100)
      expect(sync.view.nodes.get(other.pubkey)?.name).toBe('after')
      expect(decrypted.mock.calls.length).toBe(opened + 1)
      decrypted.mockRestore()
      sync.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  test('a record opened with a key nobody entitled handed out stays out of the view', async () => {
    vi.useFakeTimers()
    try {
      const [key, forged] = [randomKey(), randomKey()]
      const sync = new MeshSync({ relays: quiet, me: admin, account: account.pubkey, meshKeys: [key], child: true, parentFeed: true })
      sync.start()
      holding(sync, [
        sealRecord(node(spawner), account, account.pubkey, [key]),
        // `other` is no one here: its key is tried, to see who it would make them, and then set aside
        wrapKeys(meshKeysTag(admin.pubkey), [forged], other, admin.pubkey, account.pubkey),
        sealRecord(node(child), account, account.pubkey, [forged]),
      ])
      vi.advanceTimersByTime(5 * 60_000)
      expect([...sync.view.nodes.keys()]).toEqual([spawner.pubkey])
      expect(sync.meshKeys).toEqual([key])
      sync.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('MeshSync, starting from what was held last time', () => {
  /** Relays that say what they're told to, when they're told to */
  function relays() {
    let subscriber: { onEvent: (event: Event) => void; known?: (id: string) => boolean } | undefined
    const filled: Event[] = []
    const asked: Filter[] = []
    const all: Relays = {
      publish: async () => {},
      query: async () => [],
      fill: async (_, events) => void filled.push(...events),
      subscribe: (filter, onEvent, known) => {
        asked.push(filter)
        subscriber = { onEvent, known }
        return () => {}
      },
    }
    // As the pool does: an event known already is neither verified nor passed on
    return { all, filled, asked, send: (...events: Event[]) => events.forEach((event) => subscriber!.known?.(event.id) || subscriber!.onEvent(event)) }
  }
  const key = randomKey()
  const record = (record: MeshRecord, at: number) => sealRecord(record, account, account.pubkey, [key], at)
  const appointed = record({ type: 'delegation', subject: admin.pubkey, role: 'admin' }, T)
  const [first, second] = [record(node(spawner), T), record(node(other), T)]
  const syncOn = (on: Relays) => new MeshSync({ relays: on, me: admin, account: account.pubkey, meshKeys: [key] })

  /** What a device held when it was last used, as it comes back from its storage */
  function held() {
    vi.useFakeTimers()
    const { all, send } = relays()
    const sync = syncOn(all)
    sync.start()
    send(appointed, first, second)
    vi.advanceTimersByTime(100)
    sync.stop()
    return structuredClone(sync.kept())
  }

  test('has the mesh at once, without opening its records again, and what the relays say since replaces it', () => {
    try {
      const kept = held()
      const { all, send } = relays()
      const sync = syncOn(all)
      const seen = vi.fn()
      sync.onchange = seen
      sync.start()
      const parsed = vi.spyOn(JSON, 'parse')
      sync.restore(kept)
      expect([...sync.view.nodes.keys()].sort()).toEqual([spawner.pubkey, other.pubkey].sort())
      expect(seen).toHaveBeenCalledOnce()
      expect(parsed).not.toHaveBeenCalled()
      parsed.mockRestore()

      // Removed on another device meanwhile
      const before = sync.revision
      send(appointed, first)
      expect(sync.revision).toBe(before)
      send(record({ type: 'revocation', subject: other.pubkey, at: now() }, now()))
      vi.advanceTimersByTime(100)
      expect([...sync.view.nodes.keys()]).toEqual([spawner.pubkey])
      expect(sync.revision).toBe(before + 1)
      sync.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  test('a record no relay holds any more goes, and isn’t passed on to them; with no relay in reach, all stay', async () => {
    try {
      const kept = held()
      const { all, filled, send } = relays()
      const sync = syncOn(all)
      sync.start()
      sync.restore(kept)
      vi.advanceTimersByTime(10 * 60_000)
      expect(sync.view.nodes.size).toBe(2)

      send(appointed, first)
      await sync.fillRelays()
      expect(filled.map(({ id }) => id).sort()).toEqual([appointed.id, first.id].sort())
      vi.advanceTimersByTime(2 * 60_000)
      expect([...sync.view.nodes.keys()]).toEqual([spawner.pubkey])
      expect(sync.kept().events.map(({ id }) => id).sort()).toEqual([appointed.id, first.id].sort())
      sync.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  test('for a day after reading the relays in full, asks them only for what’s new, and takes their silence about the rest for nothing', () => {
    vi.useFakeTimers()
    try {
      const reader = relays()
      const full = syncOn(reader.all)
      full.start()
      reader.send(appointed, first, second)
      // Not before they've had time to send everything
      vi.advanceTimersByTime(20_000)
      expect(full.kept().readAt).toBeUndefined()
      const readAt = now() - 20
      vi.advanceTimersByTime(15_000)
      expect(full.kept().readAt).toBe(readAt)
      full.stop()
      const kept = structuredClone(full.kept())
      expect(reader.asked).toEqual([{ kinds: [30078], '#p': [account.pubkey] }])

      vi.advanceTimersByTime(6 * 60 * 60_000)
      const { all, asked, filled, send } = relays()
      const sync = syncOn(all)
      sync.start(kept)
      expect(asked).toEqual([{ kinds: [30078], '#p': [account.pubkey], since: readAt - 60 * 60 }])
      send(record({ type: 'revocation', subject: other.pubkey, at: now() }, now()))
      vi.advanceTimersByTime(20 * 60_000)
      expect([...sync.view.nodes.keys()]).toEqual([spawner.pubkey])
      expect(filled).toEqual([])
      // Still counted from the full read, so they don't add up
      expect(sync.kept().readAt).toBe(readAt)
      sync.stop()

      vi.advanceTimersByTime(24 * 60 * 60_000)
      const later = relays()
      const next = syncOn(later.all)
      next.start(sync.kept())
      expect(later.asked[0]).not.toHaveProperty('since')
      next.stop()
    } finally {
      vi.useRealTimers()
    }
  })
})
