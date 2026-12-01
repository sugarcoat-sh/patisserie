import { now, relayNodes, type MeshSync, type Peers, type Pubkey } from '@patisserie/core'

/*
 * Keeping the mesh mapped, so a channel can find its way between nodes that can't reach each other
 * directly (core's relay.ts). A node holds connections to the mesh's other nodes, retrying the ones
 * it can't reach less and less often, and says which it's connected to in a `neighbors` record.
 */

/** How often to look at our connections, and dial the nodes we're missing that are due */
const CHECK_MS = 30_000
/** After a failed dial, wait this long before the next, doubling each time up to the most */
const RETRY_FIRST_MS = 60_000
const RETRY_MOST_MS = 30 * 60_000
/** The record lasts this long, and is renewed well before */
const RECORD_SECONDS = 3 * 60 * 60
const RENEW_SECONDS = 60 * 60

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
  private timer: ReturnType<typeof setInterval> | null = null

  public constructor(deps: NeighborsDeps) {
    this.deps = deps
  }

  public start(): void {
    this.timer = setInterval(() => this.check(), CHECK_MS)
    this.check()
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer)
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
    this.dialMissing()
    void this.publish()
  }

  private dialMissing(): void {
    const { me, peers, mesh } = this.deps
    for (const node of relayNodes(mesh.view)) {
      if (node === me || peers.get(node)) {
        this.backoff.delete(node)
        continue
      }
      const wait = this.backoff.get(node)
      if (wait && wait.next > Date.now()) continue
      const delay = wait ? Math.min(wait.delay * 2, RETRY_MOST_MS) : RETRY_FIRST_MS
      this.backoff.set(node, { delay, next: Date.now() + delay })
      // Connected or not, the next check sees it
      void peers.connect(node).catch(() => {})
    }
  }

  /** Publish who we're connected to when that changes, and renew it before it expires */
  private async publish(): Promise<void> {
    const nodes = this.current()
    const key = nodes.join()
    if (key === this.published.nodes && now() - this.published.at < RENEW_SECONDS) return
    this.published = { nodes: key, at: now() }
    try {
      await this.deps.mesh.publish({ type: 'neighbors', subject: this.deps.me, nodes, expires: now() + RECORD_SECONDS })
    } catch (error) {
      this.published = { nodes: '', at: 0 }
      this.deps.log(`Couldn’t publish this node’s connections: ${(error as Error).message}`)
    }
  }
}
