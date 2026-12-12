import { expect, test, vi } from 'vitest'

import { chunksOf, generateKeypair, Peer } from '../src'

function connection(readyState = 'open') {
  const raw = Object.assign(new EventTarget(), {
    label: 'control', readyState, bufferedAmount: 0,
    send: vi.fn(),
    close: vi.fn(() => { raw.dispatchEvent(new Event('close')) }),
    onmessage: null as null | ((event: { data: Uint8Array }) => void),
  })
  const rtc = { createDataChannel: () => raw, close: vi.fn(), sctp: { maxMessageSize: 16 } }
  const peer = new Peer(generateKeypair().pubkey, rtc as unknown as RTCPeerConnection)
  return { raw, peer }
}

test('a channel closed during negotiation fails immediately', async () => {
  const { raw, peer } = connection('connecting')
  const opening = peer.open('control')
  raw.readyState = 'closed'
  raw.close()
  await expect(opening).rejects.toThrow('closed before opening')
})

test('a native send failure interrupts the message and prevents later sends', async () => {
  const { raw, peer } = connection()
  const channel = await peer.open('control')
  raw.send.mockImplementationOnce(() => {}).mockImplementationOnce(() => { throw new Error('native failure') })
  const message = channel.send('x'.repeat(40))
  const next = channel.send('next')
  await expect(message).rejects.toThrow('native failure')
  await expect(next).rejects.toThrow('closed')
  await channel.closed
  expect(raw.send).toHaveBeenCalledTimes(2)
})

test('an interrupted text message cannot swallow a binary message', async () => {
  const { raw, peer } = connection()
  const channel = await peer.open('control')
  const received = vi.fn()
  channel.onmessage = received
  raw.onmessage!({ data: chunksOf(new Uint8Array(20), true, 16)[0]! })
  raw.onmessage!({ data: chunksOf(new Uint8Array(5), false, 16)[0]! })
  await channel.closed
  expect(received).not.toHaveBeenCalled()
})

test('out-of-order chunks spanning a sequence wrap and a UTF-8 character arrive intact', async () => {
  const { raw, peer } = connection()
  const channel = await peer.open('control')
  const text = 'é'.repeat(230)
  const chunks = chunksOf(new TextEncoder().encode(text), true, 16)
  const received: unknown[] = []
  channel.onmessage = (data) => received.push(data)
  for (const at of [0, 62, chunks.length - 2]) {
    const earlier = chunks[at]!
    chunks[at] = chunks[at + 1]!
    chunks[at + 1] = earlier
  }
  for (const data of chunks) raw.onmessage!({ data })
  expect(received).toEqual([text])
})

test('peers that leave the upper flag bits zero still deliver whole messages', async () => {
  const { raw, peer } = connection()
  const channel = await peer.open('control')
  const received = vi.fn()
  channel.onmessage = received
  const bytes = Uint8Array.from({ length: 30 }, (_, i) => i)
  for (const data of chunksOf(bytes, false, 16)) {
    data[8] = data[8]! & 3
    raw.onmessage!({ data })
  }
  expect(received).toHaveBeenCalledWith(bytes)
})

test('a duplicate chunk closes the channel instead of corrupting the next message', async () => {
  const { raw, peer } = connection()
  const channel = await peer.open('control')
  const first = chunksOf(new Uint8Array(30), false, 16)[0]!
  raw.onmessage!({ data: first })
  raw.onmessage!({ data: first })
  await channel.closed
  expect(raw.close).toHaveBeenCalledOnce()
})

test('the dialing peer waits for its initial stream before reporting readiness', async () => {
  const bootstrap = Object.assign(new EventTarget(), { readyState: 'connecting' })
  const rtc = Object.assign(new EventTarget(), {
    connectionState: 'connected', iceGatheringState: 'complete', localDescription: { sdp: 'offer' },
    createDataChannel: () => bootstrap, createOffer: async () => ({}), setLocalDescription: async () => {},
  })
  const peer = new Peer(generateKeypair().pubkey, rtc as unknown as RTCPeerConnection)
  await peer.createOffer()
  const ready = vi.fn()
  const connected = peer.connected().then(ready)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(ready).not.toHaveBeenCalled()
  bootstrap.readyState = 'open'
  bootstrap.dispatchEvent(new Event('open'))
  await connected
  expect(ready).toHaveBeenCalledOnce()
})
