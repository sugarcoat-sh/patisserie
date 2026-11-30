import { CHILD_THREADS_CHANNEL, forwardedLabel, parseRoutedLabel, pipe, THREADS_CHANNEL, type Channel, type MeshSync, type Peers, type Pubkey } from '@patisserie/core'

export type ChannelRouterDeps = {
  me: Pubkey
  /** Our spawner, the one peer whose word we take on who a forwarded channel is from */
  parent?: Pubkey
  mesh: MeshSync
  peers: Peers
  serve: {
    control: (channel: Channel, origin: Pubkey) => void
    events: (channel: Channel, threadId: string) => void
    /** The thread list, live */
    threads: (channel: Channel) => void
    /** A child of ours reporting its threads */
    childThreads: (channel: Channel, child: Pubkey) => void
    ssh?: (channel: Channel) => void
  }
}

/** Decides what happens to every channel a peer opens: serve it, forward it, or close it */
export function createChannelRouter({ me, parent, mesh, peers, serve }: ChannelRouterDeps) {
  /** `origin` is whoever is really on the other end: the opener, or whoever our parent forwarded for */
  const accept = (channel: Channel, origin: Pubkey, label: string) => {
    const view = mesh.view
    if (label === 'control') return serve.control(channel, origin)
    if (label.startsWith('events:') && view.isAdmin(origin)) return serve.events(channel, label.slice('events:'.length))
    if (label === THREADS_CHANNEL && view.isAdmin(origin)) return serve.threads(channel)
    if (label === CHILD_THREADS_CHANNEL && view.nodes.get(origin)?.parent === me) return serve.childThreads(channel, origin)
    if (label.startsWith('ssh:') && serve.ssh && view.linked(origin, me)) return serve.ssh(channel)
    channel.close()
  }

  const forward = async (channel: Channel, from: Pubkey, target: Pubkey, label: string) => {
    // Only between members, so a node is never an open proxy
    if (!mesh.view.isMember(from) || !mesh.view.isMember(target)) return channel.close()
    try {
      pipe(channel, await peers.open(target, forwardedLabel(from, label)))
    } catch {
      channel.close()
    }
  }

  return (channel: Channel, from: Pubkey): void => {
    const routed = parseRoutedLabel(channel.label)
    if (!routed) return accept(channel, from, channel.label)
    if (routed.route === 'relay') return void forward(channel, from, routed.pubkey, routed.label)
    if (from === parent) return accept(channel, routed.pubkey, routed.label)
    channel.close()
  }
}
