import { parsePubkey, RpcClient, type Api, type MeshSync, type NodeRecord, type Pubkey } from '@patisserie/core'

import type { Directory } from './directory'
import { hostAlias } from './ssh'

export type LinksDeps = {
  me: Pubkey
  /** Our spawner, who can grant links within its own */
  parent?: Pubkey
  mesh: MeshSync
  directory?: Directory
  privateChild?: boolean
  /** An RPC client on another node's control channel */
  rpc: (node: Pubkey) => Promise<RpcClient<Api>>
}

/**
 * Asking for SSH links. An agent asks its own meshd; a spawned child asks its spawner, which links it
 * at once if the target is within the spawner's own links. Anything else becomes a request in the
 * mesh for an admin to answer.
 */
export class Links {
  private readonly deps: LinksDeps

  public constructor(deps: LinksDeps) {
    this.deps = deps
  }

  /** Our agent wants to reach `target`: a node's name, or its key */
  public async request(target: string, reason: string): Promise<string> {
    const { me, parent, mesh } = this.deps
    const node = this.resolve(target)
    const host = `${hostAlias(node)}.mesh`
    if (mesh.view.linked(me, node.subject)) return `You can already reach ${node.name}: \`ssh ${host}\`.`

    if (parent && (await this.askParent(node.subject, reason)) === 'linked') {
      return `Linked to ${node.name}. In a few seconds you can reach it with \`ssh ${host}\` (the .mesh name, not ${node.name}).`
    }
    if (this.deps.privateChild || this.deps.directory?.owner(node.subject)) throw new Error('This thread can only request access within its server’s links. Ask an admin to link the servers.')
    await mesh.publish({ type: 'link-request', from: me, to: node.subject, reason })
    return [
      `Asked for access to ${node.name}; the user needs to approve it in the app. It isn't reachable until then.`,
      `Once approved, reach it with \`ssh ${host}\` (the .mesh name, not ${node.name}); run \`meshd request-link ${node.name}\` again to check.`,
    ].join(' ')
  }

  /** A child of ours wants to reach `target`. Granted only within the links we hold ourselves */
  public async grant(child: Pubkey, target: Pubkey): Promise<{ status: 'linked' | 'pending' }> {
    const { me, mesh } = this.deps
    const view = mesh.view
    if (view.nodes.get(child)?.parent !== me) return { status: 'pending' }
    const directory = this.deps.directory
    if (directory?.owns(child)) return { status: directory.grant(child, target) ? 'linked' : 'pending' }
    if (directory?.owner(target)) return { status: 'pending' }
    const ours = target === me || view.nodes.get(target)?.parent === me || view.linked(me, target)
    if (!ours) return { status: 'pending' }
    await mesh.publish({ type: 'link', from: child, to: target, expires: view.nodes.get(child)?.expires })
    return { status: 'linked' }
  }

  private async askParent(target: Pubkey, reason: string): Promise<'linked' | 'pending'> {
    const client = await this.deps.rpc(this.deps.parent!)
    try {
      return (await client.call('link.request', { target, reason })).status
    } finally {
      client.close()
    }
  }

  private resolve(target: string): NodeRecord {
    const nodes = [...this.deps.mesh.view.nodes.values()].filter((node) => node.subject !== this.deps.me)
    const byKey = (() => {
      try {
        return nodes.find((node) => node.subject === parsePubkey(target))
      } catch {
        return undefined
      }
    })()
    if (byKey) return byKey

    const wanted = simplify(target.replace(/\.mesh$/, ''))
    const matches = nodes.filter((node) => simplify(node.name) === wanted)
    if (matches.length === 1) return matches[0]!
    const names = nodes.map((node) => node.name).join(', ') || 'none'
    throw new Error(matches.length === 0
      ? `No node called ${target}. Nodes in the mesh: ${names}.`
      : `More than one node is called ${target}; use its key instead.`)
  }
}

const simplify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '')
