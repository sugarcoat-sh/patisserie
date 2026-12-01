import { finalizeEvent, generateSecretKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool'
import type { Filter } from 'nostr-tools/filter'
import * as nip44 from 'nostr-tools/nip44'

import type { Keypair, Pubkey } from './keys'

export type { Event, Filter }

/** Event kinds. Relays forward the ephemeral range (20000–29999) but never store it */
export const KIND = {
  /** A signed, encrypted mesh record (NIP-78 app data, parameterized replaceable) */
  record: 30078,
  /** A node announcing itself to an account, repeated until it is adopted */
  advert: 20078,
  /** A sealed message for one recipient, used for WebRTC signaling */
  sealed: 21059,
} as const

/** Nostr time: seconds since the epoch */
export const now = (): number => Math.floor(Date.now() / 1000)

/** The relays a peer reads and writes. An interface so tests and other runtimes can supply their own */
export interface Relays {
  publish(event: Event): Promise<void>
  subscribe(filter: Filter, onEvent: (event: Event) => void): () => void
  query(filter: Filter): Promise<Event[]>
  /** Send each relay the events it lacks of those matching `filter` (replaceable ones: or holds an older version of) */
  fill?(filter: Filter, events: Event[]): Promise<void>
}

/**
 * The platform's WebSocket, with a `close()` that can't re-enter itself. nostr-tools closes the
 * socket from its error handler; Node's WebSocket, closed while still connecting, fires `error`
 * again straight away, and the two call each other until the stack overflows (an unreachable relay
 * crashed meshd). Browsers fire it later, so it changes nothing there.
 */
class SafeWebSocket extends WebSocket {
  #closing = false

  public override close(code?: number, reason?: string): void {
    if (this.#closing) return
    this.#closing = true
    super.close(code, reason)
  }
}
useWebSocketImplementation(SafeWebSocket)

/** How long to wait before asking a relay again after it closed a subscription */
const RESUBSCRIBE_DELAY_MS = 10_000
/** Filling in a relay: how long to wait for what it holds, and between the events sent it */
const FILL_QUERY_MS = 10_000
const FILL_SPACING_MS = 1_000
const FILL_SEND_MS = 10_000

/** Which slot an event fills: replaceable events by author and d-tag, the rest by id */
const slot = (event: Event) => (event.kind >= 30000 && event.kind < 40000
  ? `${event.kind}:${event.pubkey}:${event.tags.find(([name]) => name === 'd')?.[1] ?? ''}`
  : event.id)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

export class RelayPool implements Relays {
  public urls: string[]

  private readonly pool = new SimplePool({ enableReconnect: true })
  /** Events on their way out, by id */
  private readonly sending = new Map<string, Promise<void>>()

  public constructor(urls: string[]) {
    this.urls = urls
  }

  /**
   * Resolves once any relay has accepted the event. nostr-tools tracks a publish by event id, so
   * publishing an event again while it's still out would leave the first waiting forever: share it
   */
  public publish(event: Event): Promise<void> {
    const sending = this.sending.get(event.id)
    if (sending) return sending
    const urls = [...this.urls]
    const sent = Promise.any(this.pool.publish(urls, event)).then(
      () => {},
      (error: AggregateError) => {
        const reasons = error.errors.map((reason, index) => `${urls[index]}: ${(reason as Error)?.message ?? reason}`)
        throw new Error(`No relay took it (${reasons.join('; ') || 'no relays set'})`)
      },
    ).finally(() => this.sending.delete(event.id))
    this.sending.set(event.id, sent)
    return sent
  }

  /**
   * Stays subscribed: each relay separately, so one that refuses or drops the subscription (a busy
   * relay rate-limiting, say) is asked again a little later without the others noticing
   */
  public subscribe(filter: Filter, onEvent: (event: Event) => void): () => void {
    let stopped = false
    const closers = new Map<string, { close: () => void }>()
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const open = (url: string) => {
      closers.set(url, this.pool.subscribeMany([url], filter, {
        onevent: onEvent,
        onclose: () => {
          if (stopped) return
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (!stopped) open(url)
          }, RESUBSCRIBE_DELAY_MS)
          timers.add(timer)
        },
      }))
    }
    this.urls.forEach(open)
    return () => {
      stopped = true
      timers.forEach(clearTimeout)
      closers.forEach((closer) => closer.close())
    }
  }

  public query(filter: Filter): Promise<Event[]> {
    return this.pool.querySync(this.urls, filter)
  }

  /** Each relay on its own: ask what it holds, then send only what it lacks, one at a time and spaced out */
  public async fill(filter: Filter, events: Event[]): Promise<void> {
    await Promise.allSettled(this.urls.map(async (url) => {
      const held = new Map((await this.pool.querySync([url], filter, { maxWait: FILL_QUERY_MS })).map((event) => [slot(event), event.created_at]))
      for (const event of events) {
        if ((held.get(slot(event)) ?? -Infinity) >= event.created_at) continue
        const sent = Promise.any(this.pool.publish([url], event))
        await Promise.race([sent, sleep(FILL_SEND_MS)]).catch(() => {})
        await sleep(FILL_SPACING_MS)
      }
    }))
  }

  /** Point future publishes, queries and subscriptions at other relays */
  public setUrls(urls: string[]): void {
    this.pool.close(this.urls.filter((url) => !urls.includes(url)))
    this.urls = urls
  }

  public close(): void {
    this.pool.close(this.urls)
  }
}

/**
 * Seal a message for one recipient. The sender signs it, then it travels inside an event from a
 * throwaway key, so relays see who it is for but not who sent it or what it says.
 * This is NIP-59's gift wrap with the seal and rumor folded into one signed event, on an ephemeral kind.
 */
export function seal(message: unknown, from: Keypair, to: Pubkey): Event {
  const inner = finalizeEvent({ kind: 13, created_at: now(), tags: [], content: JSON.stringify(message) }, from.secret)
  const throwaway = generateSecretKey()
  const content = nip44.encrypt(JSON.stringify(inner), nip44.getConversationKey(throwaway, to))
  return finalizeEvent({ kind: KIND.sealed, created_at: now(), tags: [['p', to]], content }, throwaway)
}

export type Unsealed = { from: Pubkey; sentAt: number; message: unknown }

/** Open a message sealed for `me`. Null if it isn't for us or its signature doesn't hold */
export function unseal(event: Event, me: Keypair): Unsealed | null {
  try {
    const inner: Event = JSON.parse(nip44.decrypt(event.content, nip44.getConversationKey(me.secret, event.pubkey)))
    if (!verifyEvent(inner)) return null
    return { from: inner.pubkey, sentAt: inner.created_at, message: JSON.parse(inner.content) }
  } catch {
    return null
  }
}
