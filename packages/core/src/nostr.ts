import { finalizeEvent, generateSecretKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool'
import type { Filter } from 'nostr-tools/filter'
import * as nip44 from 'nostr-tools/nip44'

import type { Keypair, Pubkey } from './keys'
import { RelayWatch, type RelayStatus } from './relay-status'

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

/** After a relay closes a subscription, how long before asking again: longer each time it does, up to the most */
const RESUBSCRIBE_FIRST_MS = 10_000
const RESUBSCRIBE_MOST_MS = 5 * 60_000
/** How long a query waits on a relay */
const QUERY_WAIT_MS = 10_000
/** Filling in a relay: how long to wait for what it holds, and between the events sent it */
const FILL_QUERY_MS = 10_000
const FILL_SPACING_MS = 1_000
const FILL_SEND_MS = 10_000

/** Which slot an event fills: replaceable events by author and d-tag, the rest by id */
const slot = (event: Event) => (event.kind >= 30000 && event.kind < 40000
  ? `${event.kind}:${event.pubkey}:${event.tags.find(([name]) => name === 'd')?.[1] ?? ''}`
  : event.id)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
/** Past its NIP-40 expiration: relays that honour it drop it anyway */
const expired = (event: Event) => Number(event.tags.find(([name]) => name === 'expiration')?.[1] ?? Infinity) <= now()

export class RelayPool implements Relays {
  public urls: string[]
  /** How each relay is treating us, and what went to and from each */
  public readonly watch = new RelayWatch()

  private readonly pool = new SimplePool({ enableReconnect: true })
  /** Events on their way out, by id */
  private readonly sending = new Map<string, Promise<void>>()

  public constructor(urls: string[]) {
    this.urls = urls
    this.pool.onRelayConnectionSuccess = (url) => this.watch.connected(url)
    this.pool.onRelayConnectionFailure = (url) => this.watch.failed(url, 'couldn’t connect')
  }

  /**
   * Resolves once any relay has accepted the event. nostr-tools tracks a publish by event id, so
   * publishing an event again while it's still out would leave the first waiting forever: share it
   */
  public publish(event: Event): Promise<void> {
    const sending = this.sending.get(event.id)
    if (sending) return sending
    const urls = [...this.urls]
    const sent = Promise.any(this.pool.publish(urls, event).map((attempt, index) => this.track(urls[index]!, event, attempt))).then(
      () => {},
      (error: AggregateError) => {
        const reasons = error.errors.map((reason, index) => `${urls[index]}: ${(reason as Error)?.message ?? reason}`)
        throw new Error(`No relay took it (${reasons.join('; ') || 'no relays set'})`)
      },
    ).finally(() => this.sending.delete(event.id))
    this.sending.set(event.id, sent)
    return sent
  }

  /** Each relay's status, in the order of `urls` */
  public status(): RelayStatus[] {
    return this.watch.status(this.urls)
  }

  /**
   * Stays subscribed: each relay separately, so one that refuses or drops the subscription (a busy
   * relay rate-limiting, say) is asked again later without the others noticing: later each time,
   * so a relay that keeps refusing isn't pestered into a ban
   */
  public subscribe(filter: Filter, onEvent: (event: Event) => void): () => void {
    let stopped = false
    const closers = new Map<string, { close: () => void }>()
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const delays = new Map<string, number>()
    const open = (url: string) => {
      closers.set(url, this.pool.subscribeMany([url], filter, {
        onevent: (event) => {
          this.watch.received(url, event)
          onEvent(event)
        },
        oneose: () => {
          delays.delete(url)
          this.watch.reached(url)
        },
        onclose: (reasons) => {
          if (stopped) return
          const reason = reasons[0]?.reason
          if (reason) this.watch.failed(url, reason)
          const delay = Math.min((delays.get(url) ?? RESUBSCRIBE_FIRST_MS / 2) * 2, RESUBSCRIBE_MOST_MS)
          delays.set(url, delay)
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (!stopped) open(url)
          }, delay)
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

  /** Everything the relays hold that matches, merged */
  public async query(filter: Filter): Promise<Event[]> {
    const events = new Map<string, Event>()
    for (const { events: held } of await this.queryEach(filter)) for (const event of held) events.set(event.id, event)
    return [...events.values()]
  }

  /** What each relay holds that matches, separately */
  public queryEach(filter: Filter, maxWait = QUERY_WAIT_MS): Promise<{ url: string; events: Event[] }[]> {
    return Promise.all(this.urls.map((url) => new Promise<{ url: string; events: Event[] }>((resolve) => {
      const events: Event[] = []
      this.pool.subscribeEose([url], filter, {
        maxWait,
        onevent: (event) => void events.push(event),
        onclose: (reasons) => {
          const reason = reasons[0]?.reason ?? ''
          if (/eose/i.test(reason)) this.watch.reached(url)
          else this.watch.failed(url, reason)
          resolve({ url, events })
        },
      })
    })))
  }

  /** Each relay on its own: ask what it holds, then send only what it lacks, one at a time and spaced out */
  public async fill(filter: Filter, events: Event[]): Promise<void> {
    const holdings = await this.queryEach(filter, FILL_QUERY_MS)
    await Promise.allSettled(holdings.map(async ({ url, events: holding }) => {
      const held = new Map(holding.map((event) => [slot(event), event.created_at]))
      for (const event of events) {
        if ((held.get(slot(event)) ?? -Infinity) >= event.created_at || expired(event)) continue
        const sent = this.track(url, event, this.pool.publish([url], event)[0]!)
        await Promise.race([sent, sleep(FILL_SEND_MS)]).catch(() => {})
        await sleep(FILL_SPACING_MS)
      }
    }))
  }

  /** Note how a relay answered an event we sent it */
  private track(url: string, event: Event, attempt: Promise<string>): Promise<string> {
    return attempt.then(
      (result) => (this.watch.sent(url, event), result),
      (error: unknown) => {
        this.watch.sent(url, event, error instanceof Error ? error.message : String(error))
        throw error
      },
    )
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
