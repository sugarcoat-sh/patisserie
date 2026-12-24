import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  forFolder, generateKeypair, matchesScope, now, RpcError, toHex,
  type AgentSetup, type Api, type BootThread, type HarnessId, type Keypair, type MeshSync, type NewThread, type NodeRecord, type Pubkey, type RpcClient, type SpawnedChild, type RestoredThread, type ThreadMeta,
} from '@patisserie/core'

import type { Directory } from './directory'
import type { MeshdConfig } from './config'
import type { Credentials } from './credentials'
import { generateSshKey } from './identity'

/** A first thread bigger than this goes to the child by RPC instead of in its environment (Linux: 128 KiB a variable) */
export const BOOT_ENV_LIMIT = 64 * 1024

/** What a container runtime needs to start a thread's container */
export type ChildSpec = {
  node: Pubkey
  threadId: string
  /**
   * A folder on the host: mounted as the child's /workspace, or (unisolated) where it works. Absent
   * for a thread with no folder of the user's (`scratch`): a container's /workspace is then its own
   * and starts empty, and a child that isn't in one makes a folder for it in its own state
   */
  folder?: string
  image?: string
  env: Record<string, string>
}

/**
 * Starts and stops a thread's child node: a container (Docker, Apple's containers) or a plain
 * process. A strategy behind an interface, so a warm pool later
 */
export interface ContainerRuntime {
  /**
   * Its children run in containers of their own, each with its own home folder (Docker, Apple's), so
   * they get the vault's home files. Not the host runtime: its children run as the user, at home
   */
  readonly isolated?: boolean
  /** Whether the selected image accepts private signaling. Older runtimes keep the mesh path. */
  privateChildren?(image?: string): Promise<boolean>
  /** Exchange a sealed WebRTC offer with a running child through the runtime */
  exchange?(node: Pubkey, offer: string): Promise<string>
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
  /** Stop one child but keep it (its thread is idle), to start again with `resume` */
  suspend?(node: Pubkey): Promise<void>
  /** Start a suspended child again */
  resume?(node: Pubkey): Promise<void>
  /** Have an image ready to run threads in (pulled, or built), ahead of an update that will use it */
  prepareImage?(image: string): Promise<void>
  /** Remove the thread images earlier releases left behind, but for the last, and any still in use. Gives back their names */
  forgetOldImages?(): Promise<string[]>
  /** Cut its children's logs, where it keeps them itself, to their last part. Gives back how many bytes that freed */
  trimLogs?(): number
  /**
   * The folder on this node that every child has at `childPath` (a volume shared with them all), if
   * there is one this node can reach: what's written there reaches its threads, such as a harness's
   * sign-in
   */
  sharedFolder?(childPath: string): Promise<string | undefined>
}

export type SpawnerDeps = {
  me: Keypair
  config: MeshdConfig
  mesh: MeshSync
  /** Private children registered on this server only */
  directory?: Directory
  /** Establish a local connection when a child is started by the runtime */
  connect?: (node: Pubkey) => Promise<unknown>
  credentials: Credentials
  runtime: ContainerRuntime
  /** What children run: the same harnesses as their spawner */
  harnesses: HarnessId[]
  /** Where children have the Antigravity CLI's folder their spawner shares with them, if it does */
  antigravityDir?: string
  /** An RPC client on a child, to pass it new credentials */
  rpc: (node: Pubkey) => Promise<RpcClient<Api>>
  /** What a child last reported of its threads (see ThreadFeed); empty until it has */
  threadsOf?: (node: Pubkey) => ThreadMeta[]
  /** Whether a child's thread was deleted, so a container left over from it can go */
  wasDeleted?: (threadId: string) => boolean
  /** The child a thread is on, once its container was started */
  nodeOf?: (threadId: string) => Pubkey | undefined
  /** A child whose threads have all been idle this long is suspended until it's needed. 0: never */
  idleMs?: number
  /**
   * A thread's container was started: from now on its server lists the thread, whether or not the
   * child ever reports in. `thread.cwd` is its folder as the child sees it; `folder`, the server's
   * (none for a scratch thread)
   */
  onspawned?: (node: Pubkey, thread: NewThread, folder: string | undefined) => void
  /** A child was removed for good: whatever was kept of its threads goes too */
  onremoved?: (node: Pubkey) => void
}

/**
 * Of the secrets, home files, MCP servers or skills limited to folders, those a child gets: by its host folder, or for a
 * scratch thread (no folder of the user's) only those for every thread. A child whose folder isn't
 * known gets none
 */
const forChild = <T extends { folders?: string[] }>(items: T[], child: SpawnedChild): T[] =>
  (child.scratch ? forFolder(items, undefined) : child.folder ? forFolder(items, child.folder) : [])

/** What the vault has for agents, as a child gets it: each part it's given, less what's for other folders */
const setupFor = ({ secrets, files, mcpServers, skills }: AgentSetup, child: SpawnedChild): AgentSetup => ({
  ...(secrets ? { secrets: forChild(secrets, child) } : {}),
  ...(files ? { files: forChild(files, child) } : {}),
  ...(mcpServers ? { mcpServers: forChild(mcpServers, child) } : {}),
  ...(skills ? { skills: forChild(skills, child) } : {}),
})

/** A week: children re-registered by a long-lived spawner never need it, and dead ones fall out */
/**
 * The thread's folder is the host's, owned by the user there, while everything in the container runs
 * as someone else (root): git refuses a repository it doesn't own ("dubious ownership"), so neither
 * checkpoints nor the agent's own git would work. The container is the sandbox, and the folder is
 * the one the thread was given: trust it. In the environment, not the image, so any image gets it
 */
const TRUST_THE_FOLDER = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' }

const CHILD_LIFETIME_SECONDS = 7 * 24 * 60 * 60
/** A child's record is renewed once it has less than this left */
const RENEW_BEFORE_SECONDS = 2 * 24 * 60 * 60
/** How long a deleted thread's container has to wake and let go of its snapshots before it's removed */
const FORGET_TIMEOUT_MS = 60_000
/** How often children are looked over: idle ones suspended, records renewed, revoked ones removed */
const SWEEP_INTERVAL_MS = 60_000

/**
 * One container per thread. The spawner makes the child's keys, signs its birth certificate (its
 * node record) and links before the container exists, so the child comes up already trusted, and
 * hands it the first prompt so it starts working even if the client has gone.
 */
export class Spawner {
  private readonly deps: SpawnerDeps
  /** When each child was last started again, so it isn't suspended before its threads report in */
  private readonly wokenAt = new Map<Pubkey, number>()
  private readonly waking = new Map<Pubkey, Promise<boolean>>()
  /** New threads whose containers are being started, by thread */
  private readonly starting = new Map<string, Promise<SpawnedChild>>()
  /** Children being removed with their deleted thread (see `discard`) */
  private readonly discarding = new Set<Pubkey>()
  /** A hint for reconnects only. The minute sweep still sees restarts outside us. */
  private readonly stopped = new Set<Pubkey>()
  private reconnecting?: ReturnType<typeof setInterval>
  private sweeping: ReturnType<typeof setInterval> | null = null

  public constructor(deps: SpawnerDeps) {
    this.deps = deps
  }

  /** An older image needs individual links in both directions. Remember that on its node
   * record so future siblings publish explicit links to it from the start. */
  public async legacyLinks(child: Pubkey): Promise<void> {
    const { me, mesh } = this.deps
    const view = mesh.view
    const node = view.nodes.get(child)
    if (node?.parent !== me.pubkey || !node.siblingLinks) return
    for (const source of view.nodes.values()) {
      if (source.parent !== me.pubkey) continue
      for (const to of source.siblingLinks ?? []) {
        if ((source.subject === child || to === child) && view.linked(source.subject, to)) {
          await mesh.publish({ type: 'link', from: source.subject, to, expires: source.expires })
        }
      }
    }
    await mesh.publish({ ...node, siblingLinks: undefined })
  }

  /** Look over the children now and then: see `sweep` */
  public start(): void {
    if (this.deps.directory && this.deps.runtime.exchange) {
      // A runtime can restart a child without telling us, including after a server update.
      const reconnect = async () => {
        const { mesh, directory, connect, runtime } = this.deps
        if (!directory || !connect || !mesh.view.spawners.has(this.deps.me.pubkey)) return
        if (!directory.needsConnection(this.stopped)) return
        for (const child of await runtime.list()) {
          if (directory.owns(child.node) && child.state !== 'exited' && this.isChild(child.node)) void connect(child.node).catch(() => {})
        }
      }
      this.reconnecting ??= setInterval(() => void reconnect().catch(() => {}), 10_000)
    }
    this.sweeping ??= setInterval(() => void this.sweep().catch((error: Error) => console.warn(`Couldn’t look over the thread containers: ${error.message}`)), SWEEP_INTERVAL_MS)
  }

  public stopSweeping(): void {
    clearInterval(this.reconnecting)
    this.reconnecting = undefined
    if (this.sweeping) clearInterval(this.sweeping)
    this.sweeping = null
  }

  /**
   * Keep the children tidy, ours only:
   *  - A child revoked (its thread removed from another device, say) has its container removed
   *  - A running child whose threads are all archived, or all idle for `idleMs`, is suspended: its
   *    container stops but stays, and starts again the next time something asks it to act (`wake`).
   *    A thread whose agent left something running in the background (a monitor, say) isn't idle:
   *    that may start a turn of its own, and suspending the container would stop it. Nor is one its
   *    node plans to compact (`compaction.plannedAt`) before its cache runs out
   *  - A child whose record will lapse soon is re-registered, so a long-lived thread stays a member
   */
  public async sweep(): Promise<void> {
    const { me, mesh, runtime, threadsOf, idleMs = 0 } = this.deps
    const view = mesh.view
    // Until we see ourselves, the mesh isn't loaded (or we aren't adopted): absence means nothing yet
    if (!view.nodes.has(me.pubkey)) return
    const children = await runtime.list()
    this.stopped.clear()
    for (const child of children) {
      if (child.state === 'exited') this.stopped.add(child.node)
    }
    for (const child of children) {
      // Its thread was deleted, and we stopped before its container was gone
      if (this.deps.wasDeleted?.(child.threadId) && !threadsOf?.(child.node).length && !this.discarding.has(child.node)) {
        console.log(`Removing the container of deleted thread ${child.threadId}`)
        await this.stop(child.node).catch((error: Error) => console.warn(`Couldn’t remove it: ${error.message}`))
        continue
      }
      const record = view.nodes.get(child.node)
      // Loss of a grant or an incomplete public view must never delete a private container.
      if (!record && this.deps.directory?.owns(child.node)) continue
      // Another server on the same Docker daemon lists its containers too, unless each labels its own
      // (MESHD_RUNTIME_OWNER). One we can't place in the mesh is removed only if it's ours: we keep its
      // threads. Otherwise a server whose view of the mesh is behind would remove every other
      // server's containers, threads working and all
      if (record ? record.parent !== me.pubkey : !threadsOf?.(child.node).length) continue
      if (!record) {
        console.log(`Removing the container of thread ${child.threadId}: its node is no longer in the mesh`)
        await runtime.stop(child.node).then(() => this.removed(child.node)).catch((error: Error) => console.warn(`Couldn’t remove it: ${error.message}`))
        continue
      }
      if (record.expires !== undefined && record.expires - now() < RENEW_BEFORE_SECONDS) {
        const expires = now() + CHILD_LIFETIME_SECONDS
        for (const link of view.expiringLinks) {
          if (link.signer !== me.pubkey) continue
          const owner = link.record.from === me.pubkey ? link.record.to : link.record.from
          if (owner === child.node) await mesh.publish({ ...link.record, expires })
        }
        await mesh.publish({ ...record, expires })
      }
      if (child.state !== 'running' || !runtime.suspend) continue
      const threads = threadsOf?.(child.node) ?? []
      // Nor one its node will compact before the cache runs out: suspended, it wouldn't
      const busy = (thread: ThreadMeta) => thread.activity !== 'idle' || Boolean(thread.background?.length) || (thread.compaction?.plannedAt ?? 0) > Date.now()
      if (threads.length === 0 || threads.some((thread) => !thread.archived && busy(thread))) continue
      const lastActive = Math.max(this.wokenAt.get(child.node) ?? 0, ...threads.map((thread) => thread.updatedAt))
      const archived = threads.every((thread) => thread.archived)
      if (archived || (idleMs > 0 && Date.now() - lastActive > idleMs)) {
        console.log(`Suspending the container of thread ${child.threadId}: ${archived ? 'archived' : 'idle'}`)
        try {
          await runtime.suspend(child.node)
          this.stopped.add(child.node)
        } catch (error) {
          console.warn(`Couldn’t suspend it: ${error instanceof Error ? error.message : error}`)
        }
      }
    }
  }

  /**
   * Start a suspended child of ours again, before a connection that asks it to act is passed on.
   * True when it was suspended: it's booting, so the connection may need a second try
   */
  public wake(node: Pubkey): Promise<boolean> {
    const { me, mesh, runtime } = this.deps
    if (!runtime.resume || mesh.view.nodes.get(node)?.parent !== me.pubkey) return Promise.resolve(false)
    let waking = this.waking.get(node)
    if (!waking) {
      waking = (async () => {
        const child = (await runtime.list()).find((candidate) => candidate.node === node)
        this.stopped.delete(node)
        if (child?.state !== 'exited') return false
        console.log(`Waking the container of thread ${child.threadId}`)
        this.wokenAt.set(node, Date.now())
        await runtime.resume!(node)
        return true
      })().finally(() => this.waking.delete(node))
      this.waking.set(node, waking)
    }
    return waking
  }

  /**
   * Whether a child of ours has no container any more (removed outside us, say), so nothing can wake
   * it: its threads can only be taken up in a new one (see Recovery). Not when the runtime can't say
   */
  public async lost(node: Pubkey): Promise<boolean> {
    const children = await this.deps.runtime.list().catch(() => undefined)
    return children !== undefined && !children.some((child) => child.node === node)
  }

  /**
   * `spawn.thread`: start a new thread in a container of its own, once. Asked for again (the app's
   * connection dropped before it was told, which can be minutes when an image has to be fetched), it's the
   * same container
   */
  public startThread(request: NewThread & { image?: string }): Promise<SpawnedChild> {
    const { threadId } = request
    let starting = this.starting.get(threadId)
    if (!starting) {
      starting = (async () => {
        if (this.deps.wasDeleted?.(threadId)) throw RpcError.invalid('That thread was deleted')
        const node = this.deps.nodeOf?.(threadId)
        return node ? await this.childOf(node) ?? { node, threadId, state: 'exited' as const } : await this.spawnThread(request)
      })().finally(() => this.starting.delete(threadId))
      this.starting.set(threadId, starting)
    }
    return starting
  }

  /**
   * Start a thread in a container of its own. With `restore`, the thread is one taken up from a lost
   * container: the child asks for it (history and all) rather than starting it new. `beforeRun` hears
   * the child's key before its container starts, so what it says as it comes up finds it expected
   */
  public async spawnThread(request: NewThread & { image?: string }, { restore, beforeRun }: { restore?: RestoredThread; beforeRun?: (node: Pubkey) => void } = {}): Promise<SpawnedChild> {
    const { me, config, mesh, credentials, runtime, harnesses } = this.deps
    const grant = mesh.view.spawners.get(me.pubkey)
    if (!grant) throw RpcError.forbidden('This node has no spawn grant. Allow it to start thread containers in Settings.')
    // A scratch thread is given no host folder, so a grant limited to some has nothing to limit
    const folder = request.scratch ? undefined : request.cwd
    if (folder !== undefined && !matchesScope(folder, grant.scope?.paths)) throw RpcError.forbidden(`${folder} is outside this node’s spawn grant`)

    const directory = this.deps.directory && runtime.exchange && await runtime.privateChildren?.(request.image)
      ? this.deps.directory : undefined
    // Preparing an image can take minutes. Check the signed scope again before registering anything.
    const current = mesh.view.spawners.get(me.pubkey)
    if (!current || (folder !== undefined && !matchesScope(folder, current.scope?.paths))) throw RpcError.forbidden('The spawn grant changed')
    const child = generateKeypair()
    const name = `thread-${request.threadId.slice(0, 8)}`
    const sshKey = config.ssh ? await generateSshKey(name) : undefined
    const targets = directory ? [] : mesh.view.targetsOf(me.pubkey).filter((target) => !this.deps.directory?.owns(target.subject))
    const siblings = new Set(targets.filter((target) => target.parent === me.pubkey && target.siblingLinks).map((target) => target.subject))
    const expires = now() + CHILD_LIFETIME_SECONDS
    const record: NodeRecord = {
      type: 'node',
      subject: child.pubkey,
      name,
      capabilities: [...harnesses.map((id) => `harness:${id}` as const), ...(sshKey ? ['ssh' as const] : [])],
      tags: config.tags.filter((tag) => matchesScope(tag, current.scope?.tags)),
      sshKey: sshKey?.publicKey,
      parent: me.pubkey,
      ...(directory ? {} : { expires, siblingLinks: [...siblings] }),
    }

    // Born trusted: the record and links exist before the container does
    if (!directory) {
      await mesh.publish(record)
      await mesh.publish({ type: 'link', from: me.pubkey, to: child.pubkey, expires })
      for (const target of targets) {
        if (!siblings.has(target.subject)) await mesh.publish({ type: 'link', from: child.pubkey, to: target.subject, expires })
      }
    }

    // The first thread, as the child runs it: in its folder as it sees it. A scratch thread in a
    // container works in its /workspace, which has nothing mounted on it (and is where an image from
    // before scratch threads works too); one not in a container is left to the child to place
    const { image, ...first } = request
    const thread: BootThread = folder === undefined
      ? { ...first, cwd: runtime.workspaceFor ? '' : '/workspace', scratch: true }
      : { ...first, cwd: runtime.workspaceFor?.(folder) ?? '/workspace' }
    const spec: ChildSpec = {
      node: child.pubkey,
      threadId: request.threadId,
      folder,
      image,
      env: {
        ...Object.fromEntries(Object.entries(credentials.env).filter(([name]) =>
          !['MESHD_PRIVATE_CHILD', 'MESHD_RELAYS', 'MESHD_MESH_KEY', 'MESHD_PARENT_FEED', 'MESHD_STUN'].includes(name))),
        ...TRUST_THE_FOLDER,
        MESHD_ACCOUNT: config.account,
        ...(directory ? { MESHD_PRIVATE_CHILD: '1' } : {
          MESHD_RELAYS: config.relays.join(','),
          MESHD_STUN: config.stun.join(','),
          MESHD_MESH_KEY: mesh.meshKeys.map(toHex).join(','),
          MESHD_PARENT_FEED: '1',
        }),
        ...(config.harnesses ? { MESHD_HARNESSES: config.harnesses.join(',') } : {}),
        ...(this.deps.antigravityDir ? { MESHD_ANTIGRAVITY_DIR: this.deps.antigravityDir } : {}),
        MESHD_NAME: name,
        MESHD_PARENT: me.pubkey,
        ...(runtime.isolated ? { MESHD_ISOLATED: '1' } : {}),
        MESHD_NODE_KEY: toHex(child.secret),
        ...await (restore ? this.bootRestored(child.pubkey, { ...thread, restore }) : this.boot(child.pubkey, thread)),
        ...(sshKey ? { MESHD_SSH: '1', MESHD_SSH_KEY: sshKey.privateKey } : { MESHD_SSH: '0' }),
      },
    }
    directory?.add(record, child)
    try {
      beforeRun?.(child.pubkey)
      await runtime.run(spec)
    } catch (error) {
      directory?.remove(child.pubkey)
      throw error
    }
    if (directory) void this.deps.connect?.(child.pubkey).catch(() => {})
    this.deps.onspawned?.(child.pubkey, thread, folder)
    return { node: child.pubkey, threadId: request.threadId, state: 'starting', ...(folder === undefined ? { scratch: true } : { folder }) }
  }

  /**
   * The child's first thread, in its environment: unless it's too big for one (Linux takes no
   * variable over 128 KiB, and a pasted image is more), when it's kept here for the child to ask for
   */
  private async boot(child: Pubkey, thread: NewThread): Promise<Record<string, string>> {
    const json = JSON.stringify(thread)
    if (Buffer.byteLength(json) <= BOOT_ENV_LIMIT) return { MESHD_BOOT_THREAD: json }
    await mkdir(this.bootDir, { recursive: true, mode: 0o700 })
    await writeFile(this.bootFile(child), json, { mode: 0o600 })
    return { MESHD_BOOT_THREAD_FROM_PARENT: thread.threadId }
  }

  /** A restored thread always waits here for the child to ask: its history is no size for an environment */
  private async bootRestored(child: Pubkey, thread: BootThread): Promise<Record<string, string>> {
    await mkdir(this.bootDir, { recursive: true, mode: 0o700 })
    await writeFile(this.bootFile(child), JSON.stringify(thread), { mode: 0o600 })
    return { MESHD_RESTORE_THREAD_FROM_PARENT: thread.threadId }
  }

  /** `thread.boot`: a child of ours asking for its first thread, or one to take up from a lost container */
  public async bootThread(child: Pubkey): Promise<BootThread> {
    try {
      return JSON.parse(await readFile(this.bootFile(child), 'utf8')) as BootThread
    } catch {
      throw RpcError.notFound('No first thread is waiting for this node')
    }
  }

  private get bootDir(): string {
    return join(this.deps.config.stateDir, 'boot')
  }

  private bootFile(child: Pubkey): string {
    return join(this.bootDir, `${child}.json`)
  }

  /** A child gone: its first thread, if it was kept, goes too, and what its server kept of its threads */
  private async removed(node: Pubkey): Promise<void> {
    this.deps.onremoved?.(node)
    await rm(this.bootFile(node), { force: true })
  }

  public list(): Promise<SpawnedChild[]> {
    return this.deps.runtime.list()
  }

  /** The container of ours that was started for a thread, if there is one, whether or not its threads are held here */
  public async childFor(threadId: string): Promise<SpawnedChild | undefined> {
    const { me, mesh, runtime } = this.deps
    // Ours only: another server on the same Docker daemon lists its containers too
    return (await runtime.list()).find((child) => child.threadId === threadId && mesh.view.nodes.get(child.node)?.parent === me.pubkey)
  }

  /** The host folder a child works in, when the runtime knows */
  public async folderOf(node: Pubkey): Promise<string | undefined> {
    return (await this.childOf(node))?.folder
  }

  /** A child of ours, as its runtime lists it */
  public async childOf(node: Pubkey): Promise<SpawnedChild | undefined> {
    return (await this.deps.runtime.list()).find((child) => child.node === node)
  }

  /**
   * `creds.pull`: a child of ours starting up, asking for its credentials, and the secrets, home
   * files, MCP servers and skills for its folder. They come this way rather than in its environment, where its agent would see them
   */
  public async credentialsFor(child: Pubkey): Promise<ReturnType<Api['creds.pull']>> {
    const { credentials } = this.deps
    if (!this.isChild(child)) throw RpcError.forbidden('Only a thread container of this server can ask')
    const spawned = await this.childOf(child)
    const { env, secrets, files, mcpServers, skills } = credentials
    return { env, secrets: [], ...(spawned ? setupFor({ secrets, files, mcpServers, skills }, spawned) : { files: [], mcpServers: [], skills: [] }) }
  }

  /** Is `node` a thread container of ours, as its record in the mesh says? */
  public isChild(node: Pubkey): boolean {
    return this.deps.mesh.view.nodes.get(node)?.parent === this.deps.me.pubkey
  }

  /**
   * Children get credentials when they start; this hands running ones whatever was pushed since, and
   * each what's for its folder of the rest (absent: an app from before it pushed, and it stays)
   */
  public async shareCredentials(env: Record<string, string>, setup: AgentSetup = {}): Promise<void> {
    const running = (await this.deps.runtime.list()).filter((child) => child.state !== 'exited')
    await Promise.all(running.map(async (child) => {
      const { node } = child
      if (!this.isChild(node)) return
      try {
        const rpc = await this.deps.rpc(node)
        await rpc.call('creds.push', { env, ...setupFor(setup, child) }).finally(() => rpc.close())
      } catch (error) {
        console.warn(`Couldn’t pass credentials to ${node}: ${error instanceof Error ? error.message : error}`)
      }
    }))
  }

  /** A replacement has taken over a lost container's history. Retire its old local identity. */
  public replaced(node: Pubkey): void {
    this.deps.directory?.remove(node)
  }

  /**
   * Remove a child whose only thread was deleted. `forget` asks it to let go of what the thread leaves
   * outside its container first, waking it if it's asleep; if it can't, or takes too long, it goes anyway
   */
  public async discard(node: Pubkey, forget?: () => Promise<unknown>): Promise<void> {
    this.discarding.add(node)
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const tooLong = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('it took too long')), FORGET_TIMEOUT_MS) })
      if (forget) await Promise.race([forget(), tooLong]).catch((error: Error) => console.warn(`The container of a deleted thread couldn’t remove its snapshots: ${error.message}`))
      await this.stop(node)
    } finally {
      clearTimeout(timer)
      this.discarding.delete(node)
    }
  }

  /** Forget private children locally. Only legacy membership needs a public revocation. */
  public async stop(node: Pubkey): Promise<void> {
    await this.deps.runtime.stop(node)
    await this.removed(node)
    if (this.deps.directory?.owns(node)) return this.deps.directory.remove(node)
    // Needed only as long as its record lasts
    if (!this.isChild(node)) return
    const expires = this.deps.mesh.view.nodes.get(node)?.expires
    await this.deps.mesh.publish({ type: 'revocation', subject: node, at: now(), ...(expires ? { expires } : {}) })
  }
}
