import type { Keypair, Pubkey } from './keys'
import { KIND, now, seal, unseal, type Event, type Relays } from './nostr'

/*
 * Each pair of peers holds one long-lived WebRTC connection, set up through sealed Nostr messages,
 * with many channels on top: `control` for RPC, `events:<threadId>` for a thread's stream, `ssh:<id>` for SSH.
 */

export type ChannelData = string | Uint8Array

/** A reliable, ordered pipe to one peer. Data channels and channels relayed through another peer both look like this */
export interface Channel {
  readonly label: string
  /** Resolves when the channel closes, from either end */
  readonly closed: Promise<void>
  /** Messages that arrive before a listener is set are held for it */
  onmessage: ((data: ChannelData) => void) | null
  /** Waits while the send buffer is full, so a fast sender can't swamp a slow link */
  send(data: ChannelData): Promise<void>
  close(): void
}

/** Holds items that arrive before anyone is listening, and hands them over once someone is */
export class Mailbox<T> {
  private listener: ((item: T) => void) | null = null
  private readonly held: T[] = []

  public get current() {
    return this.listener
  }

  public listen(listener: ((item: T) => void) | null): void {
    this.listener = listener
    if (listener) this.held.splice(0).forEach(listener)
  }

  public deliver(item: T): void {
    if (this.listener) this.listener(item)
    else this.held.push(item)
  }
}

const HIGH_WATER_MARK = 1 << 20

/*
 * Messages bigger than a connection carries whole (WebRTC's limit is 256 KiB in browsers and
 * node-datachannel, and less on some) go as chunks: binary messages that start with CHUNK_MAGIC, then a
 * flags byte (text or bytes; the last chunk or not), then up to CHUNK_SIZE of the message. A channel
 * that gets one collects them until the last, and hands on the whole message. Only messages that
 * couldn't be sent otherwise are chunked, so peers from before chunking see nothing different. A
 * binary message of its own that happened to start with these 8 bytes would be mistaken for a chunk:
 * channels carry ciphertext and JSON, where that is as good as impossible
 */
const CHUNK_MAGIC = Uint8Array.of(0x8e, 0x1f, 0x6d, 0xc3, 0x52, 0xa9, 0x07, 0xbe)
const CHUNK_TEXT = 1
const CHUNK_LAST = 2
// The native binding can dispatch adjacent callbacks out of order. Older receivers ignore
// the high six bits, and older senders leave them zero. Number each message's chunks 1…63
// and wrap, so a receiver can put nearby chunks back in order without changing their size.
const CHUNK_CYCLE = 63
const chunkNumber = (index: number) => index % CHUNK_CYCLE + 1
const CHUNK_HEADER = CHUNK_MAGIC.length + 1
const CHUNK_SIZE = 64 * 1024
/** What a connection that doesn't say is assumed to carry whole */
const DEFAULT_MAX_MESSAGE_SIZE = 64 * 1024
/** What a connection that says it has no limit is taken to carry whole: what browsers and node-datachannel all do */
const UNLIMITED_MESSAGE_SIZE = 256 * 1024
/** A message put together from chunks bigger than this is refused, and its channel closed */
const MAX_ASSEMBLED_SIZE = 64 * 1024 * 1024

/** A message as chunks, each at most `size` with its header */
export function chunksOf(bytes: Uint8Array, text: boolean, size: number): Uint8Array[] {
  const room = size - CHUNK_HEADER
  if (room <= 0) throw new RangeError('Message limit too small for a chunk')
  const chunks: Uint8Array[] = []
  for (let at = 0; at < bytes.length; at += room) {
    const payload = bytes.subarray(at, at + room)
    const chunk = new Uint8Array(CHUNK_HEADER + payload.length)
    chunk.set(CHUNK_MAGIC)
    chunk[CHUNK_MAGIC.length] = (chunkNumber(chunks.length) << 2) | (text ? CHUNK_TEXT : 0) | (at + room >= bytes.length ? CHUNK_LAST : 0)
    chunk.set(payload, CHUNK_HEADER)
    chunks.push(chunk)
  }
  return chunks
}

type Chunk = { payload: Uint8Array; text: boolean; last: boolean; number: number }

type Assembly = {
  text: boolean
  numbered: boolean
  parts: Uint8Array[]
  pending: Map<number, Chunk>
  size: number
}

/** A chunk's part of its message, or null for a message that isn't a chunk */
export function readChunk(data: Uint8Array): Chunk | null {
  if (data.length < CHUNK_HEADER || CHUNK_MAGIC.some((byte, index) => data[index] !== byte)) return null
  const flags = data[CHUNK_MAGIC.length]!
  return { number: flags >> 2, payload: data.subarray(CHUNK_HEADER), text: (flags & CHUNK_TEXT) !== 0, last: (flags & CHUNK_LAST) !== 0 }
}

function concat(parts: Uint8Array[], size: number): Uint8Array {
  const whole = new Uint8Array(size)
  let at = 0
  for (const part of parts) {
    whole.set(part, at)
    at += part.length
  }
  return whole
}
const OPEN_TIMEOUT_MS = 15_000
/** A connection that drops (the network changed, the tab slept) and doesn't recover in this long is closed */
const DISCONNECTED_GRACE_MS = 10_000

const nextEvent = (target: EventTarget, type: string) =>
  new Promise<void>((resolve) => target.addEventListener(type, () => resolve(), { once: true }))

/** A channel may close during negotiation without ever firing open. */
async function waitForOpen(raw: RTCDataChannel, closed: Promise<void>): Promise<void> {
  if (raw.readyState === 'connecting') {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Timed out opening a channel')), OPEN_TIMEOUT_MS)))
    try {
      await Promise.race([nextEvent(raw, 'open'), closed, timeout])
    } finally {
      clearTimeout(timer)
    }
  }
  if (raw.readyState !== 'open') throw new Error(`The channel ${raw.label} closed before opening`)
}

class DataChannel implements Channel {
  public readonly label: string
  public readonly closed: Promise<void>

  private readonly raw: RTCDataChannel
  private readonly inbox = new Mailbox<ChannelData>()

  /** The biggest message the connection carries whole, as the two ends agreed */
  private readonly maxMessageSize: () => number
  /** Sends go one after another, so a message sent in chunks arrives in one piece and in order */
  private sending: Promise<void> = Promise.resolve()
  private ended = false
  /** A message arriving in chunks, so far */
  private assembling: Assembly | null = null

  /**
   * `connectionClosed`: the connection it runs on. Browsers don't fire the channel's own `close` when that goes.
   * `maxMessageSize`: the connection's limit on one message
   */
  public constructor(raw: RTCDataChannel, connectionClosed: Promise<void>, maxMessageSize: () => number = () => DEFAULT_MAX_MESSAGE_SIZE) {
    this.raw = raw
    this.label = raw.label
    this.maxMessageSize = maxMessageSize
    this.closed = Promise.race([nextEvent(raw, 'close'), connectionClosed])
    raw.binaryType = 'arraybuffer'
    raw.bufferedAmountLowThreshold = HIGH_WATER_MARK / 2
    raw.onmessage = ({ data }) => this.receive(typeof data === 'string' ? data : new Uint8Array(data))
  }

  private receive(data: ChannelData): void {
    if (this.ended) return
    const chunk = typeof data === 'string' ? null : readChunk(data)
    // A sender finishes each message before starting the next. Never splice a later message
    // onto an interrupted one, or deliver it ahead of the missing data.
    if (this.assembling && (!chunk || chunk.text !== this.assembling.text)) return this.close()
    if (!chunk) return this.inbox.deliver(data)
    const message: Assembly = this.assembling ??= {
      text: chunk.text, numbered: chunk.number !== 0, parts: [], pending: new Map(), size: 0,
    }
    message.size += chunk.payload.length
    if (!chunk.payload.length || message.size > MAX_ASSEMBLED_SIZE || message.numbered !== (chunk.number !== 0)) return this.close()

    const expected = chunkNumber(message.parts.length)
    if (message.numbered && chunk.number !== expected) {
      // Bound the gap to less than half a cycle so a duplicate can't look like a future chunk.
      const ahead = (chunk.number - expected + CHUNK_CYCLE) % CHUNK_CYCLE
      if (ahead > CHUNK_CYCLE / 2 || message.pending.has(chunk.number)) return this.close()
      message.pending.set(chunk.number, chunk)
      return
    }
    let next: Chunk | undefined = chunk
    while (next) {
      message.parts.push(next.payload)
      if (next.last) {
        if (message.pending.size) return this.close()
        this.assembling = null
        const whole = concat(message.parts, message.size)
        return this.inbox.deliver(message.text ? new TextDecoder().decode(whole) : whole)
      }
      const number = chunkNumber(message.parts.length)
      next = message.pending.get(number)
      message.pending.delete(number)
    }
  }

  public get onmessage() {
    return this.inbox.current
  }

  public set onmessage(listener) {
    this.inbox.listen(listener)
  }

  /**
   * A message bigger than the connection carries whole goes in chunks (see `chunksOf`), which the other
   * end puts back together. Anything smaller goes as it is, as it always has
   */
  public send(data: ChannelData): Promise<void> {
    const sent = this.sending.then(() => this.sendNow(data))
    // A native send can fail even after readyState said open. The other end may already
    // have part of this message, so fail queued sends too and let subscribers reconnect.
    this.sending = sent.catch(() => this.close())
    return sent
  }

  private async sendNow(data: ChannelData): Promise<void> {
    const limit = this.maxMessageSize()
    const bytes = typeof data === 'string' ? (data.length * 3 > limit ? new TextEncoder().encode(data) : null) : data
    if (!bytes || bytes.length <= limit) return this.sendRaw(data)
    for (const chunk of chunksOf(bytes, typeof data === 'string', Math.min(limit, CHUNK_SIZE))) await this.sendRaw(chunk)
  }

  private async sendRaw(data: ChannelData): Promise<void> {
    // Sends queue behind this one: one that waits on a channel that has closed must not wait forever
    if (!this.ended && this.raw.bufferedAmount > HIGH_WATER_MARK) await Promise.race([nextEvent(this.raw, 'bufferedamountlow'), this.closed])
    if (this.ended || this.raw.readyState !== 'open') throw new Error(`The channel ${this.label} is closed`)
    this.raw.send(data as string & Uint8Array<ArrayBuffer>)
  }

  public close(): void {
    if (this.ended) return
    this.ended = true
    this.assembling = null
    this.raw.close()
  }
}

/** An offer needs a data channel to negotiate the transport for all the others. This one carries nothing */
const BOOTSTRAP_CHANNEL = 'bootstrap'
const ICE_GATHER_TIMEOUT_MS = 2_000
/** Once an address the outside can reach is known, how long others have to turn up before the description goes without them */
const ICE_QUIET_MS = 150
const CONNECT_TIMEOUT_MS = 30_000
/** An offer without an answer goes again after these: relays don't keep it for a peer that was starting up as it went */
const REPEAT_OFFER_MS = [2_000, 8_000, 20_000]

/** One WebRTC connection to one peer */
export class Peer {
  public readonly pubkey: Pubkey
  /** Which of the peer's windows dialed, if it said (see PeersDeps' `instance`) */
  public readonly instance?: string
  public readonly closed: Promise<void>

  private readonly rtc: RTCPeerConnection
  private bootstrap?: RTCDataChannel
  private readonly incoming = new Mailbox<Channel>()
  private markClosed!: () => void
  private over = false

  public constructor(pubkey: Pubkey, rtc: RTCPeerConnection, instance?: string) {
    this.pubkey = pubkey
    this.instance = instance
    this.rtc = rtc
    this.closed = new Promise((resolve) => (this.markClosed = resolve))
    rtc.ondatachannel = ({ channel }) => {
      if (channel.label !== BOOTSTRAP_CHANNEL) this.incoming.deliver(new DataChannel(channel, this.closed, this.maxMessageSize))
    }
    let grace: ReturnType<typeof setTimeout> | undefined
    rtc.onconnectionstatechange = () => {
      clearTimeout(grace)
      if (rtc.connectionState === 'failed' || rtc.connectionState === 'closed') this.close()
      // 'disconnected' can recover by itself; if it doesn't, it's as good as failed (browsers can take much longer to say so)
      else if (rtc.connectionState === 'disconnected') grace = setTimeout(() => this.close(), DISCONNECTED_GRACE_MS)
    }
  }

  /** The connection's limit on one message, once it's known */
  private readonly maxMessageSize = () => {
    const size = this.rtc.sctp?.maxMessageSize
    if (!size) return DEFAULT_MAX_MESSAGE_SIZE
    // "No limit" (Firefox can say so): as much as every peer takes
    return Number.isFinite(size) ? size : UNLIMITED_MESSAGE_SIZE
  }

  /** Channels the other side opens. Ones that arrive before a listener is set are held for it */
  public set onchannel(listener: ((channel: Channel) => void) | null) {
    this.incoming.listen(listener)
  }

  /** A channel that won't open means the connection is dead: close it, so the next try dials afresh */
  public async open(label: string): Promise<Channel> {
    try {
      const raw = this.rtc.createDataChannel(label)
      const channel = new DataChannel(raw, this.closed, this.maxMessageSize)
      await waitForOpen(raw, channel.closed)
      return channel
    } catch (error) {
      this.close()
      throw error
    }
  }

  /** Closed, as `closed` only says a moment later */
  public get ended(): boolean {
    return this.over
  }

  public close(): void {
    this.over = true
    this.rtc.close()
    this.markClosed()
  }

  public async createOffer(): Promise<string> {
    this.bootstrap = this.rtc.createDataChannel(BOOTSTRAP_CHANNEL)
    await this.rtc.setLocalDescription(await this.rtc.createOffer())
    return this.gatheredDescription()
  }

  public async answerOffer(offer: string): Promise<string> {
    await this.rtc.setRemoteDescription({ type: 'offer', sdp: offer })
    await this.rtc.setLocalDescription(await this.rtc.createAnswer())
    return this.gatheredDescription()
  }

  public async acceptAnswer(answer: string): Promise<void> {
    await this.rtc.setRemoteDescription({ type: 'answer', sdp: answer })
  }

  public async connected(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out connecting')), CONNECT_TIMEOUT_MS)
      const check = () => {
        if (this.rtc.connectionState === 'connected') resolve()
        else if (this.rtc.connectionState === 'failed' || this.rtc.connectionState === 'closed') reject(new Error('Connection failed'))
        else return
        clearTimeout(timer)
        this.rtc.removeEventListener('connectionstatechange', check)
      }
      this.rtc.addEventListener('connectionstatechange', check)
      check()
    })
    // The native connection can say connected while it is still opening its initial
    // streams. Creating one then can cause two opens on the same stream and a reset.
    if (this.bootstrap) await waitForOpen(this.bootstrap, Promise.race([nextEvent(this.bootstrap, 'close'), this.closed]))
  }

  /**
   * The local description once ICE candidates are in it. Sending one complete description, rather than
   * trickling candidates, keeps signaling to one message each way; with STUN only, gathering is quick.
   * It's as good as complete once STUN has said how the outside sees us: what's left by then is often
   * a network STUN can't be reached from (a VPN's, say), which would take all the time there is
   */
  private async gatheredDescription(): Promise<string> {
    const { rtc } = this
    const reachable = (candidate: string) => candidate.includes(' typ srflx')
    if (rtc.iceGatheringState !== 'complete') {
      await new Promise<void>((resolve) => {
        let quiet: ReturnType<typeof setTimeout> | undefined
        const done = () => {
          clearTimeout(quiet)
          clearTimeout(limit)
          rtc.removeEventListener('icegatheringstatechange', gathering)
          rtc.removeEventListener('icecandidate', found)
          resolve()
        }
        const settle = () => {
          clearTimeout(quiet)
          quiet = setTimeout(done, ICE_QUIET_MS)
        }
        const gathering = () => {
          if (rtc.iceGatheringState === 'complete') done()
        }
        const found = ({ candidate }: RTCPeerConnectionIceEvent) => {
          if (candidate && (quiet !== undefined || reachable(candidate.candidate))) settle()
        }
        const limit = setTimeout(done, ICE_GATHER_TIMEOUT_MS)
        rtc.addEventListener('icegatheringstatechange', gathering)
        rtc.addEventListener('icecandidate', found)
        if (reachable(rtc.localDescription?.sdp ?? '')) settle()
      })
    }
    return rtc.localDescription!.sdp
  }
}

/**
 * `instance`, on an offer: see PeersDeps. A node from before it ignores it, and keeps only the latest connection.
 * `up`: the sender has just started (see `announce`); peers from before it ignore the whole signal
 */
type Signal = { type: 'offer' | 'answer'; session: string; sdp: string; instance?: string } | { type: 'up' }
type Offer = Extract<Signal, { session: string }>

type Dial = {
  session: string
  /** Send the offer again: the peer has only just come up, and missed it */
  repeat: () => void
  answer: (sdp: string) => void
  result: Promise<Peer>
  /** Both sides dialed at once and theirs won: finish with their connection instead */
  yieldTo: (incoming: Promise<Peer>) => void
  /** Stop, as failed */
  abandon: () => void
  /** Nothing more is to come of it: it yielded, or was abandoned */
  over: boolean
}

/** How long a connection the peer is making to us is waited for, before we dial it ourselves after all: it may have gone since */
const INCOMING_MS = 5_000
/** Offers older than this are replays, or too stale to answer */
const SIGNAL_MAX_AGE_SECONDS = 60
/** Connections kept with one device, one per window of the app: a window that was reloaded leaves its last one behind for a moment */
const MAX_INSTANCES = 8

export type PeersDeps = {
  me: Keypair
  relays: Relays
  /**
   * Set by the app, whose windows (browser tabs) on a device all share its key: a random name for this
   * one, so a node keeps a connection with each. Without it, a new connection replaces the last
   */
  instance?: string
  /** An isolated child waits for this parent. It neither subscribes nor dials over Nostr. */
  privateParent?: Pubkey
  /** Local signaling, when the runtime can reach this child directly */
  localExchange?: (node: Pubkey) => ((offer: Event) => Promise<Event>) | undefined
  /** The platform's RTCPeerConnection: the browser's own, or node-datachannel's polyfill */
  createConnection: (config: RTCConfiguration) => RTCPeerConnection
  /** STUN servers, read for each new connection so settings changes apply */
  iceServers: () => RTCIceServer[]
  /** Who may connect to us. Asked for every incoming offer */
  accept: (pubkey: Pubkey) => boolean
  /** Told about offers refused and connections that never came up, which otherwise fail silently */
  log?: (message: string) => void
}

/** Every connection this peer holds, dialed or answered */
export class Peers {
  /** Called once for each new connection, whichever side started it */
  public onpeer: ((peer: Peer) => void) | null = null
  /** Called when a peer says it has just started: a connection to it from before is dead, whatever it looks like from here */
  public onup: ((pubkey: Pubkey) => void) | null = null

  private readonly deps: PeersDeps
  /** Each peer's connections, the latest last: more than one only with a device that has the app open in several windows */
  private readonly connections = new Map<Pubkey, Peer[]>()
  private readonly dials = new Map<Pubkey, Dial>()
  /** Connections peers are making to us, until they're up, or have failed or taken too long */
  private readonly answering = new Map<Pubkey, Promise<Peer>>()
  private readonly answeredSessions = new Set<string>()
  /** Answers to offers whose connection isn't up yet, by session: one that got lost goes again when its offer does */
  private readonly answers = new Map<string, () => void>()
  /** Signals taken already, by event id, and when (epoch seconds): every relay passes on its own copy */
  private readonly seen = new Map<string, number>()
  /** Offers from peers we couldn't accept yet, kept until `reconsider` or until they go stale */
  private readonly held = new Map<string, { from: Pubkey; signal: Offer; sentAt: number }>()
  private readonly waiting = new Set<(peer: Peer) => void>()
  private stopped = false
  private stopListening: (() => void) | null = null

  public constructor(deps: PeersDeps) {
    this.deps = deps
  }

  public start(): void {
    this.stopped = false
    if (this.deps.privateParent) return
    const filter = { kinds: [KIND.sealed], '#p': [this.deps.me.pubkey], since: now() - SIGNAL_MAX_AGE_SECONDS }
    this.stopListening = this.deps.relays.subscribe(filter, (event) => this.onSignal(event))
  }

  public stop(): void {
    this.stopped = true
    this.stopListening?.()
    for (const peers of this.connections.values()) for (const peer of peers) peer.close()
  }

  /** Never one that was just closed: whoever closes a connection to dial afresh would be given it back */
  public get(pubkey: Pubkey): Peer | undefined {
    return this.connections.get(pubkey)?.filter((peer) => !peer.ended).at(-1)
  }

  /** Everyone we hold a connection with right now */
  public connected(): Pubkey[] {
    return [...this.connections.keys()].filter((pubkey) => this.get(pubkey))
  }

  /**
   * Answer held offers that are now acceptable. Call it when who may connect could have changed: a
   * node just starting up hears offers before it has read the mesh that makes the sender a member.
   */
  public reconsider(): void {
    for (const [session, { from, signal, sentAt }] of this.held) {
      if (now() - sentAt > SIGNAL_MAX_AGE_SECONDS) this.held.delete(session)
      else if (this.deps.accept(from)) {
        this.held.delete(session)
        this.answerOffer(from, signal)
      }
    }
  }

  /** Drop connections to peers that may no longer connect, e.g. after a revocation */
  public prune(allowed: (pubkey: Pubkey) => boolean): void {
    for (const [pubkey, peers] of this.connections) if (!allowed(pubkey)) for (const peer of peers) peer.close()
  }

  /** The connection to `pubkey`, reusing the one we have or one already being dialed */
  public connect(pubkey: Pubkey): Promise<Peer> {
    const peer = this.get(pubkey)
    if (peer) return Promise.resolve(peer)
    if (this.deps.privateParent) {
      if (pubkey !== this.deps.privateParent) return Promise.reject(new Error('Only the parent can connect to this child'))
      return new Promise((resolve, reject) => {
        const ready = (peer: Peer) => {
          clearTimeout(timer)
          this.waiting.delete(ready)
          resolve(peer)
        }
        const timer = setTimeout(() => {
          this.waiting.delete(ready)
          reject(new Error('Waiting for the parent to connect'))
        }, CONNECT_TIMEOUT_MS)
        this.waiting.add(ready)
      })
    }
    const dial = this.dials.get(pubkey)
    if (dial) return dial.result
    // It's connecting to us right now. An offer of our own would get there once it has, and look like
    // we'd started again: the connection it had just begun to use would be closed for ours
    const incoming = this.answering.get(pubkey)
    if (incoming) {
      return incoming.catch((error: unknown) => {
        if (this.stopped) throw error
        return this.connect(pubkey)
      })
    }
    return this.dial(pubkey)
  }

  /**
   * Give up on a connection to `pubkey` that's being made, if any, so the next `connect` starts over:
   * for one from before this device was asleep, whose answer has come and gone
   */
  public abandon(pubkey: Pubkey): void {
    this.dials.get(pubkey)?.abandon()
  }

  /** Tell peers this one has just started, so those that were connected dial again now, rather than when they next try */
  public async announce(to: Pubkey[]): Promise<void> {
    await Promise.allSettled(to.map((pubkey) => this.signal(pubkey, { type: 'up' })))
  }

  /** Open a channel to `target`, directly or through `via`, a peer that forwards for it (its parent) */
  public async open(target: Pubkey, label: string, via?: Pubkey): Promise<Channel> {
    if (!via) return (await this.connect(target)).open(label)
    return (await this.connect(via)).open(relayLabel(target, label))
  }

  private dial(pubkey: Pubkey): Promise<Peer> {
    const session = crypto.randomUUID()
    const exchange = this.deps.localExchange?.(pubkey)
    const peer = this.createPeer(pubkey, !!exchange)
    let answer!: (sdp: string) => void
    let yieldTo!: (incoming: Promise<Peer>) => void
    const answered = new Promise<string>((resolve) => (answer = resolve))
    let abandon!: () => void
    const yielded = new Promise<Peer>((resolve, reject) => {
      yieldTo = (incoming) => {
        dial.over = true
        peer.close()
        resolve(incoming)
      }
      abandon = () => {
        dial.over = true
        if (this.dials.get(pubkey) === dial) this.dials.delete(pubkey)
        peer.close()
        reject(new Error('Gave up connecting'))
      }
    })

    const dial: Dial = { session, answer, yieldTo, abandon, over: false, repeat: () => {}, result: undefined! }
    const ours = exchange ? this.offerLocal(peer, session, exchange) : this.offer(peer, dial, answered)
    ours.catch(() => peer.close())
    dial.result = Promise.race([ours, yielded]).finally(() => {
      if (this.dials.get(pubkey) === dial) this.dials.delete(pubkey)
    })
    this.dials.set(pubkey, dial)
    return dial.result
  }

  /** The runtime carries only the signed, sealed descriptions. The WebRTC connection then
   * has the same authenticated fingerprint and ordered channels as every other peer. */
  private async offerLocal(peer: Peer, session: string, exchange: (offer: Event) => Promise<Event>): Promise<Peer> {
    const offer = seal({ type: 'offer', session, sdp: await peer.createOffer() }, this.deps.me, peer.pubkey)
    const answer = unseal(await exchange(offer), this.deps.me)
    const signal = answer?.message as Offer
    if (answer?.from !== peer.pubkey || signal?.type !== 'answer' || signal.session !== session) throw new Error('Invalid child answer')
    await peer.acceptAnswer(signal.sdp)
    await peer.connected()
    if (!this.deps.localExchange?.(peer.pubkey)) throw new Error('Child was removed')
    return this.register(peer)
  }

  /** A private child accepts a fresh offer from its configured parent exactly once. */
  public async answerLocal(event: Event): Promise<Event> {
    const parent = this.deps.privateParent
    const offer = unseal(event, this.deps.me)
    const signal = offer?.message as Offer
    if (!parent || offer?.from !== parent || Math.abs(now() - offer.sentAt) > SIGNAL_MAX_AGE_SECONDS
      || signal?.type !== 'offer' || this.answeredSessions.has(signal.session)) throw new Error('Invalid parent offer')
    this.answeredSessions.add(signal.session)
    const peer = this.createPeer(parent, true)
    try {
      const sdp = await peer.answerOffer(signal.sdp)
      void peer.connected().then(() => this.register(peer)).catch(() => peer.close())
      return seal({ type: 'answer', session: signal.session, sdp }, this.deps.me, parent)
    } catch (error) {
      peer.close()
      throw error
    }
  }

  private async offer(peer: Peer, dial: Dial, answer: Promise<string>): Promise<Peer> {
    const offer: Offer = { type: 'offer', session: dial.session, sdp: await peer.createOffer(), ...(this.deps.instance ? { instance: this.deps.instance } : {}) }
    if (dial.over) throw new Error('Gave up connecting')
    await this.signal(peer.pubkey, offer)
    // The same session, so a peer that has it already doesn't answer twice
    dial.repeat = () => {
      if (!dial.over) void this.signal(peer.pubkey, offer).catch(() => {})
    }
    const repeats = REPEAT_OFFER_MS.map((ms) => setTimeout(() => dial.repeat(), ms))
    // A peer that won't have us never answers, so don't wait forever
    let timer: ReturnType<typeof setTimeout> | undefined
    const noAnswer = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('No answer')), CONNECT_TIMEOUT_MS)))
    try {
      await peer.acceptAnswer(await Promise.race([answer, noAnswer]))
    } finally {
      dial.repeat = () => {}
      for (const repeat of repeats) clearTimeout(repeat)
      clearTimeout(timer)
    }
    await peer.connected()
    return this.register(peer)
  }

  private async answer(from: Pubkey, { session, sdp, instance }: Offer): Promise<Peer> {
    const peer = this.createPeer(from, false, instance)
    try {
      const answer: Offer = { type: 'answer', session, sdp: await peer.answerOffer(sdp) }
      this.answers.set(session, () => void this.signal(from, answer).catch(() => {}))
      await this.signal(from, answer)
      await peer.connected()
      // Removed from the mesh meanwhile, when there was no connection for `prune` to close yet
      if (!this.deps.accept(from)) throw new Error('No longer a member of the mesh')
    } catch (error) {
      peer.close()
      throw error
    } finally {
      this.answers.delete(session)
    }
    return this.register(peer)
  }

  /** Whether a signal is new, rather than another relay's copy of one we've had */
  private isNew(event: Event): boolean {
    if (this.seen.has(event.id)) return false
    // Too old by then to be taken anyway
    for (const [id, at] of this.seen) {
      if (now() - at <= 2 * SIGNAL_MAX_AGE_SECONDS) break
      this.seen.delete(id)
    }
    this.seen.set(event.id, now())
    return true
  }

  private onSignal(event: Event): void {
    if (!this.isNew(event)) return
    const unsealed = unseal(event, this.deps.me)
    if (!unsealed || now() - unsealed.sentAt > SIGNAL_MAX_AGE_SECONDS) return
    const { from } = unsealed
    const signal = unsealed.message as Signal
    const dial = this.dials.get(from)

    if (signal.type === 'up') {
      dial?.repeat()
      return this.onup?.(from)
    }
    if (signal.type === 'answer') {
      if (dial?.session === signal.session) dial.answer(signal.sdp)
      return
    }
    if (signal.type !== 'offer' || this.held.has(signal.session)) return
    // Asked again, so our answer may not have got there: relays don't keep it for a peer whose connection to them was just coming up
    if (this.answeredSessions.has(signal.session)) return this.answers.get(signal.session)?.()
    if (!this.deps.accept(from)) {
      // Not (yet) a member. Held rather than refused, in case we just haven't read the mesh yet
      for (const [session, held] of this.held) if (now() - held.sentAt > SIGNAL_MAX_AGE_SECONDS) this.held.delete(session)
      this.held.set(signal.session, { from, signal, sentAt: unsealed.sentAt })
      return this.deps.log?.(`Holding a connection from ${from}: not a member of the mesh as far as this node knows yet`)
    }
    this.answerOffer(from, signal)
  }

  private answerOffer(from: Pubkey, signal: Offer): void {
    this.answeredSessions.add(signal.session)
    const dial = this.dials.get(from)
    // Both sides dialed at once: the offer from the lower key wins
    if (dial && this.deps.me.pubkey < from) return
    const incoming = this.answer(from, signal)
    incoming.catch((error: Error) => this.deps.log?.(`Couldn’t connect to ${from}: ${error.message}`))
    dial?.yieldTo(incoming)
    this.expect(from, incoming)
  }

  /** Have `connect` wait for a connection the peer is making, while it may still come */
  private expect(from: Pubkey, incoming: Promise<Peer>): void {
    let timer: ReturnType<typeof setTimeout> | undefined
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Took too long')), INCOMING_MS)))
    const expected = Promise.race([incoming, late]).finally(() => {
      clearTimeout(timer)
      if (this.answering.get(from) === expected) this.answering.delete(from)
    })
    expected.catch(() => {})
    this.answering.set(from, expected)
  }

  private register(peer: Peer): Peer {
    if (this.stopped) {
      peer.close()
      throw new Error('Stopped')
    }
    const { pubkey, instance } = peer
    const before = this.connections.get(pubkey) ?? []
    // Other windows of the app on the same device keep theirs
    const others = before.filter((other) => instance && other.instance && other.instance !== instance).slice(1 - MAX_INSTANCES)
    this.connections.set(pubkey, [...others, peer])
    void peer.closed.then(() => {
      const left = (this.connections.get(pubkey) ?? []).filter((other) => other !== peer)
      if (left.length) this.connections.set(pubkey, left)
      else this.connections.delete(pubkey)
    })
    // Otherwise a fresh offer from a peer we're connected to means it restarted: the old connection is dead
    for (const other of before) if (!others.includes(other)) other.close()
    this.onpeer?.(peer)
    for (const ready of this.waiting) ready(peer)
    return peer
  }

  private createPeer(pubkey: Pubkey, local = false, instance?: string): Peer {
    return new Peer(pubkey, this.deps.createConnection({ iceServers: local ? [] : this.deps.iceServers() }), instance)
  }

  private async signal(to: Pubkey, signal: Signal): Promise<void> {
    await this.deps.relays.publish(seal(signal, this.deps.me, to))
  }
}

/*
 * Relaying: a peer we can't reach directly is reached through one we can. We open
 * `relay:<target>:<label>` on the relay; it opens `from:<us>:<label>` on its connection to the target
 * and pipes the two together. Two kinds:
 *  - Through a spawned child's parent (a thread's container, behind its host's NAT). The child takes
 *    the `from` on its parent's word: its parent created it
 *  - Through any member, when we can't reach a node directly (relay.ts). The label is sealed
 *    (`sealed:<label>`): the two ends secure the channel between themselves (secure-channel.ts), so
 *    the target knows who it's from, and the relay can't read it
 */
export const relayLabel = (target: Pubkey, label: string) => `relay:${target}:${label}`
export const forwardedLabel = (origin: Pubkey, label: string) => `from:${origin}:${label}`
export const sealedLabel = (label: string) => `sealed:${label}`
/** The label inside a sealed one; null if it isn't sealed */
export const unsealedLabel = (label: string): string | null => (label.startsWith('sealed:') ? label.slice('sealed:'.length) : null)

export function parseRoutedLabel(label: string): { route: 'relay' | 'from'; pubkey: Pubkey; label: string } | null {
  const match = /^(relay|from):([0-9a-f]{64}):(.+)$/.exec(label)
  return match ? { route: match[1] as 'relay' | 'from', pubkey: match[2]!, label: match[3]! } : null
}

/** Join two channels so bytes flow both ways, closing each when the other closes */
export function pipe(a: Channel, b: Channel): void {
  // A message can arrive just as the other end closes, before its close reaches us: the pair closes
  // then, rather than the failed send going unhandled (which would stop a node)
  const close = () => {
    a.close()
    b.close()
  }
  a.onmessage = (data) => void b.send(data).catch(close)
  b.onmessage = (data) => void a.send(data).catch(close)
  void a.closed.then(() => b.close())
  void b.closed.then(() => a.close())
}
