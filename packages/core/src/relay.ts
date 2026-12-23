import type { Keypair, Pubkey } from './keys'
import type { MeshView } from './mesh'
import { secureInitiator } from './secure-channel'
import { relayLabel, sealedLabel, type Channel, type Peers } from './transport'

/*
 * Reaching nodes we can't connect to directly. Behind NAT, a direct WebRTC connection doesn't always
 * work (a phone on mobile data and a server at home, say), but the mesh can carry the channel for
 * us: through any chain of nodes where each can reach the next. Nothing has to be public, and
 * nothing has to be set up.
 *
 * Nodes say who they're connected to (`neighbors` records), which maps the mesh. A channel goes
 * direct when it can. If a direct connection hasn't come up within a few seconds, routes through the
 * mesh are tried alongside it: the shortest path from each node we can reach to the target, a few at
 * once, and the first channel that opens wins. A route that worked is kept for the next channels to
 * that node for a while; then direct gets another chance.
 *
 * The route is written into the channel's label, hop by hop (`relay:<next>:…`), and each node passes
 * the rest on over its own direct connection. Relayed channels are sealed between their two ends
 * (secure-channel.ts): no node along the way can read them, and the target knows who they're from.
 */

/** How long a direct connection is tried on its own before relays join in */
const DIRECT_HEAD_START_MS = 5_000
/** How long a relay that worked is used before trying direct again */
const ROUTE_LIFETIME_MS = 5 * 60_000
/** How many routes are tried at once */
const ROUTES_AT_ONCE = 3
/** The most nodes a route may pass through. Each hop also checks it (`MAX_HOPS` in the channel router) */
export const MAX_HOPS = 4

/** Members that relay for others: top-level nodes that say they do. Not devices: a phone's app sleeps */
export function relayNodes(view: MeshView | null | undefined): Pubkey[] {
  return [...view?.nodes.values() ?? []].filter((node) => !node.parent && node.capabilities.includes('relay')).map((node) => node.subject)
}

/**
 * Shortest routes to `target`, one per first hop: the nodes passed through, ending with the target.
 * `neighbors` maps the mesh (connections work both ways); a first hop with no known path still gets a
 * route straight to the target, as it may well connect to it on demand. Paths through `avoid` aren't used
 */
export function planRoutes({ target, firstHops, neighbors, avoid = [] }: { target: Pubkey; firstHops: Pubkey[]; neighbors: Map<Pubkey, Pubkey[]>; avoid?: Pubkey[] }): Pubkey[][] {
  const links = new Map<Pubkey, Set<Pubkey>>()
  const link = (a: Pubkey, b: Pubkey) => links.set(a, (links.get(a) ?? new Set()).add(b))
  for (const [node, connected] of neighbors) for (const other of connected) (link(node, other), link(other, node))

  // Breadth first from the target, so each node learns its next step toward it
  const towardTarget = new Map<Pubkey, Pubkey | null>([[target, null]])
  const queue = [target]
  while (queue.length > 0) {
    const node = queue.shift()!
    for (const next of links.get(node) ?? []) {
      if (towardTarget.has(next) || avoid.includes(next)) continue
      towardTarget.set(next, node)
      queue.push(next)
    }
  }

  return firstHops.filter((hop) => hop !== target && !avoid.includes(hop)).map((hop) => {
    if (!towardTarget.has(hop)) return [hop, target]
    const path = [hop]
    for (let step = towardTarget.get(hop); step; step = towardTarget.get(step)) path.push(step)
    return path
  }).filter((path) => path.length - 1 <= MAX_HOPS).sort((a, b) => a.length - b.length)
}

/** The label that takes a channel along `path` (after its first hop) to its last node, sealed for it */
export function routeLabel(path: Pubkey[], request: string): string {
  return path.slice(1).reduceRight((label, next) => relayLabel(next, label), sealedLabel(request))
}

export type RoutesDeps = {
  me: Keypair
  peers: Peers
  /** The nodes that may carry channels, read when they're needed */
  relays: () => Pubkey[]
  /** Who each node is connected to (`MeshView.neighbors`), read when a route is needed */
  neighbors: () => Map<Pubkey, Pubkey[]>
  /** How long a direct connection to a node is tried on its own before relays join in, for one that moves to a direct connection once there is one */
  headStartMs?: (node: Pubkey) => number
  log?: (message: string) => void
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** The first attempt to succeed; later successes are discarded. Fails with the last error if all fail */
async function first<T>(attempts: Promise<T>[], discard: (value: T) => void): Promise<T> {
  const winner = await Promise.any(attempts).catch((error: AggregateError) => {
    throw error.errors.at(-1) ?? error
  })
  for (const attempt of attempts) void attempt.then((value) => value !== winner && discard(value), () => {})
  return winner
}

/** Opens channels to nodes: directly when it can, through a relay when it must */
export class Routes {
  private readonly deps: RoutesDeps
  /** Nodes we last reached through the mesh, and the route that worked (first hop first, the node last) */
  private readonly relayed = new Map<Pubkey, { path: Pubkey[]; until: number }>()

  public constructor(deps: RoutesDeps) {
    this.deps = deps
  }

  /** Open a channel to `target`, or through `via`, a node that forwards for it (a spawned child's parent) */
  public async open(target: Pubkey, label: string, via?: Pubkey): Promise<Channel> {
    // The node we have to reach, and what we ask it for
    const entry = via ?? target
    const request = via ? relayLabel(target, label) : label

    const direct = this.deps.peers.get(entry)
    if (direct) return direct.open(request)

    const route = this.relayed.get(entry)
    if (route && route.until > Date.now() && this.deps.peers.get(route.path[0]!)) {
      try {
        return await this.along(route.path, request)
      } catch {
        this.relayed.delete(entry)
      }
    }
    return this.race(entry, request)
  }

  /** The nodes carrying our channels to `node`, first hop first, if they don't go direct */
  public relaysFor(node: Pubkey): Pubkey[] | undefined {
    return this.deps.peers.get(node) ? undefined : this.relayed.get(node)?.path.slice(0, -1)
  }

  /** Direct, with relays joining in when it fails or takes too long */
  private race(entry: Pubkey, request: string): Promise<Channel> {
    let connected = false
    const direct = this.deps.peers.connect(entry).then((peer) => peer.open(request)).then((channel) => {
      connected = true
      return channel
    })
    const relayed = Promise.race([direct.then(() => {}, () => {}), sleep(this.deps.headStartMs?.(entry) ?? DIRECT_HEAD_START_MS)]).then(() => {
      if (connected) throw new Error('Connected directly')
      return this.throughMesh(entry, request)
    })
    return first([direct, relayed], (channel) => channel.close())
  }

  private async throughMesh(entry: Pubkey, request: string): Promise<Channel> {
    const { me, peers, relays, neighbors, log } = this.deps
    const paths = planRoutes({ target: entry, firstHops: relays(), neighbors: neighbors(), avoid: [me.pubkey] })
      // Through nodes we're already connected to first: no new connection to wait for
      .sort((a, b) => Number(!peers.get(a[0]!)) - Number(!peers.get(b[0]!)))
      .slice(0, ROUTES_AT_ONCE)
    if (paths.length === 0) throw new Error(`Couldn’t reach ${entry.slice(0, 8)}, and no other node can carry the connection`)

    const { path, channel } = await first(
      paths.map(async (path) => ({ path, channel: await this.along(path, request) })),
      ({ channel }) => channel.close(),
    )
    const route = path.slice(0, -1).map((node) => node.slice(0, 8)).join(' → ')
    if (this.relayed.get(entry)?.path.join() !== path.join()) log?.(`Reaching ${entry.slice(0, 8)} through ${route}: no direct connection`)
    this.relayed.set(entry, { path, until: Date.now() + ROUTE_LIFETIME_MS })
    return channel
  }

  /** A channel along `path` to its last node, sealed between us and it */
  private async along(path: Pubkey[], request: string): Promise<Channel> {
    const peer = await this.deps.peers.connect(path[0]!)
    const channel = await peer.open(routeLabel(path, request))
    return secureInitiator(channel, { me: this.deps.me, peer: path.at(-1)!, label: request })
  }
}
