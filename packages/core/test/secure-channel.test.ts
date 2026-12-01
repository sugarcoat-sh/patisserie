import { describe, expect, test } from 'vitest'

import { generateKeypair, secureInitiator, secureResponder, type Channel, type ChannelData, type Keypair } from '../src'

/** Two ends of an in-memory channel, with a hook on everything that passes (the relay's view) */
function pair(onTransit: (data: ChannelData, toB: boolean) => ChannelData | null = (data) => data): [Channel, Channel] {
  let markClosed!: () => void
  const closed = new Promise<void>((resolve) => (markClosed = resolve))
  const make = (label: string, deliverToOther: (data: ChannelData) => void) => {
    const held: ChannelData[] = []
    let listener: ((data: ChannelData) => void) | null = null
    const channel: Channel & { deliver: (data: ChannelData) => void } = {
      label,
      closed,
      get onmessage() {
        return listener
      },
      set onmessage(next) {
        listener = next
        if (next) held.splice(0).forEach(next)
      },
      send: async (data) => deliverToOther(data),
      close: () => markClosed(),
      deliver: (data) => (listener ? listener(data) : held.push(data)),
    }
    return channel
  }
  const a = make('a', (data) => {
    const passed = onTransit(data, true)
    if (passed !== null) queueMicrotask(() => b.deliver(passed))
  })
  const b = make('b', (data) => {
    const passed = onTransit(data, false)
    if (passed !== null) queueMicrotask(() => a.deliver(passed))
  })
  return [a, b]
}

const next = (channel: Channel) => new Promise<ChannelData>((resolve) => (channel.onmessage = resolve))

const origin = generateKeypair()
const target = generateKeypair()
const impostor = generateKeypair()

const handshake = (a: Channel, b: Channel, { initiator = origin, claimed = origin, initiatorLabel = 'control', responderLabel = 'control' }: { initiator?: Keypair; claimed?: Keypair; initiatorLabel?: string; responderLabel?: string } = {}) =>
  Promise.allSettled([
    secureInitiator(a, { me: initiator, peer: target.pubkey, label: initiatorLabel }),
    secureResponder(b, { me: target, peer: claimed.pubkey, label: responderLabel }),
  ])

describe('secure channels', () => {
  test('carry text and bytes both ways, and the relay sees neither', async () => {
    const seen: string[] = []
    const [a, b] = pair((data) => {
      seen.push(typeof data === 'string' ? data : new TextDecoder().decode(data))
      return data
    })
    const [initiated, responded] = await handshake(a, b)
    if (initiated.status !== 'fulfilled' || responded.status !== 'fulfilled') throw new Error('handshake failed')
    const [sa, sb] = [initiated.value, responded.value]
    expect(sb.label).toBe('control')

    const atB = next(sb)
    await sa.send('{"secret":"plans"}')
    expect(await atB).toBe('{"secret":"plans"}')
    const atA = next(sa)
    await sb.send(Uint8Array.of(1, 2, 3))
    expect(await atA).toEqual(Uint8Array.of(1, 2, 3))
    expect(seen.some((text) => text.includes('plans'))).toBe(false)
  })

  test('messages sent before the other end listens are kept for it', async () => {
    const [a, b] = pair()
    const [initiated, responded] = await handshake(a, b)
    if (initiated.status !== 'fulfilled' || responded.status !== 'fulfilled') throw new Error('handshake failed')
    await initiated.value.send('one')
    await initiated.value.send('two')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const got: ChannelData[] = []
    responded.value.onmessage = (data) => got.push(data)
    expect(got).toEqual(['one', 'two'])
  })

  test('an impostor can’t pass as the origin a relay claims', async () => {
    const [a, b] = pair()
    const [initiated, responded] = await handshake(a, b, { initiator: impostor, claimed: origin })
    expect(initiated.status).toBe('rejected')
    expect(responded.status).toBe('rejected')
  })

  test('both ends must agree on the label', async () => {
    const [a, b] = pair()
    const [initiated, responded] = await handshake(a, b, { initiatorLabel: 'control', responderLabel: 'ssh:1' })
    expect(initiated.status).toBe('rejected')
    expect(responded.status).toBe('rejected')
  })

  test('a message the relay tampers with closes the channel', async () => {
    let tamper = false
    const [a, b] = pair((data, toB) => {
      if (!tamper || !toB || typeof data === 'string') return data
      const changed = Uint8Array.from(data)
      changed[changed.length - 1]! ^= 1
      return changed
    })
    const [initiated, responded] = await handshake(a, b)
    if (initiated.status !== 'fulfilled' || responded.status !== 'fulfilled') throw new Error('handshake failed')
    const got: ChannelData[] = []
    responded.value.onmessage = (data) => got.push(data)
    tamper = true
    await initiated.value.send('altered')
    await responded.value.closed
    expect(got).toEqual([])
  })

  test('a message the relay replays closes the channel', async () => {
    let last: ChannelData | null = null
    let replay = false
    const [a, b] = pair((data, toB) => {
      if (toB && replay && last) return last
      if (toB) last = data
      return data
    })
    const [initiated, responded] = await handshake(a, b)
    if (initiated.status !== 'fulfilled' || responded.status !== 'fulfilled') throw new Error('handshake failed')
    const got: ChannelData[] = []
    responded.value.onmessage = (data) => got.push(data)
    await initiated.value.send('once')
    await new Promise((resolve) => setTimeout(resolve, 10))
    replay = true
    await initiated.value.send('twice?')
    await responded.value.closed
    expect(got).toEqual(['once'])
  })
})
