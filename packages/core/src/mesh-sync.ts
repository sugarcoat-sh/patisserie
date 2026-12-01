import { randomKey, type Keypair, type Pubkey } from './keys'
import { foldMesh, meshKeysTag, MeshView, openRecord, recordTag, sealRecord, unwrapKeys, wrapKeys, type MeshRecord } from './mesh'
import { KIND, now, type Event, type Filter, type Relays } from './nostr'

export type MeshSyncDeps = {
  relays: Relays
  me: Keypair
  account: Pubkey
  /** Known up front by spawned children and by the device that created the account; others find theirs on the relays */
  meshKeys?: Uint8Array[]
}

const REFOLD_DELAY_MS = 50
/** Expiry is time-based, so the view is refolded now and then even when nothing new arrives */
const REFOLD_INTERVAL_MS = 60_000
/**
 * How often everything held is published again. A record is written once any relay takes it, so a
 * relay that was down or refusing us then never gets it, and when the one that did goes away the
 * record goes with it. Every member passing on what it holds fills the gaps, and fills a relay
 * added later. Records are signed, so passing on someone else's is fine.
 */
const REBROADCAST_INTERVAL_MS = 30 * 60_000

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
  private refoldTimer: ReturnType<typeof setTimeout> | null = null
  private stopFns: (() => void)[] = []

  public constructor(deps: MeshSyncDeps) {
    this.deps = deps
    this.meshKeys = deps.meshKeys ?? []
    this.view = new MeshView(deps.account)
    this.filter = { kinds: [KIND.record], '#p': [deps.account] }
  }

  public start(): void {
    const interval = setInterval(() => {
      this.refold()
      // Without the mesh key we can't read anything yet, so keep asking rather than trust the subscription alone
      if (this.meshKeys.length === 0) void this.refresh().catch(() => {})
    }, REFOLD_INTERVAL_MS)
    const rebroadcast = setInterval(() => void this.rebroadcast(), REBROADCAST_INTERVAL_MS)
    this.stopFns = [
      this.deps.relays.subscribe(this.filter, (event) => this.receive(event)),
      () => clearInterval(interval),
      () => clearInterval(rebroadcast),
    ]
    void this.refresh().then(() => this.rebroadcast(), () => {})
  }

  public stop(): void {
    this.stopFns.forEach((stop) => stop())
  }

  /** Ask the relays again for everything, in case the subscription missed something */
  public async refresh(): Promise<void> {
    for (const event of await this.deps.relays.query(this.filter)) this.receive(event)
  }

  /** Publish every record held again, one at a time so as not to swamp the relays */
  public async rebroadcast(): Promise<void> {
    for (const event of [...this.events.values()]) await this.deps.relays.publish(event).catch(() => {})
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

  private receive(event: Event): void {
    const tag = event.tags.find(([name]) => name === 'd')?.[1] ?? ''
    const key = `${event.pubkey}:${tag}`
    const held = this.events.get(key)
    if (held && held.created_at >= event.created_at) return
    this.events.set(key, event)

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
    const records = [...this.events.values()].flatMap((event) => openRecord(event, meshKeys) ?? [])
    return foldMesh(this.deps.account, records)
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
      const unwrapped = unwrapKeys(wrap, this.deps.me)
      if (!unwrapped) continue
      const view = this.fold([...unwrapped.keys, ...this.meshKeys])
      const { wrappedBy } = unwrapped
      if (wrappedBy === this.deps.me.pubkey || view.isAdmin(wrappedBy) || view.spawners.has(wrappedBy)) keep(unwrapped.keys)
    }
    keep(this.meshKeys)
    return [...found.values()]
  }
}
