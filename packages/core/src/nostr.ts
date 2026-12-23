import { finalizeEvent, generateSecretKey, verifyEvent, type Event } from 'nostr-tools/pure'
import { SimplePool, useWebSocketImplementation } from 'nostr-tools/pool'
import type { Filter } from 'nostr-tools/filter'
import * as nip44 from 'nostr-tools/nip44'
import { normalizeURL } from 'nostr-tools/utils'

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
  /** Which relays they are, when there are any */
  readonly urls?: string[]
  publish(event: Event): Promise<void>
  /** `known`: events held already, by id, which needn't be read and verified again */
  subscribe(filter: Filter, onEvent: (event: Event) => void, known?: (id: string) => boolean): () => void
  /** The device was asleep, or changed networks: have connections that died meanwhile work again now */
  wake?(suspended: boolean): Promise<void>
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
/** After the device wakes up its network can take a moment: for this long, a relay that can't be connected to is tried again this soon */
const WAKING_MS = 30_000
const WAKING_RETRY_MS = 1_000
/** How long a relay has to show its connection still works, when someone is waiting on it. Short, as making a new one costs little */
const ANSWER_MS = 700
/** Woken this recently, connections are new or on their way */
const WOKEN_MS = 3_000
/** Keeping connections alive: how often each relay is asked something, unless it said something since anyway */
const BEAT_MS = 60_000
/** How long a relay has to answer then, when no one is waiting: one that's only slow is left alone */
const BEAT_ANSWER_MS = 10_000
/** A beat this late means the machine was asleep. Browsers can hold a hidden page's timers back for a minute */
const ASLEEP_MS = 75_000
/** A relay that takes connections and never answers is connected to afresh less and less often, up to this */
const BEAT_MOST_MS = 15 * 60_000
/** A subscription this old has had all its relay held when it was made */
const REPLAYED_MS = 30_000
/** Asking a relay for what's new since its last event, how much earlier than that to start (seconds): clocks differ, and events can be a while on their way */
const OVERLAP_SECONDS = 60 * 60
/** Why the pool closed a subscription, when it's the connection that failed rather than the relay refusing */
const NO_CONNECTION = /^(connection (failed|timed out)|websocket closed|relay connection )/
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

/** See `keepAlive` */
type Beating = { onback?: () => void; everyMs: number; answerMs: number; timer: ReturnType<typeof setTimeout> | undefined }

export class RelayPool implements Relays {
  public urls: string[]
  /** How each relay is treating us, and what went to and from each */
  public readonly watch = new RelayWatch()

  private readonly blockedUntil = new Map<string, number>()
  private generation = 0
  private readonly pool = new SimplePool({ enableReconnect: true })
  /** Events on their way out, by id */
  private readonly sending = new Map<string, Promise<void>>()
  /** Every live subscription: has it give up what it has open on a relay, and returns what opens it there afresh */
  private readonly subscriptions = new Set<(url: string) => () => void>()
  /**
   * Relays that couldn't be connected to. The pool then makes a new connection for the next thing sent,
   * while subscriptions stay with the old one, which it tries again up to a minute later
   */
  private readonly unconnected = new Set<string>()
  private wakingUntil = 0
  /** When each relay last said anything (epoch ms) */
  private readonly heardAt = new Map<string, number>()
  /** Relays that didn't answer the last beat: how long they're left, and until when */
  private readonly mute = new Map<string, { delay: number; until: number }>()
  /** No relay answered the last beat, or the machine was asleep: whoever is told when that's over hasn't been yet */
  private cutOff = false
  private beating: Beating | null = null
  /** When connections were last all made anew (epoch ms) */
  private renewedAt = 0

  public constructor(urls: string[]) {
    this.urls = urls
    this.pool.onRelayConnectionSuccess = (url) => {
      this.watch.connected(url)
      this.back()
    }
    this.pool.onRelayConnectionFailure = (url) => {
      this.unconnected.add(normalizeURL(url))
      this.watch.failed(url, 'couldn’t connect')
    }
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
  public subscribe(filter: Filter, onEvent: (event: Event) => void, known?: (id: string) => boolean): () => void {
    let stopped = false
    /** What each relay is asked with now: closing one that has been replaced means nothing */
    const current = new Map<string, { started: number; close: () => void }>()
    const timers = new Map<string, ReturnType<typeof setTimeout>>()
    const delays = new Map<string, number>()
    /** The newest event each relay sent, and up to when we have all it held */
    const newest = new Map<string, number>()
    const complete = new Map<string, number>()
    const open = (url: string) => {
      const started = Date.now()
      const since = complete.get(url)
      const asked = { started, close: () => {} }
      current.set(url, asked)
      const opened = this.pool.subscribeMany([url], since === undefined ? filter : { ...filter, since: Math.max(filter.since ?? 0, since) }, {
        alreadyHaveEvent: known,
        onevent: (event) => {
          newest.set(url, Math.max(newest.get(url) ?? 0, event.created_at))
          this.heardAt.set(url, Date.now())
          this.watch.received(url, event)
          onEvent(event)
        },
        onclose: (reasons) => {
          if (stopped || current.get(url) !== asked) return
          const reason = reasons[0]?.reason
          if (reason) this.watch.failed(url, reason)
          const waking = Date.now() < this.wakingUntil && NO_CONNECTION.test(reason ?? '')
          // The pool calls oneose even on CLOSED. Only a stable subscription resets the delay.
          if (Date.now() - started >= RESUBSCRIBE_MOST_MS) delays.delete(url)
          const delay = waking ? WAKING_RETRY_MS : Math.min((delays.get(url) ?? RESUBSCRIBE_FIRST_MS / 2) * 2, RESUBSCRIBE_MOST_MS)
          if (!waking) delays.set(url, delay)
          clearTimeout(timers.get(url))
          timers.set(url, setTimeout(() => {
            this.watch.retries++
            open(url)
          }, delay))
        },
      })
      asked.close = () => opened.close()
    }
    const reopen = (url: string) => {
      const before = current.get(url)
      const last = newest.get(url)
      if (before && last !== undefined && Date.now() - before.started >= REPLAYED_MS) complete.set(url, last - OVERLAP_SECONDS)
      clearTimeout(timers.get(url))
      delays.delete(url)
      current.delete(url)
      return () => {
        open(url)
        before?.close()
      }
    }
    this.urls.forEach(open)
    this.subscriptions.add(reopen)
    return () => {
      stopped = true
      this.subscriptions.delete(reopen)
      timers.forEach((timer) => clearTimeout(timer))
      current.forEach((asked) => asked.close())
    }
  }

  /**
   * The device was asleep, or changed networks. A connection that died meanwhile can look open for
   * minutes, taking what it's given and passing nothing on, and one known to be gone isn't made again
   * for ten seconds to a minute. So each is made again now. Only when it was `suspended`, long enough
   * for them all to be gone, is that taken for granted; otherwise each is asked something first.
   * Resolves once any of them can be used: what's sent goes to them all, so one is enough
   */
  public async wake(suspended: boolean): Promise<void> {
    // Told twice (the app came back, and a beat was late): what's being made anew already mustn't be cut short
    if (suspended && Date.now() - this.renewedAt < WOKEN_MS) return
    this.wakingUntil = Date.now() + WAKING_MS
    if (suspended) {
      this.renewedAt = Date.now()
      return this.urls.forEach((url) => this.renew(url))
    }
    const checks = this.urls.map(async (url) => {
      if (await this.answers(url, ANSWER_MS)) return
      this.renew(url)
      throw new Error('It had gone')
    })
    // Not the first to be made anew: another may still be found to be gone, and take what it's given with it
    await Promise.any(checks).catch(() => {})
  }

  /**
   * Keep noticing connections that have died without a word: the machine slept, its network changed, or
   * a router in between forgot them. Whoever only listens, as a node does, would never find out, and
   * hear nothing from then on. `onback`: relays can be reached again after none could, or after the
   * machine was asleep, so whoever tried to reach this peer meanwhile didn't get through. Returns a stop
   */
  public keepAlive({ onback, everyMs = BEAT_MS, answerMs = BEAT_ANSWER_MS }: { onback?: () => void; everyMs?: number; answerMs?: number } = {}): () => void {
    this.stopBeating()
    const beating: Beating = { onback, everyMs, answerMs, timer: undefined }
    let wait = everyMs
    const schedule = () => {
      const due = Date.now() + wait
      beating.timer = setTimeout(() => void beat(due), wait)
    }
    const beat = async (due: number) => {
      if (Date.now() - due > ASLEEP_MS) {
        this.cutOff = true
        await this.wake(true)
      } else await this.checkAll(beating)
      // Stopped, or started over, meanwhile
      if (this.beating !== beating) return
      // Sooner while no relay answers, and a little less so each time
      wait = this.cutOff ? Math.min(wait === everyMs ? everyMs / 4 : wait * 2, everyMs) : everyMs
      schedule()
    }
    this.beating = beating
    schedule()
    return () => {
      if (this.beating === beating) this.stopBeating()
    }
  }

  private stopBeating(): void {
    clearTimeout(this.beating?.timer)
    this.beating = null
  }

  /** Ask every relay that has been quiet for a while something, and connect again to those that don't answer */
  private async checkAll(beating: Beating): Promise<void> {
    const answered = await Promise.all(this.urls.map(async (url) => {
      if (Date.now() - (this.heardAt.get(url) ?? 0) < beating.everyMs) return true
      // One that couldn't be connected to is tried again as it is (see `subscribe`), less and less often. With none left, each may be the way back
      if (!this.connected(url)) {
        if (this.cutOff) this.renew(url)
        return false
      }
      const mute = this.mute.get(url)
      if (mute && mute.until > Date.now() && !this.cutOff) return false
      if (await this.answers(url, beating.answerMs)) {
        this.mute.delete(url)
        return true
      }
      if (this.beating !== beating || !this.urls.includes(url)) return false
      // One that takes connections and never says a thing isn't connected to again every minute, for good
      const delay = Math.min((mute?.delay ?? beating.everyMs / 2) * 2, BEAT_MOST_MS)
      this.mute.set(url, { delay, until: Date.now() + delay })
      this.renew(url)
      return false
    }))
    if (this.beating !== beating || !answered.length) return
    if (answered.includes(true)) this.back()
    else this.cutOff = true
  }

  /** A relay can be used: if none could before, say so */
  private back(): void {
    if (!this.cutOff) return
    this.cutOff = false
    this.beating?.onback?.()
  }

  /** Connect to a relay afresh, and move our subscriptions there */
  private renew(url: string): void {
    this.unconnected.delete(normalizeURL(url))
    const opens = [...this.subscriptions].map((reopen) => reopen(url))
    this.pool.close([url])
    for (const open of opens) open()
  }

  /** Whether the connection our subscriptions to a relay are on is up, as far as anyone has noticed */
  private connected(url: string): boolean {
    const name = normalizeURL(url)
    return !this.unconnected.has(name) && this.pool.listConnectionStatus().get(name) === true
  }

  /** Whether that connection still works: any answer from the relay within `ms` will do */
  private async answers(url: string, ms: number): Promise<boolean> {
    if (!this.connected(url)) return false
    const relay = await this.pool.ensureRelay(url)
    return new Promise((resolve) => {
      let settled = false
      const settle = (answered: boolean) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (answered) this.heardAt.set(url, Date.now())
        resolve(answered)
        if (!probe.closed) probe.close()
      }
      const timer = setTimeout(() => settle(false), ms)
      const probe = relay.subscribe([{ ids: ['0'.repeat(64)], limit: 1 }], {
        eoseTimeout: ms * 2,
        oneose: () => settle(true),
        // The relay refusing is an answer too; the connection going away isn't
        onclose: (reason) => settle(!NO_CONNECTION.test(reason)),
      })
    })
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
    this.stopBeating()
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
