import { now, relayNodes, type MeshSync, type Peers, type Pubkey } from '@patisserie/core'

/*
 * Keeping the mesh mapped, so a channel can find its way between nodes that can't reach each other
 * directly (core's relay.ts). A node holds connections to the mesh's other nodes, retrying the ones
 * it can't reach less and less often, and says which it's connected to in a `neighbors` record.
 */

/** How often to look at our connections, and dial the nodes we're missing that are due */
const CHECK_MS = 30_000
/** The mesh changed (it was just read, a server joined, two were linked): look this soon after, once for changes that come together */
const CHANGED_MS = 250
/** After a failed dial, wait this long before the next, doubling each time up to the most */
const RETRY_FIRST_MS = 60_000
const RETRY_MOST_MS = 30 * 60_000
/** The record lasts this long, and is renewed well before */
const RECORD_SECONDS = 3 * 60 * 60
const RENEW_SECONDS = 60 * 60
/** Changes wait at least this long after the last record, so a connection coming and going isn't a record each time */
const CHANGE_GAP_SECONDS = 10 * 60
/** After failing to publish, wait this long before trying again */
const RETRY_SECONDS = 5 * 60

export type NeighborsDeps = {
  me: Pubkey
  mesh: MeshSync
  peers: Peers
  log: (message: string) => void
}

export class Neighbors {
  private readonly deps: NeighborsDeps
  /** Nodes we couldn't reach, and when to try again */
  private readonly backoff = new Map<Pubkey, { delay: number; next: number }>()
  private published = { nodes: '', at: 0 }
  /** Not before this (seconds), after a failure */
  private retryAt = 0
  private timer: ReturnType<typeof setInterval> | null = null
  private soon: ReturnType<typeof setTimeout> | null = null

  public constructor(deps: NeighborsDeps) {
    this.deps = deps
  }

  public start(): void {
    this.timer = setInterval(() => this.check(), CHECK_MS)
    this.check()
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer)
    if (this.soon) clearTimeout(this.soon)
    this.timer = this.soon = null
  }

  /** The mesh isn't as it was: there may be nodes to connect to, which needn't wait for the next look */
  public meshChanged(): void {
    if (!this.timer || this.soon) return
    this.soon = setTimeout(() => {
      this.soon = null
      this.check()
    }, CHANGED_MS)
  }

  /** The other nodes we're connected to */
  private current(): Pubkey[] {
    const nodes = new Set(relayNodes(this.deps.mesh.view))
    return this.deps.peers.connected().filter((peer) => nodes.has(peer) && peer !== this.deps.me).sort()
  }

  private check(): void {
    const { mesh, me } = this.deps
    // Only a member can speak for itself in the mesh, and only once it can read it
    if (!mesh.view.nodes.has(me) || mesh.meshKeys.length === 0) return
    // Said once those have answered, or haven't: a record from before would stand for a good while
    void Promise.allSettled(this.dialMissing()).then(() => {
      if (this.timer) void this.publish()
    })
  }

  private dialMissing(): Promise<unknown>[] {
    const { me, peers, mesh } = this.deps
    const dials: Promise<unknown>[] = []
    for (const node of relayNodes(mesh.view)) {
      if (node === me || peers.get(node)) {
        this.backoff.delete(node)
        continue
      }
      const wait = this.backoff.get(node)
      if (wait && wait.next > Date.now()) continue
      const delay = wait ? Math.min(wait.delay * 2, RETRY_MOST_MS) : RETRY_FIRST_MS
      this.backoff.set(node, { delay, next: Date.now() + delay })
      dials.push(peers.connect(node))
    }
    return dials
  }

  /** Publish who we're connected to when that changes (not too often), and renew it before it expires */
  private async publish(): Promise<void> {
    const nodes = this.current()
    const key = nodes.join()
    const age = now() - this.published.at
    const due = key === this.published.nodes ? age >= RENEW_SECONDS : age >= CHANGE_GAP_SECONDS
    if (!due || now() < this.retryAt) return
    const previous = this.published
    this.published = { nodes: key, at: now() }
    try {
      await this.deps.mesh.publish({ type: 'neighbors', subject: this.deps.me, nodes, expires: now() + RECORD_SECONDS })
    } catch (error) {
      this.published = previous
      this.retryAt = now() + RETRY_SECONDS
      this.deps.log(`Couldn’t publish this node’s connections: ${(error as Error).message}`)
    }
  }
}
