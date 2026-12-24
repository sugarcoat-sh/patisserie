import {
  CHILD_THREADS_CHANNEL, forwardedLabel, MAX_HOPS, parseRoutedLabel, pipe, secureResponder, THREADS_CHANNEL, THREADS_SINCE_CHANNEL, unsealedLabel, USAGE_CHANNEL,
  type Channel, type Keypair, type MeshSync, type Peers, type Pubkey,
} from '@patisserie/core'

import { sleep } from './platform'

export type ChannelRouterDeps = {
  me: Keypair
  /** Our spawner, the one peer whose word we take on who a forwarded channel is from */
  parent?: Pubkey
  mesh: MeshSync
  peers: Peers
  /** A private identity can only be vouched for by its own authenticated server */
  owner?: (node: Pubkey) => Pubkey | undefined
  openPrivate?: (origin: Pubkey, target: Pubkey, label: string) => Promise<Channel>
  serve: {
    control: (channel: Channel, origin: Pubkey) => void
    /** A thread's stream: ours, or (a server's) one of its children's. `origin`: who asks */
    events: (channel: Channel, threadId: string, origin: Pubkey) => void
    /** The thread list, live */
    threads: (channel: Channel) => void
    threadsSince?: (channel: Channel) => void
    /** What's used, live */
    usage?: (channel: Channel) => void
    /** A child of ours reporting its threads */
    childThreads: (channel: Channel, child: Pubkey) => void
    ssh?: (channel: Channel) => void
  }
  /**
   * Before a channel that asks `target` to act (its `control` channel) is passed on: start it if it's
   * a suspended child of ours. True when it was, so the connection gets a second try while it boots
   */
  wake?: (target: Pubkey) => Promise<boolean>
}

/**
 * Decides what happens to every channel a peer opens: serve it, forward it, or close it.
 * `from` is the peer the channel arrived from; who it's really from (its origin) can differ when
 * it was relayed, and is only believed with proof: a parent's word, or a sealed channel's handshake
 */
export function createChannelRouter({ me, parent, mesh, peers, serve, wake, owner, openPrivate }: ChannelRouterDeps) {
  const accept = (channel: Channel, origin: Pubkey, label: string) => {
    const view = mesh.view
    if (label === 'control') return serve.control(channel, origin)
    if (label.startsWith('events:') && view.isAdmin(origin)) return serve.events(channel, label.slice('events:'.length), origin)
    if (label === THREADS_CHANNEL && view.isAdmin(origin)) return serve.threads(channel)
    if (label === THREADS_SINCE_CHANNEL && serve.threadsSince && view.isAdmin(origin)) return serve.threadsSince(channel)
    if (label === USAGE_CHANNEL && serve.usage && view.isAdmin(origin)) return serve.usage(channel)
    if (label === CHILD_THREADS_CHANNEL && view.nodes.get(origin)?.parent === me.pubkey) return serve.childThreads(channel, origin)
    if (label.startsWith('ssh:') && serve.ssh && view.linked(origin, me.pubkey)) return serve.ssh(channel)
    channel.close()
  }

  /**
   * Pass a channel on to `target`, over a direct connection: the route was planned by whoever opened
   * it (relay.ts), and the rest of it is in `label`. `proven`: we know the origin is who it says (it's
   * the peer we got the channel from, or our parent vouches). If we don't, only a channel sealed for
   * its last node goes on, so that node checks the origin itself: we never vouch for one we can't
   * check, as a child takes its parent's word
   */
  const forward = async (channel: Channel, origin: Pubkey, proven: boolean, target: Pubkey, label: string) => {
    const view = mesh.view
    // Only between members, so a node is never an open proxy
    if (!view.isMember(origin) || !view.isMember(target) || target === me.pubkey) return channel.close()
    if (owner?.(origin) || owner?.(target)) {
      if (!proven || !openPrivate || (label !== 'control' && !label.startsWith('ssh:'))) return channel.close()
      if (label.startsWith('ssh:') && !view.linked(origin, target)) return channel.close()
      try {
        pipe(channel, await openPrivate(origin, target, label))
      } catch {
        channel.close()
      }
      return
    }
    const { sealed, hops } = routeAhead(label)
    if ((!proven && !sealed) || hops > MAX_HOPS) return channel.close()
    try {
      const woken = innermostLabel(label) === 'control' && wake ? await wake(target) : false
      const peer = await peers.connect(target).catch(async (error: unknown) => {
        if (!woken) throw error
        await sleep(WAKE_RETRY_DELAY_MS)
        return peers.connect(target)
      })
      pipe(channel, await peer.open(forwardedLabel(origin, label)))
    } catch {
      channel.close()
    }
  }

  /** A channel relayed to us sealed: once its origin proves who it is, it's as good as a direct one from it */
  const unseal = async (channel: Channel, origin: Pubkey, label: string) => {
    if (!mesh.view.isMember(origin)) return channel.close()
    try {
      route(await secureResponder(channel, { me, peer: origin, label }), origin)
    } catch {
      // The handshake closed it
    }
  }

  const route = (channel: Channel, from: Pubkey): void => {
    const routed = parseRoutedLabel(channel.label)
    if (!routed) return accept(channel, from, channel.label)
    // Asked by the peer itself
    if (routed.route === 'relay') return void forward(channel, from, true, routed.pubkey, routed.label)

    // Passed to us for someone else: `from:<origin>:<label>`
    const { pubkey: origin, label } = routed
    const sealed = unsealedLabel(label)
    if (sealed !== null) return void unseal(channel, origin, sealed)
    const onward = parseRoutedLabel(label)
    if (owner?.(origin) === from && mesh.view.isMember(origin)) {
      if (onward?.route === 'relay' && owner?.(onward.pubkey) === me.pubkey) {
        return void forward(channel, origin, true, onward.pubkey, onward.label)
      }
      if (!onward && (label === 'control' || label.startsWith('ssh:'))) return accept(channel, origin, label)
      return channel.close()
    }
    if (onward?.route === 'relay') return void forward(channel, origin, from === parent, onward.pubkey, onward.label)
    if (from === parent) return accept(channel, origin, label)
    channel.close()
  }
  return route
}

/** A woken child is booting: after a first failed connection, wait this long and try once more */
const WAKE_RETRY_DELAY_MS = 2_000

/** The label a route ends in, past its hops and seal: what the last node is asked for */
function innermostLabel(label: string): string {
  for (let next = parseRoutedLabel(label); next; next = parseRoutedLabel(label)) label = next.label
  return unsealedLabel(label) ?? label
}

/** What's left of a route: how many more hops, and whether it ends sealed for its last node */
function routeAhead(label: string): { hops: number; sealed: boolean } {
  let hops = 1
  for (let next = parseRoutedLabel(label); next?.route === 'relay'; next = parseRoutedLabel(label)) {
    hops++
    label = next.label
  }
  return { hops, sealed: unsealedLabel(label) !== null }
}
