import type { Event } from 'nostr-tools/pure'
import { normalizeURL } from 'nostr-tools/utils'

/*
 * What each relay is doing with us: taking what we send, out of reach, or refusing us (a rate limit,
 * a ban, a relay that only takes paying users). Relays say why in words, with a prefix NIP-01 gives
 * meaning to (`rate-limited:`, `blocked:`, `restricted:`…); some use their own (`banned:`).
 * Also a log of what went to and came from each, for the app's developer mode.
 */

export type RelayState = 'connecting' | 'ok' | 'unreachable' | 'blocking'

export type RelayStatus = {
  url: string
  state: RelayState
  /** The relay's words, or the connection's, when it isn't ok */
  reason?: string
  /** Since when, in ms */
  since: number
}

export type RelayActivity = {
  at: number
  url: string
  /** Sent by us, received from the relay, or a change in how the relay treats us */
  direction: 'sent' | 'received' | 'status'
  /** What it was: the event's kind and what it's for */
  kind?: number
  what: string
  bytes?: number
  outcome: 'ok' | 'failed' | 'blocked'
  detail?: string
}

/** How much of the log is kept */
const LOG_SIZE = 500
/**
 * A refusal, as opposed to a failure to get through: NIP-01's prefixes, and the words relays use
 * without one ("Policy violated and pubkey is not in our web of trust", "sign up to write"…)
 */
const REFUSAL = /^(blocked|restricted|rate-limited|banned|auth-required|pow|forbidden)\b|polic|web of trust|not allowed|whitelist|allowlist|sign up|pay|subscri|spam/i
/** Our own doing, not the relay's */
const OURS = /closed by (caller|us)|closed automatically on eose/i

/** What an event is for, in a word or two: the record's d-tag, or the kind's purpose */
export function describeEvent(event: Event): string {
  const d = event.tags.find(([name]) => name === 'd')?.[1]
  if (d !== undefined) return d || '(record)'
  if (event.kind === 21059) return 'signal'
  if (event.kind === 20078) return 'advert'
  return `kind ${event.kind}`
}

export class RelayWatch {
  /** Totals since startup, including short queries and unsuccessful publish attempts */
  public readonly traffic = { sent: { events: 0, bytes: 0 }, received: { events: 0, bytes: 0 } }
  /** Subscription retries since startup */
  public retries = 0

  /** Oldest first */
  public readonly log: RelayActivity[] = []

  private readonly statuses = new Map<string, RelayStatus>()
  private readonly listeners = new Set<() => void>()
  private readonly statusListeners = new Set<(status: RelayStatus, previous: RelayState | undefined) => void>()

  /** Each relay's status, in the order given */
  public status(urls: string[]): RelayStatus[] {
    return urls.map((url) => ({ ...this.statuses.get(normalizeURL(url)) ?? { state: 'connecting', since: Date.now() }, url }))
  }

  /** Called on anything new: a status change or a log entry. Returns how to stop */
  public onchange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  /** Called when a relay's status changes, with what it was (nothing, the first time). Returns how to stop */
  public onstatus(listener: (status: RelayStatus, previous: RelayState | undefined) => void): () => void {
    this.statusListeners.add(listener)
    return () => this.statusListeners.delete(listener)
  }

  /** The relay answered, or took what we sent */
  public reached(url: string): void {
    this.set(url, 'ok')
  }

  /** We're connected; that says nothing of whether it takes what we send, so a refusal stands */
  public connected(url: string): void {
    if (this.statuses.get(normalizeURL(url))?.state !== 'blocking') this.set(url, 'ok')
  }

  /** We couldn't connect, or the relay refused: which, from its words */
  public failed(url: string, reason: string): void {
    if (OURS.test(reason)) return
    this.set(url, REFUSAL.test(reason) ? 'blocking' : 'unreachable', reason)
  }

  public sent(url: string, event: Event, refusal?: string): void {
    this.add({ url, direction: 'sent', kind: event.kind, what: describeEvent(event), bytes: size(event), outcome: refusal ? outcome(refusal) : 'ok', detail: refusal })
    if (refusal) this.failed(url, refusal)
    else this.reached(url)
  }

  public received(url: string, event: Event): void {
    this.add({ url, direction: 'received', kind: event.kind, what: describeEvent(event), bytes: size(event), outcome: 'ok' })
  }

  private set(given: string, state: RelayState, reason?: string): void {
    const url = normalizeURL(given)
    const held = this.statuses.get(url)
    if (held?.state === state && held.reason === reason) return
    const status = { url, state, reason, since: Date.now() }
    this.statuses.set(url, status)
    // The first answer from a relay isn't news
    if (held || state !== 'ok') this.add({ url, direction: 'status', what: state, outcome: state === 'ok' ? 'ok' : state === 'blocking' ? 'blocked' : 'failed', detail: reason })
    this.statusListeners.forEach((listener) => listener(status, held?.state))
    this.notify()
  }

  private add(activity: Omit<RelayActivity, 'at'>): void {
    if (activity.direction !== 'status') {
      const total = this.traffic[activity.direction]
      total.events++
      total.bytes += activity.bytes ?? 0
    }
    this.log.push({ at: Date.now(), ...activity, url: normalizeURL(activity.url) })
    if (this.log.length > LOG_SIZE) this.log.splice(0, this.log.length - LOG_SIZE)
    this.notify()
  }

  private notify(): void {
    this.listeners.forEach((listener) => listener())
  }
}

const size = (event: Event) => JSON.stringify(event).length
const outcome = (reason: string): RelayActivity['outcome'] => (REFUSAL.test(reason) ? 'blocked' : 'failed')
