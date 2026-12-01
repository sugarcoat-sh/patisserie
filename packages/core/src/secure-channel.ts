import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'

import type { Keypair, Pubkey } from './keys'
import { Mailbox, type Channel, type ChannelData } from './transport'

/*
 * A channel secured between its two ends, for when it runs through a relay: the relay passes bytes
 * on, but can't read them, forge them, or drop, replay or reorder them unnoticed.
 *
 * The handshake is Noise's KK pattern: each end knows the other's static key (its mesh identity),
 * and both add a fresh ephemeral one. The keys come from three Diffie-Hellmans:
 *   ee  ephemeral × ephemeral   forward secrecy: a static key leaked later opens nothing recorded
 *   es  initiator's ephemeral × responder's static   only the real responder can derive the keys
 *   se  initiator's static × responder's ephemeral   only the real initiator can
 * mixed with a transcript of who, which ephemerals, and which label, so nothing can be swapped.
 *
 *   initiator → responder   version, ephemeral
 *   responder → initiator   ephemeral, sealed "ready"      (proves the responder)
 *   initiator → responder   sealed "ready"                 (proves the initiator)
 *
 * After that, every message is ChaCha20-Poly1305 under a key per direction, its nonce a counter.
 * The channel underneath is reliable and ordered, so the counter must match exactly; anything that
 * doesn't decrypt closes the channel.
 */

const VERSION = 1
const PROTOCOL = utf8ToBytes('patisserie relay 1')
const READY = utf8ToBytes('ready')
const HANDSHAKE_TIMEOUT_MS = 10_000

/** A message's first byte says what it was, as channels carry both */
const TEXT = 0
const BINARY = 1

export class HandshakeError extends Error {}

/** Mesh keys are x-only; for ECDH either point with that x will do, since only the shared point's x is used */
const point = (pubkey: Pubkey) => hexToBytes(`02${pubkey}`)
const dh = (secret: Uint8Array, publicKey: Uint8Array) => secp256k1.getSharedSecret(secret, publicKey, true).subarray(1)

const nonce = (counter: number) => {
  const bytes = new Uint8Array(12)
  new DataView(bytes.buffer).setBigUint64(4, BigInt(counter))
  return bytes
}

type Keys = { send: Uint8Array; receive: Uint8Array }

/** Both directions' keys, from both ends' view of the same three Diffie-Hellmans */
function deriveKeys(
  role: 'initiator' | 'responder',
  { ee, es, se, initiator, responder, initiatorEphemeral, responderEphemeral, label }:
  { ee: Uint8Array; es: Uint8Array; se: Uint8Array; initiator: Pubkey; responder: Pubkey; initiatorEphemeral: Uint8Array; responderEphemeral: Uint8Array; label: string },
): Keys {
  const transcript = sha256(concatBytes(PROTOCOL, hexToBytes(initiator), hexToBytes(responder), initiatorEphemeral, responderEphemeral, utf8ToBytes(label)))
  const okm = hkdf(sha256, concatBytes(ee, es, se), transcript, PROTOCOL, 64)
  const [toResponder, toInitiator] = [okm.subarray(0, 32), okm.subarray(32)]
  return role === 'initiator' ? { send: toResponder, receive: toInitiator } : { send: toInitiator, receive: toResponder }
}

const seal = (key: Uint8Array, counter: number, data: Uint8Array) => chacha20poly1305(key, nonce(counter)).encrypt(data)
const open = (key: Uint8Array, counter: number, data: Uint8Array) => chacha20poly1305(key, nonce(counter)).decrypt(data)

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((byte, index) => byte === b[index])

/** Reads a channel's messages in order, one at a time, for the handshake; keeps whatever comes after */
class Reader {
  private readonly queue: Uint8Array[] = []
  private waiting: ((message: Uint8Array) => void) | null = null

  public constructor(channel: Channel) {
    channel.onmessage = (data) => {
      const bytes = typeof data === 'string' ? utf8ToBytes(data) : data
      if (this.waiting) this.waiting(bytes)
      else this.queue.push(bytes)
    }
  }

  public next(): Promise<Uint8Array> {
    const queued = this.queue.shift()
    if (queued) return Promise.resolve(queued)
    return new Promise((resolve) => (this.waiting = (message) => {
      this.waiting = null
      resolve(message)
    }))
  }

  /** What arrived after the handshake, before the secure channel took over */
  public rest(): Uint8Array[] {
    return this.queue.splice(0)
  }
}

/** The handshake, bounded: a relay that stalls it, or a channel that closes, fails it */
async function bounded<T>(channel: Channel, handshake: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new HandshakeError('The secure handshake timed out')), HANDSHAKE_TIMEOUT_MS)))
  const closed = channel.closed.then(() => { throw new HandshakeError('The channel closed during the secure handshake') })
  try {
    return await Promise.race([handshake, timeout, closed])
  } catch (error) {
    channel.close()
    throw error instanceof HandshakeError ? error : new HandshakeError(`The secure handshake failed: ${(error as Error).message}`)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Secure a channel we opened to `peer` (through a relay). Resolves once `peer` has proved it holds
 * its key; `label` is the channel's real label, which both ends must agree on
 */
export function secureInitiator(channel: Channel, { me, peer, label }: { me: Keypair; peer: Pubkey; label: string }): Promise<Channel> {
  return bounded(channel, (async () => {
    const reader = new Reader(channel)
    const ephemeral = secp256k1.utils.randomSecretKey()
    const ephemeralPublic = secp256k1.getPublicKey(ephemeral, true)
    await channel.send(concatBytes(Uint8Array.of(VERSION), ephemeralPublic))

    const reply = await reader.next()
    const responderEphemeral = reply.subarray(0, 33)
    const keys = deriveKeys('initiator', {
      ee: dh(ephemeral, responderEphemeral),
      es: dh(ephemeral, point(peer)),
      se: dh(me.secret, responderEphemeral),
      initiator: me.pubkey, responder: peer, initiatorEphemeral: ephemeralPublic, responderEphemeral, label,
    })
    if (!sameBytes(open(keys.receive, 0, reply.subarray(33)), READY)) throw new HandshakeError('The other end didn’t prove who it is')
    await channel.send(seal(keys.send, 0, READY))
    return new SecureChannel(channel, label, keys, reader.rest())
  })())
}

/**
 * Secure a channel opened to us through a relay, by whoever it claims to be from. Resolves once
 * `peer` has proved it holds its key: until then, nothing it sends counts
 */
export function secureResponder(channel: Channel, { me, peer, label }: { me: Keypair; peer: Pubkey; label: string }): Promise<Channel> {
  return bounded(channel, (async () => {
    const reader = new Reader(channel)
    const hello = await reader.next()
    if (hello[0] !== VERSION || hello.length !== 34) throw new HandshakeError('Not a secure handshake this end understands')
    const initiatorEphemeral = hello.subarray(1)

    const ephemeral = secp256k1.utils.randomSecretKey()
    const ephemeralPublic = secp256k1.getPublicKey(ephemeral, true)
    const keys = deriveKeys('responder', {
      ee: dh(ephemeral, initiatorEphemeral),
      es: dh(me.secret, initiatorEphemeral),
      se: dh(ephemeral, point(peer)),
      initiator: peer, responder: me.pubkey, initiatorEphemeral, responderEphemeral: ephemeralPublic, label,
    })
    await channel.send(concatBytes(ephemeralPublic, seal(keys.send, 0, READY)))
    if (!sameBytes(open(keys.receive, 0, await reader.next()), READY)) throw new HandshakeError('The other end didn’t prove who it is')
    return new SecureChannel(channel, label, keys, reader.rest())
  })())
}

/** A channel whose messages are sealed between its two ends */
class SecureChannel implements Channel {
  public readonly label: string
  public readonly closed: Promise<void>

  private readonly inner: Channel
  private readonly keys: Keys
  private readonly inbox = new Mailbox<ChannelData>()
  private sent = 0
  private received = 0

  public constructor(inner: Channel, label: string, keys: Keys, pending: Uint8Array[]) {
    this.inner = inner
    this.label = label
    this.keys = keys
    this.closed = inner.closed
    pending.forEach((message) => this.receive(message))
    inner.onmessage = (data) => this.receive(typeof data === 'string' ? utf8ToBytes(data) : data)
  }

  public get onmessage() {
    return this.inbox.current
  }

  public set onmessage(listener) {
    this.inbox.listen(listener)
  }

  public send(data: ChannelData): Promise<void> {
    const body = typeof data === 'string' ? concatBytes(Uint8Array.of(TEXT), utf8ToBytes(data)) : concatBytes(Uint8Array.of(BINARY), data)
    return this.inner.send(seal(this.keys.send, ++this.sent, body))
  }

  public close(): void {
    this.inner.close()
  }

  private receive(message: Uint8Array): void {
    let body: Uint8Array
    try {
      body = open(this.keys.receive, ++this.received, message)
    } catch {
      // Tampered with, replayed, reordered or dropped: nothing after it can be trusted
      return this.close()
    }
    const payload = body.subarray(1)
    this.inbox.deliver(body[0] === TEXT ? new TextDecoder().decode(payload) : payload)
  }
}
