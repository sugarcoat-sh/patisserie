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
  /** NIP-09: asks relays to drop the signer's own events */
  deletion: 5,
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
/** One bounded check for omissions per repair pass, then at most this many spaced writes */
const CHECK_BATCH = 50
const MAX_REPAIRS = 20
const FILL_SPACING_MS = 1_000
const FILL_SEND_MS = 10_000
/** Reading a relay in full: pages, spaced so a long history isn't one burst */
const PAGE_SIZE = 500
const MAX_PAGES = 40
const PAGE_SPACING_MS = 500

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

  private readonly blockedUntil = new Map<string, number>()
  private generation = 0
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
    const urls = this.urls.filter((url) => this.canWrite(url))
    if (!urls.length && this.urls.length) return Promise.reject(new Error('All relays are refusing writes. Retrying later.'))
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
      const started = Date.now()
      closers.set(url, this.pool.subscribeMany([url], filter, {
        onevent: (event) => {
          this.watch.received(url, event)
          onEvent(event)
        },
        onclose: (reasons) => {
          if (stopped) return
          const reason = reasons[0]?.reason
          if (reason) this.watch.failed(url, reason)
          // The pool calls oneose even on CLOSED. Only a stable subscription resets the delay.
          if (Date.now() - started >= RESUBSCRIBE_MOST_MS) delays.delete(url)
          const delay = Math.min((delays.get(url) ?? RESUBSCRIBE_FIRST_MS / 2) * 2, RESUBSCRIBE_MOST_MS)
          delays.set(url, delay)
          const timer = setTimeout(() => {
            timers.delete(timer)
            if (!stopped) {
              this.watch.retries++
              open(url)
            }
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
    return Promise.all(this.urls.map((url) => this.read(url, filter, maxWait)))
  }

  /** Only a real EOSE permits repair. The pool treats both CLOSED and timeout as EOSE,
   * so use the underlying relay and end the query before its synthetic timeout. */
  private async read(url: string, filter: Filter, maxWait: number) {
    const events: Event[] = []
    let cleanup = () => {}
    try {
      const relay = await this.pool.ensureRelay(url, { connectionTimeout: maxWait })
      await new Promise<void>((resolve, reject) => {
        const subscription = relay.subscribe([filter], {
          eoseTimeout: maxWait + 1000,
          onevent: (event) => {
            events.push(event)
            this.watch.received(url, event)
          },
          oneose: resolve,
          onclose: (reason) => reject(new Error(reason)),
        })
        const timer = setTimeout(() => reject(new Error('Query timed out')), maxWait)
        cleanup = () => {
          clearTimeout(timer)
          if (!subscription.closed) subscription.close()
        }
      })
      if (this.canWrite(url)) this.watch.reached(url)
      return { url, events, complete: true }
    } catch (error) {
      this.watch.failed(url, (error as Error).message)
      return { url, events, complete: false }
    } finally {
      cleanup()
    }
  }

  /**
   * Everything each relay holds that matches, a page at a time: public relays cap what one query
   * returns (100 or 500, say), and a capped answer looks complete. Pages go back in time with
   * `until`, which includes its second, so events sharing the oldest one aren't skipped. More events
   * in one second than the relay returns at once can't all be reached: then the read is incomplete.
   */
  public async queryAll(filter: Filter, { pageSize = PAGE_SIZE, maxPages = MAX_PAGES } = {}): Promise<{ url: string; events: Event[]; complete: boolean }[]> {
    return Promise.all(this.urls.map(async (url) => {
      const events = new Map<string, Event>()
      let until: number | undefined
      let complete = true
      let fullPage = 0
      for (let page = 0; page < maxPages; page++) {
        if (page) await sleep(PAGE_SPACING_MS)
        const result = await this.read(url, { ...filter, limit: pageSize, ...(until === undefined ? {} : { until }) }, QUERY_WAIT_MS)
        if (!result.complete) return { url, events: [...events.values()], complete: false }
        const fresh = result.events.filter((event) => !events.has(event.id))
        for (const event of fresh) events.set(event.id, event)
        fullPage = Math.max(fullPage, result.events.length)
        const oldest = Math.min(...result.events.map((event) => event.created_at))
        if (!fresh.length) {
          // A short page of repeats: nothing older. A full one: one second holds more than a page
          if (!result.events.length || result.events.length < fullPage) return { url, events: [...events.values()], complete }
          complete = false
          until = oldest - 1
        } else {
          until = oldest
        }
      }
      return { url, events: [...events.values()], complete: false }
    }))
  }

  /** Send an event to every relay that takes writes, not just until one does, and say how each answered */
  public async publishEach(event: Event): Promise<{ url: string; error?: string }[]> {
    return Promise.all(this.urls.map(async (url) => {
      if (!this.canWrite(url)) return { url, error: 'refusing writes for now' }
      try {
        await Promise.race([
          this.track(url, event, this.pool.publish([url], event)[0]!),
          sleep(FILL_SEND_MS).then(() => { throw new Error('No answer') }),
        ])
        return { url }
      } catch (error) {
        return { url, error: error instanceof Error ? error.message : String(error) }
      }
    }))
  }

  /** A relay can end a capped result normally. Check a batch of omitted ids before
   * sending anything, and stop on the first failure or refusal. */
  public async fill(filter: Filter, events: Event[]): Promise<void> {
    if (!events.length) return
    const generation = this.generation
    await Promise.allSettled(this.urls.map(async (url) => {
      const active = () => generation === this.generation && this.canWrite(url)
      if (!active()) return
      const result = await this.read(url, filter, QUERY_WAIT_MS)
      if (!result.complete) return
      const held = new Map(result.events.map((event) => [slot(event), event.created_at]))
      const candidates = events
        .filter((event) => !expired(event) && (held.get(slot(event)) ?? -Infinity) < event.created_at)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, CHECK_BATCH)
      if (!active() || !candidates.length) return

      // Even one hit means the inventory was incomplete. Leave the relay alone this pass.
      const check = await this.read(url, { ids: candidates.map((event) => event.id) }, QUERY_WAIT_MS)
      if (!check.complete || check.events.length) return
      let sent = 0
      for (const event of candidates) {
        if (sent) await sleep(FILL_SPACING_MS)
        if (!active()) return
        if (expired(event) || this.sending.has(event.id)) continue
        const attempt = this.track(url, event, this.pool.publish([url], event)[0]!)
        if (!await Promise.race([attempt.then(() => true), sleep(FILL_SEND_MS)])) return
        if (++sent >= MAX_REPAIRS) return
      }
    }))
  }

  private canWrite(url: string): boolean {
    return (this.blockedUntil.get(url) ?? 0) <= Date.now()
  }

  /** Note how a relay answered an event we sent it */
  private track(url: string, event: Event, attempt: Promise<string>): Promise<string> {
    return attempt.then(
      (result) => (this.watch.sent(url, event), result),
      (error: unknown) => {
        this.watch.sent(url, event, error instanceof Error ? error.message : String(error))
        if (this.watch.status([url])[0]?.state === 'blocking') this.blockedUntil.set(url, Date.now() + RESUBSCRIBE_MOST_MS)
        throw error
      },
    )
  }

  /** Point future publishes, queries and subscriptions at other relays */
  public setUrls(urls: string[]): void {
    this.generation++
    this.pool.close(this.urls.filter((url) => !urls.includes(url)))
    this.urls = urls
  }

  public close(): void {
    this.generation++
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
