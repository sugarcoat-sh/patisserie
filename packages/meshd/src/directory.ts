import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  bindChild, matchesScope, MeshView, validChildBinding,
  type Channel, type Keypair, type MeshSync, type NodeRecord, type Peer, type Pubkey,
} from '@patisserie/core'

/** Local identities and explicit grants survive suspension and server restarts. Never a child secret. */
type Entry = { node: NodeRecord; proof: string; grants: Pubkey[] }
type Snapshot = { nodes: NodeRecord[]; admins: Pubkey[]; links: [Pubkey, Pubkey[]][] }

const DIRECTORY = 'private-children-v1'
export const PARENT_VIEW = 'parent-view-v1'

/** A private child's only authority is its authenticated parent. It needs public identities
 * for routed calls and SSH, but never the account's encrypted records or key ring. */
export function parentView(channel: Channel, mesh: MeshSync, parent: Pubkey, applied: () => Promise<void>): void {
  channel.onmessage = (data) => {
    try {
      const snapshot = JSON.parse(String(data)) as Snapshot
      const view = new MeshView(mesh.view.account)
      for (const node of snapshot.nodes) view.nodes.set(node.subject, node)
      if (!view.nodes.has(parent)) return channel.close()
      for (const subject of snapshot.admins) view.admins.set(subject, { type: 'delegation', role: 'admin', subject })
      for (const [from, targets] of snapshot.links) view.links.set(from, new Set(targets))
      mesh.view = view
      mesh.onchange?.(view)
      void applied().then(() => channel.send('ready')).catch(() => channel.close())
    } catch {
      channel.close()
    }
  }
}

function sender(channel: Channel) {
  let last = ''
  return (snapshot: unknown) => {
    const data = JSON.stringify(snapshot)
    if (last === data) return
    last = data
    void channel.send(data).catch(() => channel.close())
  }
}

/** Layer private identities over a fresh copy of the signed public view. Never feed them
 * back into MeshSync's event cache, relay repair, or a device's key rotation. */
export class Directory {
  private readonly path: string
  private readonly me: Pubkey
  private readonly local = new Map<Pubkey, Entry>()
  private readonly owners = new Map<Pubkey, Pubkey>()
  private readonly ready = new Map<Peer, Promise<void>>()
  private readonly remote = new Map<Pubkey, Entry[]>()
  private readonly feeds = new Map<Pubkey, ReturnType<typeof sender>>()
  private readonly incoming = new Map<Pubkey, Channel>()
  private readonly peers = new Map<Pubkey, Peer>()
  private base: MeshView
  private readonly update: (view: MeshView) => void

  public constructor(stateDir: string, me: Pubkey, base: MeshView, update: (view: MeshView) => void) {
    this.path = join(stateDir, 'private-children.json')
    this.base = base
    this.me = me
    this.update = update
    if (existsSync(this.path)) {
      for (const entry of JSON.parse(readFileSync(this.path, 'utf8')) as Entry[]) {
        if (entry.node.parent === me && validChildBinding(entry.node.subject, me, entry.proof)) this.local.set(entry.node.subject, entry)
      }
    }
  }

  public owner(node: Pubkey): Pubkey | undefined {
    if (this.owns(node)) return this.me
    return this.owners.get(node)
  }

  /** A newly woken child must have applied its permissions before the first forwarded call. */
  public async waitForView(peer: Peer): Promise<void> {
    const ready = this.ready.get(peer)
    if (!ready) throw new Error('No parent feed')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        ready,
        peer.closed.then(() => { throw new Error('Child disconnected') }),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('No child acknowledgement')), 10_000) }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Only a disconnected child that might be running needs a runtime check between sweeps. */
  public needsConnection(stopped: ReadonlySet<Pubkey>): boolean {
    for (const node of this.local.keys()) {
      if (!this.peers.has(node) && !stopped.has(node)) return true
    }
    return false
  }

  public owns(node: Pubkey): boolean {
    return this.local.has(node)
  }

  public add(node: NodeRecord, child: Keypair): void {
    this.local.set(node.subject, { node, proof: bindChild(child, this.me), grants: [] })
    this.save()
  }

  public remove(node: Pubkey): void {
    if (!this.local.delete(node)) return
    for (const entry of this.local.values()) entry.grants = entry.grants.filter((key) => key !== node)
    this.save()
  }

  public grant(child: Pubkey, target: Pubkey): boolean {
    const entry = this.local.get(child)
    if (!entry || child === target) return false
    const sibling = this.local.has(target)
    const owner = this.owners.get(target)
    const remote = owner && this.mutual(owner)
    if (target !== this.me && !sibling && !remote && !this.base.linked(this.me, target)) return false
    if (!entry.grants.includes(target)) {
      entry.grants.push(target)
      this.save()
    }
    return true
  }

  private save(): void {
    writeFileSync(this.path + '.tmp', JSON.stringify([...this.local.values()]), { mode: 0o600 })
    renameSync(this.path + '.tmp', this.path)
    this.refresh()
  }

  private mutual(server: Pubkey): boolean {
    return this.base.linked(this.me, server) && this.base.linked(server, this.me)
  }

  private linked(server: Pubkey): boolean {
    return this.base.nodes.has(server) && !this.base.nodes.get(server)?.parent && (this.base.linked(this.me, server) || this.base.linked(server, this.me))
  }

  public connected(peer: Peer): void {
    const key = peer.pubkey
    this.feeds.delete(key)
    this.peers.set(key, peer)
    void peer.closed.then(() => {
      this.ready.delete(peer)
      if (this.peers.get(key) !== peer) return
      this.peers.delete(key)
      this.feeds.delete(key)
    })
    this.startFeed(peer)
  }

  private startFeed(peer: Peer): void {
    const key = peer.pubkey
    const local = this.owns(key)
    if (this.feeds.has(key) || (!local && !this.linked(key))) return
    this.feeds.set(key, () => {})
    let acknowledge: () => void = () => {}
    if (local) this.ready.set(peer, new Promise((resolve) => { acknowledge = resolve }))
    void peer.open(local ? PARENT_VIEW : DIRECTORY).then((channel) => {
      if (this.peers.get(key) !== peer) return channel.close()
      if (local) channel.onmessage = (data) => { if (data === 'ready') acknowledge() }
      void channel.closed.then(() => {
        if (this.peers.get(key) !== peer) return
        this.feeds.delete(key)
        if (local) peer.close()
      })
      this.feeds.set(key, sender(channel))
      this.refresh()
    }).catch(() => this.feeds.delete(key))
  }

  /** Only an authenticated, linked server may announce its own children. */
  public receive(channel: Channel, server: Pubkey): boolean {
    if (channel.label !== DIRECTORY) return false
    if (!this.linked(server) || !this.base.spawners.has(server)) {
      channel.close()
      return true
    }
    this.incoming.get(server)?.close()
    this.incoming.set(server, channel)
    channel.onmessage = (data) => {
      if (this.incoming.get(server) !== channel) return
      try {
        const entries = JSON.parse(String(data)) as Entry[]
        for (const { node, proof, grants } of entries) {
          if (!/^[a-f0-9]{64}$/.test(node.subject) || node.parent !== server || node.type !== 'node' || !validChildBinding(node.subject, server, proof)
            || !Array.isArray(node.capabilities) || !Array.isArray(node.tags) || !node.tags.every((tag) => typeof tag === 'string') || !Array.isArray(grants)
            || typeof node.name !== 'string' || (node.sshKey !== undefined && (typeof node.sshKey !== 'string' || !/^ssh-ed25519 [A-Za-z0-9+/=]+( [^\r\n]*)?$/.test(node.sshKey)))) throw new Error('Invalid directory')
        }
        this.remote.set(server, entries)
        this.refresh()
      } catch {
        channel.close()
      }
    }
    void channel.closed.then(() => {
      if (this.incoming.get(server) !== channel) return
      this.incoming.delete(server)
      this.remote.delete(server)
      this.refresh()
    })
    return true
  }

  public refresh(base = this.base): void {
    this.base = base
    this.owners.clear()
    const view = Object.assign(new MeshView(base.account), base, {
      nodes: new Map(base.nodes),
      privateNodes: new Set<Pubkey>(),
      links: new Map([...base.links].map(([from, targets]) => [from, new Set(targets)])),
    })
    const link = (from: Pubkey, to: Pubkey) => {
      if (view.nodes.has(from) && view.nodes.has(to)) view.links.set(from, (view.links.get(from) ?? new Set()).add(to))
    }
    const local = [...this.local.values()]
    const add = (server: Pubkey, entries: Entry[]) => {
      const grant = base.spawners.get(server)
      if (!grant || !base.nodes.has(server)) return
      for (const { node } of entries) {
        if (base.isMember(node.subject) || base.revoked.has(node.subject) || !node.tags.every((tag) => matchesScope(tag, grant.scope?.tags))) continue
        view.nodes.set(node.subject, node)
        view.privateNodes.add(node.subject)
        this.owners.set(node.subject, server)
        link(server, node.subject)
      }
    }
    add(this.me, local)
    for (const [server, entries] of this.remote) {
      if (this.linked(server)) add(server, entries)
    }
    for (const { node, grants } of local) {
      if (view.nodes.get(node.subject) !== node) continue
      for (const target of base.targetsOf(this.me)) if (!target.parent) link(node.subject, target.subject)
      for (const target of grants) {
        const owner = view.nodes.get(target)?.parent
        if (target === this.me || this.owns(target) || (owner && this.mutual(owner))) link(node.subject, target)
      }
    }
    for (const [server, entries] of this.remote) {
      if (!base.linked(server, this.me)) continue
      for (const { node, grants } of entries) {
        if (view.nodes.get(node.subject) !== node) continue
        link(node.subject, this.me)
        if (this.mutual(server)) for (const target of grants) if (this.owns(target)) link(node.subject, target)
      }
    }
    this.update(view)
    for (const peer of this.peers.values()) this.startFeed(peer)
    for (const [key, send] of this.feeds) {
      if (this.owns(key)) {
        const links = [...view.links].map(([from, targets]): [Pubkey, Pubkey[]] =>
          [from, from === key ? [...targets] : targets.has(key) ? [key] : []]).filter(([, targets]) => targets.length)
        send({ nodes: [...view.nodes.values()], admins: [...view.admins.keys()], links } satisfies Snapshot)
      } else {
        send(this.linked(key) ? local.filter(({ node }) => view.nodes.get(node.subject) === node).map(({ node, proof, grants }) => ({
          node, proof, grants: grants.filter((target) => view.nodes.get(target)?.parent === key),
        })) : [])
      }
    }
  }
}
