import { verifyEvent } from 'nostr-tools/pure'
import { matchFilter } from 'nostr-tools/filter'

import { worthRepairing } from './cleanup'
import { randomKey, type Keypair, type Pubkey } from './keys'
import { foldMesh, keyId, meshKeysTag, MeshView, openRecord, recordTag, sealingKey, sealRecord, unwrapKeys, wrapKeys, type MeshRecord, type Signed } from './mesh'
import { KIND, now, type Event, type Filter, type Relays } from './nostr'

export type MeshSyncDeps = {
  relays: Relays
  me: Keypair
  account: Pubkey
  /** Known up front by spawned children and by the device that created the account; others find theirs on the relays */
  meshKeys?: Uint8Array[]
  /** Children take signed records from their parent when available and never repair relays */
  child?: boolean
  /** Known at spawn, so a child of an older server subscribes immediately */
  parentFeed?: boolean
}

/**
 * The records a peer holds, to start from next time (`MeshSync.restore`). `opened`: what's in them, by
 * event id, and the key each opened with, as opening them again is what takes the time. `readAt`: when
 * the relays were last read in full (epoch seconds)
 */
export type MeshRecords = { events: Event[]; opened: [string, { key: string; signed: Signed }][]; readAt?: number }

const REFOLD_DELAY_MS = 50
/** The relays have sent all they hold by this long after the first one spoke */
const REPLAYED_MS = 30_000
/**
 * Records kept from a full read this recent are taken as they are, and the relays asked only for what was
 * written since: every relay sends all it holds otherwise, each time the app is opened
 */
const FULL_READ_SECONDS = 24 * 60 * 60
/** How much earlier than the last full read to ask from: clocks differ, and records can be a while on their way */
const OVERLAP_SECONDS = 60 * 60
/** Expiry is time-based, so the view is refolded now and then even when nothing new arrives */
const REFOLD_INTERVAL_MS = 60_000
/** Without the mesh key, how often to ask the relays again (the subscription should bring it, so this is a fallback) */
const KEYLESS_REFRESH_MS = 5 * 60_000
/**
 * Filling in relays. A record is written once any relay takes it, so a relay that was down or
 * refusing us then never gets it, and when the one that did goes away the record goes with it.
 * Members pass on what they hold to relays that lack it (records are signed, so passing on someone
 * else's is fine), which also fills a relay added later. Relays limit how much each client sends,
 * so it's done rarely, a while after starting (not on every page load), and only what's missing.
 */
const FILL_FIRST_MS = [60_000, 5 * 60_000] as const
const FILL_INTERVAL_MS = 6 * 60 * 60_000

/** Keeps a live MeshView: reads the account's records from the relays, and writes new ones */
export class MeshSync {
  public view: MeshView
  /** Newest first. Empty until someone hands us the mesh key */
  public meshKeys: Uint8Array[]
  public onchange: ((view: MeshView) => void) | null = null

  private readonly deps: MeshSyncDeps
  private readonly filter: Filter
  /** The newest event per author and d-tag, as replaceable events work */
  private readonly events = new Map<string, Event>()
  /**
   * Records opened already, and key wraps, by event id. Verifying and decrypting is nearly all a fold
   * costs, and it folds every minute and whenever anything arrives, on phones too. An event's contents
   * never change, so only new ones are opened. `key`: which key a record opened with, as a fold may only
   * read what the keys it's given open
   */
  private readonly opened = new Map<string, { key: string; signed: Signed }>()
  private readonly unwrapped = new Map<string, NonNullable<ReturnType<typeof unwrapKeys>>>()
  /** The ids of `events`: another relay's copy needn't be verified again */
  private readonly held = new Set<string>()
  /**
   * Restored records no relay has shown to hold yet. Were they passed on as if they were current, one
   * deleted since would be back; so they aren't, and they go once the relays have had time to say
   */
  private readonly unconfirmed = new Set<string>()
  /** When a relay first said anything (epoch ms) */
  private heardAt = 0
  /** When the relays were last read in full (epoch seconds), if they were */
  private readAt?: number
  /** Only what's new is being asked for, so a record no relay mentions may well be there */
  private partial = false
  private replayed?: ReturnType<typeof setTimeout>
  /** Goes up whenever what's held changes, so whoever keeps it knows when to */
  public revision = 0
  private refoldTimer: ReturnType<typeof setTimeout> | null = null
  private readonly followers = new Set<(events: Event[]) => void>()
  private unsubscribe?: () => void
  private fallback?: ReturnType<typeof setTimeout>
  private stopFns: (() => void)[] = []

  public constructor(deps: MeshSyncDeps) {
    this.deps = deps
    this.meshKeys = deps.meshKeys ?? []
    this.view = new MeshView(deps.account)
    this.filter = { kinds: [KIND.record], '#p': [deps.account] }
  }

  /** `kept`: what was held last time, to start from (see `restore`) */
  public start(kept?: MeshRecords): void {
    if (kept) {
      const age = now() - (kept.readAt ?? 0)
      this.partial = age >= 0 && age < FULL_READ_SECONDS && kept.events.length > 0
      if (this.partial) this.readAt = kept.readAt
      this.restore(kept)
    }
    const interval = setInterval(() => {
      this.dropUnconfirmed()
      this.refold()
    }, REFOLD_INTERVAL_MS)
    // Without the mesh key we can't read anything yet, so ask now and then rather than trust the subscription alone
    const keyless = setInterval(() => {
      if (this.meshKeys.length === 0) void this.refresh().catch(() => {})
    }, KEYLESS_REFRESH_MS)
    this.stopFns = [() => clearInterval(interval), () => clearInterval(keyless)]
    if (this.deps.child) {
      if (this.deps.parentFeed) this.waitForParent()
      else this.listen()
      return
    }
    this.listen()
    const [soonest, latest] = FILL_FIRST_MS
    // It reads every relay in full too, so it's left for a start that does
    const firstFill = this.partial ? undefined : setTimeout(() => void this.fillRelays(), soonest + Math.random() * (latest - soonest))
    const fill = setInterval(() => void this.fillRelays(), FILL_INTERVAL_MS)
    this.stopFns.push(() => clearTimeout(firstFill), () => clearInterval(fill))
  }

  private listen(): void {
    // The subscription already replays stored records.
    const filter = this.partial ? { ...this.filter, since: this.readAt! - OVERLAP_SECONDS } : this.filter
    this.unsubscribe ??= this.deps.relays.subscribe(filter, (event) => this.receive(event), (id) => this.confirm(id))
  }

  /** Fall back to the relays for an older or disconnected parent. */
  public waitForParent(): void {
    if (!this.stopFns.length || this.unsubscribe || this.fallback) return
    this.fallback = setTimeout(() => this.listen(), 10_000)
  }

  /** A parent forwards the original events. Check the account and signature before caching them. */
  public fromParent(events: Event[]): void {
    for (const event of events) {
      if (matchFilter(this.filter, event) && verifyEvent(event)) this.receive(event)
    }
    clearTimeout(this.fallback)
    this.fallback = undefined
    this.unsubscribe?.()
    this.unsubscribe = undefined
  }

  /** Send a child the current records and then just changed slots. */
  public follow(child: Pubkey, send: (events: Event[]) => void): () => void {
    // Vault data and wraps for other members are of no use to a child.
    const forward = (events: Event[]) => {
      const records = events.filter((event) => {
        const tag = event.tags.find(([name]) => name === 'd')?.[1]
        return tag && tag !== 'vault' && !tag.startsWith('vault-key:') && (!tag.startsWith('key:') || tag === meshKeysTag(child))
      })
      if (records.length) send(records)
    }
    this.followers.add(forward)
    forward([...this.events.values()])
    return () => this.followers.delete(forward)
  }

  public stop(): void {
    this.stopFns.forEach((stop) => stop())
    this.stopFns = []
    this.unsubscribe?.()
    this.unsubscribe = undefined
    clearTimeout(this.fallback)
    this.fallback = undefined
    clearTimeout(this.replayed)
    if (this.refoldTimer) clearTimeout(this.refoldTimer)
    this.refoldTimer = null
    this.followers.clear()
  }

  /** Ask the relays again for everything, in case the subscription missed something */
  public async refresh(): Promise<void> {
    for (const event of await this.deps.relays.query(this.filter)) this.receive(event)
  }

  /** Give each relay the records we hold that it lacks, apart from ones about nodes that are gone */
  public async fillRelays(): Promise<void> {
    if (this.deps.child) return
    const events = [...this.events.values()].filter((event) => !this.unconfirmed.has(event.id) && worthRepairing(event, this.view, this.meshKeys))
    await this.deps.relays.fill?.(this.filter, events).catch(() => {})
  }

  /**
   * Start from what was held last time, before the relays have said anything: whoever was in the mesh
   * then can be reached now. The relays are still asked for everything, so what has changed since
   * replaces it as it comes
   */
  public restore({ events, opened }: MeshRecords): void {
    const signed = new Map(opened)
    for (const event of events) {
      if (!this.keep(event)) continue
      this.unconfirmed.add(event.id)
      const open = signed.get(event.id)
      if (open) this.opened.set(event.id, open)
    }
    this.refold()
  }

  /** What `restore` takes */
  public kept(): MeshRecords {
    return { events: this.records(), opened: [...this.opened], ...(this.readAt === undefined ? {} : { readAt: this.readAt }) }
  }

  /** Every record held, newest per slot */
  public records(): Event[] {
    return [...this.events.values()]
  }

  /** Stop holding records we asked relays to delete, so we never pass them on again */
  public forget(ids: Iterable<string>): void {
    const gone = new Set(ids)
    for (const [key, event] of this.events) {
      if (!gone.has(event.id)) continue
      this.events.delete(key)
      this.release(event)
    }
  }

  /** Sign, encrypt and publish a record, as this peer or another key it holds (the account key, say) */
  public async publish(record: MeshRecord, signer: Keypair = this.deps.me): Promise<void> {
    const event = sealRecord(record, signer, this.deps.account, this.requireKeys(), this.stamp(signer.pubkey, recordTag(record)))
    this.receive(event)
    await this.deps.relays.publish(event)
  }

  /** Give another member every mesh key, so they can read old records as well as new */
  public async shareKey(recipient: Pubkey): Promise<void> {
    const d = meshKeysTag(recipient)
    const event = wrapKeys(d, this.requireKeys(), this.deps.me, recipient, this.deps.account, this.stamp(this.deps.me.pubkey, d))
    this.receive(event)
    await this.deps.relays.publish(event)
  }

  /**
   * Start a new mesh key and hand it to every current member. Called after a revocation: the revoked
   * key keeps what it could already read, but nothing written from now on.
   */
  public async rotate(): Promise<void> {
    // Take in anything just published first, such as the revocation that prompted this
    this.refold()
    this.meshKeys = [randomKey(), ...this.requireKeys()]
    await Promise.all(this.view.members().map((member) => this.shareKey(member)))
  }

  /** A timestamp newer than whatever the slot holds, so a second write within the same second still replaces the first */
  private stamp(author: Pubkey, d: string): number {
    return Math.max(now(), (this.events.get(`${author}:${d}`)?.created_at ?? 0) + 1)
  }

  private requireKeys(): Uint8Array[] {
    if (this.meshKeys.length === 0) throw new Error('This peer has no mesh key yet')
    return this.meshKeys
  }

  /** A relay has this record: whether we do too */
  private confirm(id: string): boolean {
    if (!this.held.has(id)) return false
    this.heard()
    this.unconfirmed.delete(id)
    return true
  }

  /** A relay said something */
  private heard(): void {
    if (this.heardAt) return
    this.heardAt = Date.now()
    if (this.partial || this.deps.child) return
    this.replayed = setTimeout(() => {
      this.dropUnconfirmed()
      this.readAt = Math.floor(this.heardAt / 1000)
      this.revision++
      this.refold()
    }, REPLAYED_MS)
  }

  private dropUnconfirmed(): void {
    if (this.partial || !this.unconfirmed.size || !this.heardAt || Date.now() - this.heardAt < REPLAYED_MS) return
    this.forget(this.unconfirmed)
    this.unconfirmed.clear()
    this.revision++
  }

  /** Hold a record, unless there's one as new in its slot */
  private keep(event: Event): boolean {
    const tag = event.tags.find(([name]) => name === 'd')?.[1] ?? ''
    const key = `${event.pubkey}:${tag}`
    const before = this.events.get(key)
    if (before && before.created_at >= event.created_at) return false
    if (before) this.release(before)
    this.events.set(key, event)
    this.held.add(event.id)
    return true
  }

  private receive(event: Event): void {
    this.heard()
    if (!this.keep(event)) return
    this.revision++
    for (const send of this.followers) send([event])

    this.refoldTimer ??= setTimeout(() => {
      this.refoldTimer = null
      this.refold()
    }, REFOLD_DELAY_MS)
  }

  private refold(): void {
    // Found afresh each time: whether a wrap counts can turn on records that arrive after it (the
    // admin who wrapped it, say), so a wrap set aside once may count later
    this.meshKeys = this.findKeys()
    if (this.meshKeys.length === 0) return
    this.view = this.fold(this.meshKeys)
    this.onchange?.(this.view)
  }

  private fold(meshKeys: Uint8Array[]): MeshView {
    const ring = new Set(meshKeys.map(keyId))
    const records = [...this.events.values()].flatMap((event) => {
      const held = this.opened.get(event.id)
      if (held) return ring.has(held.key) ? held.signed : []
      const signed = openRecord(event, meshKeys)
      if (!signed) return []
      this.opened.set(event.id, { key: keyId(sealingKey(event, meshKeys)!), signed })
      return signed
    })
    return foldMesh(this.deps.account, records)
  }

  private unwrap(event: Event) {
    const held = this.unwrapped.get(event.id) ?? unwrapKeys(event, this.deps.me)
    if (held) this.unwrapped.set(event.id, held)
    return held
  }

  private release(event: Event): void {
    this.held.delete(event.id)
    this.unconfirmed.delete(event.id)
    this.opened.delete(event.id)
    this.unwrapped.delete(event.id)
  }

  /**
   * Every key we've been handed by someone entitled to hand it out: ourselves, an admin, or a spawner
   * in the mesh those keys open. The newest wrap's ring comes first; older keys are kept, so records
   * sealed before a rotation still open.
   */
  private findKeys(): Uint8Array[] {
    const wraps = [...this.events.values()]
      .filter((event) => event.tags.some(([name, value]) => name === 'd' && value === meshKeysTag(this.deps.me.pubkey)))
      .sort((a, b) => b.created_at - a.created_at)

    const found = new Map<string, Uint8Array>()
    const keep = (keys: Uint8Array[]) => keys.forEach((key) => found.set(key.join(), found.get(key.join()) ?? key))
    for (const wrap of wraps) {
      const unwrapped = this.unwrap(wrap)
      if (!unwrapped) continue
      const view = this.fold([...unwrapped.keys, ...this.meshKeys])
      const { wrappedBy } = unwrapped
      if (wrappedBy === this.deps.me.pubkey || view.isAdmin(wrappedBy) || view.spawners.has(wrappedBy)) keep(unwrapped.keys)
    }
    keep(this.meshKeys)
    return [...found.values()]
  }
}
