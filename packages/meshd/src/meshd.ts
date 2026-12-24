import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import {
  ADVERT_INTERVAL_SECONDS, createAdvert, eventsChannel, fingerprint, forwardedLabel, relayLabel, fromHex, isToolCall, MeshSync, Peers, pipe, RelayPool, relayNodes, Routes,
  RpcClient, RpcError, serveRpc, toNpub,
  type Api, type ToChild, type Capability, type Channel, type Envelope, type LintRules, type PeerInfo, type Pubkey, type ThreadMeta,
} from '@patisserie/core'

import { Directory, PARENT_VIEW, parentView } from './directory'
import { NostrCleaner } from './nostr-cleanup'
import { createChannelRouter } from './channels'
import { dropKeys, VERSION, type MeshdConfig } from './config'
import { Credentials } from './credentials'
import { PlanLimits } from './limits'
import { Delegation } from './delegation'
import { createHandlers, type CallChild } from './handlers'
import { AntigravityHarness } from './harness/antigravity'
import { ClaudeHarness } from './harness/claude'
import { CodexHarness } from './harness/codex/codex'
import type { HarnessAdapter } from './harness/harness'
import { HarnessUpdates } from './harness/harness-updates'
import { Installer } from './harness/installer'
import { HarnessVersions } from './harness/versions'
import { PiHarness } from './harness/pi'
import { loadNodeKey, loadSshKey } from './identity'
import { Links } from './links'
import { installAstGrep, Linter } from './lint/linter'
import { LintRuleSet } from './lint/lint-rules'
import { Neighbors } from './neighbors'
import { Logins } from './logins'
import { serveLocal } from './local'
import { nodeCommand, sleep, which } from './platform'
import { Notifications } from './push/notifications'
import { Spawner, type ContainerRuntime } from './spawn'
import { Recovery } from './recovery'
import { SshBridge } from './ssh'
import { Checkpoints } from './threads/checkpoints'
import { ChildLog, ChildThreads } from './threads/children'
import { shrinkDatabase } from './threads/database'
import { EventLog } from './threads/event-log'
import { reportToParent, ThreadFeed } from './threads/feed'
import { mediaContext, pagesContext } from './threads/pages'
import { askContext } from './threads/questions'
import { HomeFiles } from './home-files'
import { SkillRepos } from './skill-repos'
import { SkillFolders } from './skills'
import { Secrets } from './secrets'
import { adoptThreadUser, agentHome, claudeDir, giveToThreadUser, giveTreeToThreadUser, letThreadUserThrough } from './thread-user'
import type { Updater } from './updates'
import { Threads } from './threads/threads'
import { UsageLog } from './threads/usage-log'
import { LimitsLog } from './limits-log'
import { UsageFeed } from './usage-feed'

export type MeshdOptions = {
  /** Gives this node the `spawn` capability: one container per thread */
  runtime?: ContainerRuntime
  /** Defaults to Claude, Codex and pi */
  harnesses?: HarnessAdapter[]
  /** Told when the node joins (or leaves) the mesh */
  onadopted?: (adopted: boolean) => void
  /** Updates this node from the release feed (the orchestrator's image does) */
  updater?: Updater
}

/**
 * The harnesses a node offers when not told otherwise: the ones MESHD_HARNESSES names, else all of
 * them. Codex, pi and the Antigravity CLI install on first use if they aren't on the PATH; Claude
 * and Codex are kept up to date in `versions` (see HarnessUpdates).
 * `containers`: its threads run in containers of their own, not on this machine. `antigravity`: the
 * folder the Antigravity CLI keeps its state and sign-in in, when not the agent's own ~/.gemini
 */
const defaultHarnesses = (config: MeshdConfig, versions: HarnessVersions, containers: boolean, antigravity: string | undefined): HarnessAdapter[] => {
  const installer = new Installer(config.harnessDir, versions)
  const all = [
    new ClaudeHarness(config.harnessDir, { limitsDir: join(config.stateDir, 'claude-limits'), versions }),
    new CodexHarness(installer),
    new PiHarness(installer, join(config.stateDir, 'pi')),
    // Its sign-in here is its threads' when they run here, or when it's in the folder they share
    new AntigravityHarness(installer, { signsInHere: !containers || antigravity !== undefined, dir: antigravity }),
  ]
  return config.harnesses ? all.filter((harness) => config.harnesses!.includes(harness.id)) : all
}

/** Where a thread container has the Antigravity CLI's folder of its own volume (root's ~/.gemini) */
const ANTIGRAVITY_SHARED = '/root/.gemini'
/** Where a thread container has the harness cache, which its server shares with it (the node image's MESHD_HARNESS_DIR) */
const CHILD_HARNESS_DIR = '/opt/harnesses'

/**
 * The Antigravity CLI's folder, when it isn't the agent's own ~/.gemini: `here` on this node, `there`
 * in its thread containers. A server whose threads run in containers shares one with them, so
 * signing in once there signs them all in: a volume of its own at ANTIGRAVITY_SHARED (like Codex's
 * ~/.codex), or else a folder in the harness cache, which every such server shares with its threads
 * already, so it takes no setting up. A container is told which (MESHD_ANTIGRAVITY_DIR); one from a
 * server from before that uses ANTIGRAVITY_SHARED if it's there. Nowhere else: a server whose
 * threads run on its machine uses the user's own agy and sign-in
 */
export async function antigravityFolder(config: MeshdConfig, runtime: ContainerRuntime | undefined): Promise<{ here: string; there: string } | undefined> {
  if (config.isolated) {
    const dir = config.antigravityDir ?? (existsSync(ANTIGRAVITY_SHARED) ? ANTIGRAVITY_SHARED : undefined)
    return dir ? { here: dir, there: dir } : undefined
  }
  if (!runtime?.isolated || !runtime.sharedFolder) return undefined
  const own = await runtime.sharedFolder(ANTIGRAVITY_SHARED).catch(() => undefined)
  if (own) return { here: own, there: ANTIGRAVITY_SHARED }
  const cache = await runtime.sharedFolder(CHILD_HARNESS_DIR).catch(() => undefined)
  return cache ? { here: join(cache, 'antigravity'), there: `${CHILD_HARNESS_DIR}/antigravity` } : undefined
}

/** Start the node runtime. Everything is composed here; the modules only know what they're handed */
/** A running node */
export type Meshd = {
  pubkey: Pubkey
  /** Is it part of the mesh yet? Changes reported through `MeshdOptions.onadopted` */
  readonly adopted: boolean
  /** Nostr activity since startup */
  readonly relayWatch: RelayPool['watch']
  stop: () => void
}

export async function startMeshd(config: MeshdConfig, options: MeshdOptions = {}): Promise<Meshd> {
  const { onadopted, updater } = options
  dropKeys()
  const antigravity = config.bridge ? undefined : await antigravityFolder(config, options.runtime)
  // agy makes what it needs in it, but not the folder itself
  if (antigravity) await mkdir(antigravity.here, { recursive: true, mode: 0o700 }).catch(() => undefined)
  // Newer copies of the harness CLIs than the ones that came with this release
  const versions = new HarnessVersions({ dir: config.harnessDir })
  // A bridge only carries other nodes' connections, which every node does: it offers nothing else
  const { runtime, harnesses } = config.bridge
    ? { runtime: undefined, harnesses: [] }
    : { runtime: options.runtime, harnesses: options.harnesses ?? defaultHarnesses(config, versions, options.runtime?.isolated === true, antigravity?.here) }
  // A server keeps them up to date; a thread container runs what its server does
  const harnessUpdates = new HarnessUpdates({ harnesses, versions, settingsFile: join(config.stateDir, 'harness-updates.json'), log: (message) => console.log(message) })
  const updatesHarnesses = !config.parent && harnessUpdates.any
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 })
  await mkdir(config.runDir, { recursive: true, mode: 0o700 })
  // The agent runs as the folder's owner, when the server asked: it needs a way to what's handed to it
  const user = config.runAs && !config.bridge ? adoptThreadUser(config.runAs) : undefined
  if (user) {
    letThreadUserThrough(config.runDir)
    letThreadUserThrough(config.stateDir)
    // Where its Claude Code keeps sessions, for reading their titles here
    process.env.CLAUDE_CONFIG_DIR ??= claudeDir(user)
    // Servers share Codex's ChatGPT sign-in with their containers in root's home (it refreshes itself): the agent's Codex uses it there
    const codex = join(homedir(), '.codex')
    if (!process.env.CODEX_HOME && existsSync(codex)) {
      letThreadUserThrough(homedir())
      giveTreeToThreadUser(codex)
      process.env.CODEX_HOME = codex
    }
    // And the Antigravity CLI's folder, Google sign-in and all (it refreshes that itself too)
    if (config.isolated && antigravity && existsSync(antigravity.here)) {
      // In root's home, which it can't otherwise get through (the harness cache it can already)
      if (antigravity.here === ANTIGRAVITY_SHARED) letThreadUserThrough(homedir())
      giveTreeToThreadUser(antigravity.here)
    }
    console.log(`Agents here run as ${user.name} (${user.uid}:${user.gid}), the owner of the thread’s folder`)
  }

  let stopped = false
  const me = await loadNodeKey(config)
  const relays = new RelayPool(config.relays)
  // Say when a relay stops taking what we send, or can't be reached, and when it's back: once each
  relays.watch.onstatus(({ url, state, reason }, previous) => {
    if (state === 'blocking') console.warn(`Relay ${url} is refusing this node: ${reason}`)
    else if (state === 'unreachable') console.warn(`Can’t reach relay ${url}: ${reason}`)
    else if (state === 'ok' && previous && previous !== 'connecting') console.log(`Relay ${url} is taking this node’s messages again`)
  })
  const mesh = new MeshSync({
    child: !!config.parent, parentFeed: config.parentFeed, relays, me,
    account: config.account, meshKeys: config.meshKeys?.map(fromHex),
  })
  const credentials = await Credentials.load(config.runDir)

  const directory = config.parent || config.bridge ? undefined : new Directory(config.stateDir, me.pubkey, mesh.view, (view) => {
    mesh.view = view
    changed(view)
  })
  const peers = new Peers({
    privateParent: config.privateChild ? config.parent : undefined,
    localExchange: (node) => {
      if (!directory?.owns(node)) return undefined
      return async (offer) => {
        // A container may have just started or been woken. Its socket comes up after the runtime returns.
        const deadline = Date.now() + 20_000
        for (;;) {
          if (!directory.owns(node) || !runtime?.exchange || stopped || mesh.view.nodes.get(node)?.parent !== me.pubkey) throw new Error('Child is unavailable')
          try {
            return JSON.parse(await runtime.exchange(node, JSON.stringify(offer)))
          } catch (error) {
            if (Date.now() >= deadline) throw error
            await sleep(500)
          }
        }
      }
    },
    me,
    relays,
    createConnection: (rtcConfig) => new RTCPeerConnection(rtcConfig) as unknown as globalThis.RTCPeerConnection,
    iceServers: () => (mesh.view.settings?.stun ?? config.stun).map((urls) => ({ urls })),
    accept: (pubkey) => !directory?.owner(pubkey) && mesh.view.isMember(pubkey),
    log: (message) => console.warn(message),
  })

  // Through another node when a direct connection won't come up
  const routes = new Routes({ me, peers, relays: () => relayNodes(mesh.view), neighbors: () => mesh.view.neighbors, log: (message) => console.log(message) })
  // A node others can route through keeps its connections up and says who they're with. Not a thread's container: it only talks to its parent
  const neighbors = config.parent ? undefined : new Neighbors({ me: me.pubkey, mesh, peers, log: (message) => console.warn(message) })

  /** Reach a node directly, or through its parent when it has one that isn't us */
  const open = (target: Pubkey, label: string): Promise<Channel> => {
    if (config.privateChild && config.parent) return peers.open(config.parent, target === config.parent ? label : relayLabel(target, label))
    if (directory?.owns(target)) return reachChild(target, label, { act: true })
    const parent = mesh.view.nodes.get(target)?.parent
    const via = parent && parent !== me.pubkey && target !== config.parent ? parent : undefined
    return routes.open(target, label, via)
  }

  const sshKey = config.ssh && !config.bridge ? await loadSshKey(config) : undefined
  const ssh = sshKey && new SshBridge({ me: me.pubkey, runDir: config.runDir, key: sshKey, open })
  const rpc = async (node: Pubkey) => new RpcClient<Api>(await open(node, 'control'))
  const links = new Links({ me: me.pubkey, directory, privateChild: config.privateChild, parent: config.parent, mesh, rpc })

  // The agent asks for links by running a command, which finds this meshd through its socket
  const socket = join(config.runDir, 'meshd.sock')
  process.env.MESHD_SOCKET = socket
  // Set once the threads are open: the agent's thread commands need them
  let delegation: Delegation | undefined
  const delegating = () => {
    if (!delegation) throw new Error('meshd is still starting')
    return delegation
  }
  const local = await serveLocal(socket, {
    'child-offer': async ([offer]) => {
      if (!config.privateChild || !offer) throw new Error('Not a private child')
      return JSON.stringify(await peers.answerLocal(JSON.parse(offer)))
    },
    'nostr-stats': async () => JSON.stringify({
      ...relays.watch.traffic,
      subscriptionRetries: relays.watch.retries,
    }, null, 2),
    'request-link': ([target, ...reason]) => {
      if (!target) throw new Error('Usage: meshd request-link <node> [why you need it]')
      return links.request(target, reason.join(' '))
    },
    // The CLI puts the asking thread's id (MESHD_THREAD_ID) first
    'spawn-thread': ([from, ...args]) => delegating().spawnCommand(from || undefined, args),
    'send-thread': ([from, ...args]) => delegating().sendCommand(from || undefined, args),
    'thread-status': ([from, ...args]) => delegating().statusCommand(from || undefined, args),
    // The CLI puts the asking thread's id (MESHD_THREAD_ID) first
    'request-secret': ([from, name, ...reason]) => {
      if (!from) throw new Error('Run this from a thread’s agent: it needs MESHD_THREAD_ID')
      if (!name) throw new Error('Usage: meshd request-secret <NAME> "<what it’s for>"')
      return threads.requestSecret(from, name, reason.join(' '))
    },
    'ask-user': ([from, ...args]) => {
      if (!from) throw new Error('Run this from a thread’s agent: it needs MESHD_THREAD_ID')
      return threads.askUser(from, args)
    },
    // The CLI reads the page (as the agent) and sends its path, title and HTML
    'show-page': async ([from, file = '', title = '', html = '']) => {
      if (!from) throw new Error('Run this from a thread’s agent: it needs MESHD_THREAD_ID')
      return threads.showPage(from, { file, html, ...(title ? { title } : {}) })
    },
  })
  // The agent's `meshd …` commands come from the thread user
  giveToThreadUser(socket)
  const cli = which('meshd') ? 'meshd' : nodeCommand(process.argv[1]!).join(' ')
  // A server's container gets the secrets its server picked for its folder: they aren't picked again by /workspace
  const secrets = config.bridge ? undefined : new Secrets({ credentials, runDir: config.runDir, scoped: !config.parent, cli })
  // Home files go only into a container of our own: anywhere else, the home folder is the user's
  const files = config.isolated && !config.bridge ? new HomeFiles({ credentials, home: agentHome(), manifest: join(config.stateDir, 'home-files.json') }) : undefined
  const skills = config.bridge ? undefined : new SkillFolders({ credentials, root: join(config.stateDir, 'skills'), scoped: !config.parent })
  // Only a server is asked: a thread container has nothing to add to
  const skillRepos = secrets && !config.parent ? new SkillRepos({ root: join(config.runDir, 'skill-repos'), withKeys: (use) => secrets.withKeys(use) }) : undefined
  const context = () => [
    ssh && [ssh.context(), `To reach another node over ssh, run \`${cli} request-link <node name> "<why>"\`; once linked, its host is \`<node name>.mesh\`.`].filter(Boolean).join('\n'),
    config.bridge ? '' : spawnContext(cli, delegation?.candidates().map((node) => node.name) ?? []),
    config.bridge ? '' : pagesContext(cli),
    config.bridge ? '' : mediaContext(),
  ].filter(Boolean).join('\n\n')

  const eventLog = new EventLog(join(config.stateDir, 'meshd.db'), { strict: config.parent !== undefined })
  const childLog = new ChildLog(join(config.stateDir, 'meshd.db'))
  // What every turn here used, its own threads' and its children's, kept so every device sees the same
  const usage = new UsageLog(join(config.stateDir, 'meshd.db'))

  // How much of each harness's plan is used, kept up by what the agents' own requests say of it
  const limits = new PlanLimits({ harnesses, env: () => credentials.env, log: new LimitsLog(join(config.stateDir, 'meshd.db')) })

  // A thread container holds one thread, and goes with it
  const clearData = config.parent || config.bridge ? undefined : () => shrinkDatabase(join(config.stateDir, 'meshd.db')) + (options.runtime?.trimLogs?.() ?? 0)

  // A thread container's server does this for it
  const notifications: Notifications | undefined = config.parent || config.bridge ? undefined : new Notifications({
    file: join(config.stateDir, 'push.json'),
    meta: (threadId) => (threads.has(threadId) ? threads.meta(threadId) : children.meta(threadId)),
    isAdmin: (device) => mesh.view.isAdmin(device),
    warn: (message) => console.warn(message),
  })
  /** What's done with every event kept here, of our own threads and our children's */
  const recorded = (store: Parameters<UsageLog['recorder']>[0]): ((meta: ThreadMeta, event: Envelope) => void) => {
    const record = usage.recorder(store)
    return (meta, event) => {
      record(meta, event)
      notifications?.heard(meta, event)
      // A thread container's server asks for it, with credentials that can
      if (!config.parent && (event.type === 'turn.completed' || (event.type === 'item.completed' && isToolCall(event.item)))) limits.worked(meta.harness)
    }
  }

  // What's written here is linted with this server's own rules, and in a thread container with its server's
  const lintRules = config.parent || config.bridge ? undefined : new LintRuleSet(join(config.stateDir, 'lint'))
  const linter = config.bridge ? undefined : new Linter({
    dir: join(config.stateDir, 'lint-rules'),
    rules: async (have) => (lintRules ? lintRules.rules(have) : config.parent ? askLintRules(config.parent, have) : undefined),
    program: () => installAstGrep(versions),
  })

  const threads = Threads.open({
    log: eventLog,
    checkpoints: new Checkpoints(),
    harnesses,
    credentials,
    node: me.pubkey,
    awaited: config.bootThread?.threadId ?? config.restoreThreadFromParent ?? config.bootThreadFromParent,
    context,
    onTurnEnded: (meta, status, turnId) => delegation?.turnEnded(meta, status, turnId),
    onRecorded: recorded(eventLog),
    onLimits: (said) => limits.heard(said),
    imageDir: join(config.stateDir, 'images'),
    pageDir: join(config.stateDir, 'pages'),
    askContext: askContext(cli),
    scratchDir: join(config.stateDir, 'scratch'),
    secrets,
    files,
    skills,
    linter,
    mcpScoped: !config.parent,
  })

  const spawner: Spawner | undefined = runtime && new Spawner({
    me, config, mesh, credentials, runtime, rpc, directory, connect: (node) => peers.connect(node),
    harnesses: harnesses.map((harness) => harness.id),
    antigravityDir: antigravity?.there,
    threadsOf: (node) => children.threadsOf(node),
    wasDeleted: (threadId) => children.wasDeleted(threadId),
    nodeOf: (threadId) => children.nodeOf(threadId),
    idleMs: config.childIdleMinutes * 60_000,
    onspawned: (node, thread, folder) => children.spawned(node, thread, folder),
    onremoved: (node) => children.forget(node),
  })

  /**
   * A channel to a child of ours, as `label` asks (on a client's behalf, `from:<client>:…`), over the
   * connection it keeps to us. `act`: what asks it to act (a call, not watching): a child that isn't
   * connected is woken if it's asleep, and dialed. Watching never does either: a child connects to us
   * by itself when it's up, and dialing it as it does would cut one of the two connections short
   */
  const reachChild = async (child: Pubkey, label: string, { act }: { act: boolean }): Promise<Channel> => {
    try {
      const connected = peers.get(child)
      if (connected) {
        if (directory?.owns(child)) await directory.waitForView(connected)
        return await connected.open(label)
      }
      if (!act) throw new Error('it isn’t connected')
      const woken = spawner ? await spawner.wake(child).catch(() => false) : false
      const peer = await peers.connect(child).catch(async (error: unknown) => {
        if (!woken) throw error
        await sleep(WAKE_RETRY_DELAY_MS)
        return peers.connect(child)
      })
      if (directory?.owns(child)) await directory.waitForView(peer)
      return await peer.open(label)
    } catch (error) {
      throw RpcError.unreachable(`Couldn’t reach the thread’s container: ${error instanceof Error ? error.message : error}`)
    }
  }
  const callChild: CallChild = async <M extends keyof Api & string>(child: Pubkey, caller: Pubkey, method: M, params: Parameters<Api[M]>[0]) => {
    const client = new RpcClient<Api>(await reachChild(child, forwardedLabel(caller, 'control'), { act: true }))
    try {
      return await client.call(method, ...[params] as Parameters<Api[M]>)
    } finally {
      client.close()
    }
  }
  // What this server holds of its children's threads, so clients ask it, never the children
  const children: ChildThreads = new ChildThreads({
    store: childLog,
    onConnected: (child, supportsMesh, channel) => {
      if (directory?.owns(child)) return
      if (supportsMesh) {
        const stop = mesh.follow(child, (events) => {
          void channel.send(JSON.stringify({ type: 'mesh', events } satisfies ToChild)).catch(() => channel.close())
        })
        void channel.closed.then(stop)
      } else {
        void spawner?.legacyLinks(child).catch((error) => console.warn('Couldn’t publish legacy links', error))
      }
    },
    folderOf: async (child): Promise<string | undefined> => spawner?.folderOf(child),
    archive: (child, by, threadId, archived) => callChild(child, by, 'thread.update', { threadId, archived }),
    onRecorded: recorded(childLog),
    onLimits: (said) => limits.heard(said),
    warn: (message) => console.warn(message),
  })
  // Threads from before usage was kept here: recorded from their history, once
  void usage.backfill(function* () {
    for (const meta of eventLog.threads()) yield { meta, events: () => eventLog.since(meta.id, 0) }
    for (const { meta } of childLog.threads()) yield { meta, events: () => childLog.since(meta.id, 0) }
  })

  delegation = new Delegation({ me: me.pubkey, config, mesh, threads, spawner, rpc })

  // A server cleans up the records it signed. A thread container's server does that for it
  const cleaner = config.parent || config.bridge ? undefined : new NostrCleaner({
    me, account: config.account, relays, mesh, stateDir: config.stateDir, auto: config.nostrCleanup,
    alive: async () => [...(runtime ? (await runtime.list()).map((child) => child.node) : [])],
    log: (message) => console.log(message),
  })

  const capabilities: Capability[] = [
    ...harnesses.map((harness) => `harness:${harness.id}` as const),
    ...(config.privateChild ? [] : ['relay' as const]),
    ...(ssh ? ['ssh' as const] : []),
    ...(spawner ? ['spawn' as const, 'children' as const] : []),
    ...(updater ? ['update' as const] : []),
    ...(updatesHarnesses ? ['harness-updates' as const] : []),
    ...(secrets ? ['secrets' as const, 'files' as const, 'mcp' as const] : []),
    ...(skillRepos ? ['skills' as const] : []),
    ...(harnesses.some((harness) => harness.limits) ? ['limits' as const, 'limits-history' as const] : []),
    ...(config.bridge ? [] : ['usage' as const, 'scratch' as const, 'resend' as const]),
    ...(cleaner ? ['nostr-cleanup' as const] : []),
    ...(notifications ? ['push' as const] : []),
    ...(clearData ? ['clear-data' as const] : []),
    ...(lintRules ? ['lint' as const] : []),
    'threads-since',
    ...(config.bridge ? [] : ['usage-live' as const]),
  ]
  const info = async (): Promise<PeerInfo> => ({
    name: config.name,
    version: VERSION,
    capabilities,
    workspace: config.workspace,
    credentials: Object.keys(credentials.env),
    secrets: credentials.secrets.map((secret) => secret.name),
    files: credentials.files.map((file) => file.path),
    ...(config.parent ? {} : { vaultRevision: credentials.revision, skillsRevision: credentials.skillsRevision }),
    isolated: runtime?.isolated === true,
    harnesses: await Promise.all(harnesses.map(async (harness) => ({ ...await harness.probe(credentials.env), canLogin: Boolean(harness.login) }))),
  })
  const hello = { version: VERSION, capabilities, grants: () => [mesh.view.spawners.get(me.pubkey)].filter((grant) => grant !== undefined) }

  const feed = new ThreadFeed(me.pubkey, threads, children)
  const usageFeed = config.bridge ? undefined : new UsageFeed(limits, usage)
  const handlers = createHandlers({
    hello, info, mesh, threads, credentials, links, logins: new Logins(harnesses), limits, usage, spawner, delegation, skillRepos, parent: config.parent, bridge: config.bridge, updater,
    harnessUpdates: updatesHarnesses ? harnessUpdates : undefined,
    lintRules,
    children, callChild, cleaner, notifications, clearData,
    recovery: spawner && new Recovery({ spawner, children, connected: (node) => peers.get(node) !== undefined }),
  })
  const route = createChannelRouter({
    owner: (node) => directory?.owner(node),
    openPrivate: (origin, target, label) => {
      if (directory?.owns(target)) return reachChild(target, forwardedLabel(origin, label), { act: true })
      const server = directory?.owner(target)
      if (server) return routes.open(server, forwardedLabel(origin, relayLabel(target, label)))
      return routes.open(target, forwardedLabel(origin, label))
    },
    me,
    parent: config.parent,
    mesh,
    peers,
    serve: {
      control: (channel, origin) => serveRpc(channel, handlers, { pubkey: origin, get admin() { return mesh.view.isAdmin(origin) } }),
      events: (channel, threadId, origin) => {
        if (threads.has(threadId)) return threads.subscribe(threadId, channel)
        const child = children.nodeOf(threadId)
        if (!child) return channel.close()
        if (children.mirrored(child)) return children.subscribe(threadId, channel)
        // A child from before it sent its events up: the client is passed through to it, if it's up
        void reachChild(child, forwardedLabel(origin, eventsChannel(threadId)), { act: false }).then((onward) => pipe(channel, onward), () => channel.close())
      },
      threads: (channel) => feed.serve(channel),
      threadsSince: (channel) => feed.serveSince(channel),
      usage: usageFeed && ((channel) => usageFeed.serve(channel)),
      childThreads: (channel, child) => children.attach(channel, child),
      ssh: ssh && ((channel) => ssh.accept(channel)),
    },
    wake: spawner && ((target) => spawner.wake(target)),
  })
  peers.onpeer = (peer) => {
    peer.onchannel = (channel) => {
      if (config.privateChild && peer.pubkey === config.parent && channel.label === PARENT_VIEW) {
        return parentView(channel, mesh, config.parent, () => permissions)
      }
      if (!directory?.receive(channel, peer.pubkey)) route(channel, peer.pubkey)
    }
    directory?.connected(peer)
  }

  let permissions = Promise.resolve()
  let adopted = false
  let announced = false
  const announce = () => {
    if (!stopped && adopted) void peers.announce([...mesh.view.admins.keys()].slice(-ANNOUNCE_TO))
  }
  const changed = (view: MeshSync['view']) => {
    peers.prune((pubkey) => view.isMember(pubkey))
    peers.reconsider()
    neighbors?.meshChanged()
    if (ssh) {
      permissions = ssh.sync(view)
      void permissions.catch((error) => console.warn('Couldn’t update SSH permissions', error))
    }
    if (adopted !== view.nodes.has(me.pubkey)) {
      adopted = !adopted
      console.log(adopted ? 'Adopted: this node is part of the mesh.' : 'No longer part of the mesh.')
      onadopted?.(adopted)
    }
    // Devices connected to the last run still wait on it: told, they dial again now rather than when they next try
    if (adopted && !announced && !config.parent) {
      announced = true
      setTimeout(announce, ANNOUNCE_DELAY_MS)
    }
  }

  mesh.onchange = directory ? (view) => directory.refresh(view) : changed
  await ssh?.start()
  if (!config.privateChild) mesh.start()
  peers.start()
  // This node mostly listens, so a relay connection that died without a word would leave it deaf: nobody could
  // reach it, for as long as it had nothing to say. Back after a while away, it tells devices, whose tries have
  // become few and far between by then. (A thread's container hears from its parent, or its parent dials it)
  if (!config.privateChild) relays.keepAlive({ onback: () => void (config.parent ? undefined : announce()) })
  neighbors?.start()
  cleaner?.start()
  spawner?.start()
  // Restarting onto a new release cuts short whatever a thread here is doing: it waits for none to be
  updater?.start(() => {
    const here = threads.list()
    if (here.some((meta) => meta.activity !== 'idle')) return 'turn'
    return here.some((meta) => meta.background?.length) ? 'background' : undefined
  })
  if (updatesHarnesses) harnessUpdates.start()

  // Until it is adopted, the node announces itself to the account
  const advert = { name: config.name, capabilities, sshKey: sshKey?.publicKey, version: VERSION }
  const advertise = () => {
    if (!adopted) relays.publish(createAdvert(advert, me, config.account)).catch(() => {})
  }
  if (!config.parent) advertise()
  const advertising = config.parent ? undefined : setInterval(advertise, ADVERT_INTERVAL_SECONDS * 1000)

  // A spawned child reports its threads to its parent, which passes them on to whoever's watching
  const stopReporting = config.parent ? reportToParent({ me: me.pubkey, parent: config.parent, peers, threads, mesh: config.privateChild ? undefined : mesh }) : () => {}

  // A spawned child starts its first thread straight away, whether or not anyone is watching. One too
  // big to come in its environment, it asks its parent for, until it has it
  // A server's container gets its credentials and secrets from the server before its first thread starts (a while at most)
  const pulled = config.parent ? pullCredentials(config.parent) : Promise.resolve()
  // And runs the versions of the harness CLIs its server does, which may be newer than its image's: no harness starts until it has them (a while at most)
  if (config.parent && harnessUpdates.any) {
    const parent = config.parent
    versions.hold(pulled.then(() => followServer(parent)))
  }
  // What was waiting for its turn when this node stopped goes on, now that a harness can start
  void pulled.then(() => {
    if (!stopped) threads.resume()
  })
  const bootThread = config.bootThread
  if (bootThread) void pulled.then(() => {
    if (!stopped && !threads.has(bootThread.threadId)) threads.create(bootThread, config.parent ?? me.pubkey)
  })
  const bootId = config.restoreThreadFromParent ?? config.bootThreadFromParent
  if (bootId && config.parent && !threads.has(bootId)) {
    const parent = config.parent
    void (async () => {
      await pulled
      for (let attempt = 0; !stopped && !threads.has(bootId); attempt++) {
        try {
          const client = await rpc(parent)
          const thread = await client.call('thread.boot', {}).finally(() => client.close())
          if (stopped || threads.has(bootId)) return
          // A thread taken up from a lost container, or a first thread
          if (thread.restore) threads.restore({ ...thread, restore: thread.restore })
          else threads.create(thread, parent)
          return
        } catch (error) {
          if (attempt % 10 === 0) console.warn(`Couldn’t get this thread’s first message from the server yet: ${error instanceof Error ? error.message : error}`)
          await sleep(Math.min(1_000 * 2 ** attempt, 10_000))
        }
      }
    })()
  }

  /**
   * `creds.pull` from the server that started us: its credentials, and the secrets, home files, MCP servers and skills for our folder.
   * Tried for a while (the connection may take a moment); a server from before secrets has no such call
   */
  async function pullCredentials(parent: Pubkey): Promise<void> {
    const deadline = Date.now() + PULL_CREDENTIALS_MS
    for (let attempt = 0; !stopped && Date.now() < deadline; attempt++) {
      try {
        const client = await rpc(parent)
        const { env, ...setup } = await client.call('creds.pull', {}).finally(() => client.close())
        await credentials.replace(env, setup)
        return
      } catch (error) {
        if (error instanceof RpcError && error.code === RpcError.METHOD_NOT_FOUND) return
        if (attempt === 0) console.warn(`Couldn’t get this node’s secrets from its server yet: ${error instanceof Error ? error.message : error}`)
        await sleep(Math.min(500 * 2 ** attempt, 4_000))
      }
    }
    console.warn('Starting without this node’s secrets: its server didn’t answer. They come when the server next pushes them.')
  }

  /** The rules our server lints with. One from before linting has no such call: as good as off */
  async function askLintRules(parent: Pubkey, have?: string): Promise<LintRules | undefined> {
    const client = await rpc(parent)
    try {
      return await client.call('lint.rules', have ? { have } : {})
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcError.METHOD_NOT_FOUND) return undefined
      throw error
    } finally {
      client.close()
    }
  }

  /** Install the versions of the harness CLIs the server runs, if they're newer. A server from before keeping them up to date has no such call */
  async function followServer(parent: Pubkey): Promise<void> {
    try {
      const client = await rpc(parent)
      const wanted = await client.call('harness.versions', {}).finally(() => client.close())
      if (!stopped) await harnessUpdates.follow(wanted)
    } catch (error) {
      if (error instanceof RpcError && error.code === RpcError.METHOD_NOT_FOUND) return
      console.warn(`Couldn’t ask the server which versions of the harness CLIs it runs: ${error instanceof Error ? error.message : error}`)
    }
  }

  console.log([
    `meshd ${VERSION} · ${config.name}`,
    `  node         ${toNpub(me.pubkey)}`,
    `  fingerprint  ${fingerprint(me.pubkey)}  (the app shows the same code next to this node)`,
    config.bridge ? '  role         bridge: carries connections between your other nodes, and nothing else' : `  workspace    ${config.workspace}`,
    `  capabilities ${capabilities.join(', ')}`,
  ].join('\n'))

  return {
    pubkey: me.pubkey,
    relayWatch: relays.watch,
    get adopted() { return adopted },
    stop: () => {
      stopped = true
      clearInterval(advertising)
      updater?.stop()
      harnessUpdates.stop()
      neighbors?.stop()
      cleaner?.stop()
      notifications?.stop()
      stopReporting()
      spawner?.stopSweeping()
      feed.stop()
      usageFeed?.stop()
      children.stop()
      peers.stop()
      mesh.stop()
      relays.close()
      threads.stop()
      ssh?.stop()
      local.close()
    },
  }
}

/** How long a server's container waits for its secrets before starting its first thread without them */
const PULL_CREDENTIALS_MS = 20_000

/** A woken child is booting: after a first failed connection, wait this long and try once more */
const WAKE_RETRY_DELAY_MS = 2_000
/** Once a starting node has read the mesh, this long after it tells the account's devices it's up, and how many of them (the latest) at most */
const ANNOUNCE_DELAY_MS = 500
const ANNOUNCE_TO = 10

/** What an agent is told about starting threads of its own */
function spawnContext(cli: string, nodes: string[]): string {
  return [
    `You can hand work to a separate agent thread, which runs on its own and shows up in the user's app: \`${cli} spawn-thread "<what it should do>"\`.`,
    'Give it everything it needs in the prompt: it shares no memory with you. When it finishes, its reply arrives here as a message;',
    `add \`--wait\` to wait for the reply instead (for short tasks). \`${cli} thread-status [id]\` shows how the threads you started are doing.`,
    `Give one you started more to do with \`${cli} send-thread <id> "<message>"\` (\`--wait\` works here too), rather than starting a new thread for each step: it keeps what it has learned.`,
    nodes.length > 0 ? `\`--on <node>\` runs it on another machine: ${nodes.join(', ')}.` : '',
    `Run \`${cli} spawn-thread\` without a prompt for every option.`,
  ].filter(Boolean).join(' ')
}
