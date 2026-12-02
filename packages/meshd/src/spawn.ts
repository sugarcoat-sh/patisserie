import {
  generateKeypair, matchesScope, now, RpcError, toHex,
  type Api, type HarnessId, type Keypair, type MeshSync, type NewThread, type NodeRecord, type Pubkey, type RpcClient, type SpawnedChild,
} from '@patisserie/core'

import type { MeshdConfig } from './config'
import type { Credentials } from './credentials'
import { generateSshKey } from './identity'

/** What a container runtime needs to start a thread's container */
export type ChildSpec = {
  node: Pubkey
  threadId: string
  /** A folder on the host: mounted as the child's /workspace, or (unisolated) where it works */
  folder: string
  image?: string
  env: Record<string, string>
}

/**
 * Starts and stops a thread's child node: a container (Docker, Apple's containers) or a plain
 * process. A strategy behind an interface, so a warm pool later
 */
export interface ContainerRuntime {
  run(child: ChildSpec): Promise<void>
  /** Stop a child for good and remove it */
  stop(node: Pubkey): Promise<void>
  list(): Promise<SpawnedChild[]>
  /** Where the child sees its folder. Containers mount it at /workspace (the default) */
  workspaceFor?(folder: string): string
  /** Stop every child but keep it, to start again with `resumeAll` (the desktop app, on quit) */
  suspendAll?(): Promise<void>
  /** Start the children that aren't running */
  resumeAll?(): Promise<void>
}

export type SpawnerDeps = {
  me: Keypair
  config: MeshdConfig
  mesh: MeshSync
  credentials: Credentials
  runtime: ContainerRuntime
  /** What children run: the same harnesses as their spawner */
  harnesses: HarnessId[]
  /** An RPC client on a child, to pass it new credentials */
  rpc: (node: Pubkey) => Promise<RpcClient<Api>>
}

/** A week: children re-registered by a long-lived spawner never need it, and dead ones fall out */
const CHILD_LIFETIME_SECONDS = 7 * 24 * 60 * 60

/**
 * One container per thread. The spawner makes the child's keys, signs its birth certificate (its
 * node record) and links before the container exists, so the child comes up already trusted, and
 * hands it the first prompt so it starts working even if the client has gone.
 */
export class Spawner {
  private readonly deps: SpawnerDeps

  public constructor(deps: SpawnerDeps) {
    this.deps = deps
  }

  public async spawnThread(request: NewThread & { image?: string }): Promise<SpawnedChild> {
    const { me, config, mesh, credentials, runtime, harnesses } = this.deps
    const grant = mesh.view.spawners.get(me.pubkey)
    if (!grant) throw RpcError.forbidden('This node has no spawn grant. Allow it to start thread containers in Settings.')
    if (!matchesScope(request.cwd, grant.scope?.paths)) throw RpcError.forbidden(`${request.cwd} is outside this node’s spawn grant`)

    const child = generateKeypair()
    const name = `thread-${request.threadId.slice(0, 8)}`
    const sshKey = config.ssh ? await generateSshKey(name) : undefined
    const record: NodeRecord = {
      type: 'node',
      subject: child.pubkey,
      name,
      capabilities: [...harnesses.map((id) => `harness:${id}` as const), ...(sshKey ? ['ssh' as const] : [])],
      tags: config.tags.filter((tag) => matchesScope(tag, grant.scope?.tags)),
      sshKey: sshKey?.publicKey,
      parent: me.pubkey,
      expires: now() + CHILD_LIFETIME_SECONDS,
    }

    // Born trusted: the record and links exist before the container does
    await mesh.publish(record)
    await mesh.publish({ type: 'link', from: me.pubkey, to: child.pubkey })
    for (const target of mesh.view.targetsOf(me.pubkey)) {
      if (target.subject !== child.pubkey) await mesh.publish({ type: 'link', from: child.pubkey, to: target.subject })
    }

    await runtime.run({
      node: child.pubkey,
      threadId: request.threadId,
      folder: request.cwd,
      image: request.image,
      env: {
        ...credentials.env,
        MESHD_ACCOUNT: config.account,
        MESHD_RELAYS: config.relays.join(','),
        MESHD_STUN: config.stun.join(','),
        ...(config.harnesses ? { MESHD_HARNESSES: config.harnesses.join(',') } : {}),
        MESHD_NAME: name,
        MESHD_PARENT: me.pubkey,
        MESHD_NODE_KEY: toHex(child.secret),
        MESHD_MESH_KEY: mesh.meshKeys.map(toHex).join(','),
        MESHD_BOOT_THREAD: JSON.stringify({ ...request, cwd: runtime.workspaceFor?.(request.cwd) ?? '/workspace' }),
        ...(sshKey ? { MESHD_SSH: '1', MESHD_SSH_KEY: sshKey.privateKey } : { MESHD_SSH: '0' }),
      },
    })
    return { node: child.pubkey, threadId: request.threadId, state: 'starting' }
  }

  public list(): Promise<SpawnedChild[]> {
    return this.deps.runtime.list()
  }

  /** Children get credentials when they start; this hands running ones whatever was pushed since */
  public async shareCredentials(env: Record<string, string>): Promise<void> {
    const running = (await this.deps.runtime.list()).filter((child) => child.state !== 'exited')
    await Promise.all(running.map(async ({ node }) => {
      try {
        const rpc = await this.deps.rpc(node)
        await rpc.call('creds.push', { env }).finally(() => rpc.close())
      } catch (error) {
        console.warn(`Couldn’t pass credentials to ${node}: ${error instanceof Error ? error.message : error}`)
      }
    }))
  }

  /** Stop a child's container and revoke it, so it drops out of every peer's mesh */
  public async stop(node: Pubkey): Promise<void> {
    await this.deps.runtime.stop(node)
    // Needed only as long as its record lasts
    const expires = this.deps.mesh.view.nodes.get(node)?.expires
    await this.deps.mesh.publish({ type: 'revocation', subject: node, at: now(), ...(expires ? { expires } : {}) })
  }
}
