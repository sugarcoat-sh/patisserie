import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import {
  ADVERT_INTERVAL_SECONDS, createAdvert, fingerprint, fromHex, MeshSync, Peers, RelayPool, relayNodes, Routes, RpcClient, serveRpc, toNpub,
  type Api, type Capability, type Channel, type PeerInfo, type Pubkey,
} from '@patisserie/core'

import { createChannelRouter } from './channels'
import { VERSION, type MeshdConfig } from './config'
import { Credentials } from './credentials'
import { Delegation } from './delegation'
import { createHandlers } from './handlers'
import { ClaudeHarness } from './harness/claude'
import { CodexHarness } from './harness/codex/codex'
import type { HarnessAdapter } from './harness/harness'
import { Installer } from './harness/installer'
import { PiHarness } from './harness/pi'
import { loadNodeKey, loadSshKey } from './identity'
import { Links } from './links'
import { Neighbors } from './neighbors'
import { Logins } from './logins'
import { serveLocal } from './local'
import { nodeCommand, sleep, which } from './platform'
import { Spawner, type ContainerRuntime } from './spawn'
import { SshBridge } from './ssh'
import { Checkpoints } from './threads/checkpoints'
import { EventLog } from './threads/event-log'
import { reportToParent, ThreadFeed } from './threads/feed'
import type { Updater } from './updates'
import { Threads } from './threads/threads'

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
 * them. Codex and pi install on first use if they aren't on the PATH
 */
const defaultHarnesses = (config: MeshdConfig): HarnessAdapter[] => {
  const installer = new Installer(config.harnessDir)
  const all = [new ClaudeHarness(config.harnessDir), new CodexHarness(installer), new PiHarness(installer, join(config.stateDir, 'pi'))]
  return config.harnesses ? all.filter((harness) => config.harnesses!.includes(harness.id)) : all
}

/** Start the node runtime. Everything is composed here; the modules only know what they're handed */
/** A running node */
export type Meshd = {
  pubkey: Pubkey
  /** Is it part of the mesh yet? Changes reported through `MeshdOptions.onadopted` */
  readonly adopted: boolean
  stop: () => void
}

export async function startMeshd(config: MeshdConfig, options: MeshdOptions = {}): Promise<Meshd> {
  const { onadopted, updater } = options
  // A bridge only carries other nodes' connections, which every node does: it offers nothing else
  const { runtime, harnesses } = config.bridge
    ? { runtime: undefined, harnesses: [] }
    : { runtime: options.runtime, harnesses: options.harnesses ?? defaultHarnesses(config) }
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 })
  await mkdir(config.runDir, { recursive: true, mode: 0o700 })

  const me = await loadNodeKey(config)
  const relays = new RelayPool(config.relays)
  // Say when a relay stops taking what we send, or can't be reached, and when it's back: once each
  relays.watch.onstatus(({ url, state, reason }, previous) => {
    if (state === 'blocking') console.warn(`Relay ${url} is refusing this node: ${reason}`)
    else if (state === 'unreachable') console.warn(`Can’t reach relay ${url}: ${reason}`)
    else if (state === 'ok' && previous && previous !== 'connecting') console.log(`Relay ${url} is taking this node’s messages again`)
  })
  const mesh = new MeshSync({ relays, me, account: config.account, meshKeys: config.meshKeys?.map(fromHex) })
  const credentials = await Credentials.load(config.runDir)

  const peers = new Peers({
    me,
    relays,
    createConnection: (rtcConfig) => new RTCPeerConnection(rtcConfig) as unknown as globalThis.RTCPeerConnection,
    iceServers: () => (mesh.view.settings?.stun ?? config.stun).map((urls) => ({ urls })),
    accept: (pubkey) => mesh.view.isMember(pubkey),
    log: (message) => console.warn(message),
  })

  // Through another node when a direct connection won't come up
  const routes = new Routes({ me, peers, relays: () => relayNodes(mesh.view), neighbors: () => mesh.view.neighbors, log: (message) => console.log(message) })
  // A node others can route through keeps its connections up and says who they're with. Not a thread's container: it only talks to its parent
  const neighbors = config.parent ? undefined : new Neighbors({ me: me.pubkey, mesh, peers, log: (message) => console.warn(message) })

  /** Reach a node directly, or through its parent when it has one that isn't us */
  const open = (target: Pubkey, label: string): Promise<Channel> => {
    const parent = mesh.view.nodes.get(target)?.parent
    const via = parent && parent !== me.pubkey && target !== config.parent ? parent : undefined
    return routes.open(target, label, via)
  }

  const sshKey = config.ssh && !config.bridge ? await loadSshKey(config) : undefined
  const ssh = sshKey && new SshBridge({ me: me.pubkey, runDir: config.runDir, key: sshKey, open })
  const rpc = async (node: Pubkey) => new RpcClient<Api>(await open(node, 'control'))
  const links = new Links({ me: me.pubkey, parent: config.parent, mesh, rpc })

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
    'request-link': ([target, ...reason]) => {
      if (!target) throw new Error('Usage: meshd request-link <node> [why you need it]')
      return links.request(target, reason.join(' '))
    },
    // The CLI puts the asking thread's id (MESHD_THREAD_ID) first
    'spawn-thread': ([from, ...args]) => delegating().spawnCommand(from || undefined, args),
    'thread-status': ([from, ...args]) => delegating().statusCommand(from || undefined, args),
  })
  const cli = which('meshd') ? 'meshd' : nodeCommand(process.argv[1]!).join(' ')
  const context = () => [
    ssh && [ssh.context(), `To reach another node over ssh, run \`${cli} request-link <node name> "<why>"\`; once linked, its host is \`<node name>.mesh\`.`].filter(Boolean).join('\n'),
    config.bridge ? '' : spawnContext(cli, delegation?.candidates().map((node) => node.name) ?? []),
  ].filter(Boolean).join('\n\n')

  const threads = Threads.open({
    log: new EventLog(join(config.stateDir, 'meshd.db')),
    checkpoints: new Checkpoints(),
    harnesses,
    credentials,
    node: me.pubkey,
    context,
    onTurnEnded: (meta, status) => delegation?.turnEnded(meta, status),
    imageDir: join(config.stateDir, 'images'),
  })

  const spawner = runtime && new Spawner({
    me, config, mesh, credentials, runtime, rpc,
    harnesses: harnesses.map((harness) => harness.id),
    threadsOf: (node) => feed.childThreads(node),
    idleMs: config.childIdleMinutes * 60_000,
  })

  delegation = new Delegation({ me: me.pubkey, config, mesh, threads, spawner, rpc })

  const capabilities: Capability[] = [
    ...harnesses.map((harness) => `harness:${harness.id}` as const),
    'relay',
    ...(ssh ? ['ssh' as const] : []),
    ...(spawner ? ['spawn' as const] : []),
    ...(updater ? ['update' as const] : []),
  ]
  const info = async (): Promise<PeerInfo> => ({
    name: config.name,
    version: VERSION,
    capabilities,
    workspace: config.workspace,
    credentials: Object.keys(credentials.env),
    harnesses: await Promise.all(harnesses.map(async (harness) => ({ ...await harness.probe(credentials.env), canLogin: Boolean(harness.login) }))),
  })
  const hello = { version: VERSION, capabilities, grants: () => [mesh.view.spawners.get(me.pubkey)].filter((grant) => grant !== undefined) }

  const feed: ThreadFeed = new ThreadFeed(me.pubkey, threads, async (child): Promise<string | undefined> => spawner?.folderOf(child))
  const handlers = createHandlers({ hello, info, mesh, threads, credentials, links, logins: new Logins(harnesses), spawner, delegation, parent: config.parent, bridge: config.bridge, updater })
  const route = createChannelRouter({
    me,
    parent: config.parent,
    mesh,
    peers,
    serve: {
      control: (channel, origin) => serveRpc(channel, handlers, { pubkey: origin, get admin() { return mesh.view.isAdmin(origin) } }),
      events: (channel, threadId) => threads.subscribe(threadId, channel),
      threads: (channel) => feed.serve(channel),
      childThreads: (channel, child) => feed.attachChild(channel, child),
      ssh: ssh && ((channel) => ssh.accept(channel)),
    },
    wake: spawner && ((target) => spawner.wake(target)),
  })
  peers.onpeer = (peer) => {
    peer.onchannel = (channel) => route(channel, peer.pubkey)
  }

  let adopted = false
  mesh.onchange = (view) => {
    peers.prune((pubkey) => view.isMember(pubkey))
    peers.reconsider()
    void ssh?.sync(view)
    if (adopted !== view.nodes.has(me.pubkey)) {
      adopted = !adopted
      console.log(adopted ? 'Adopted: this node is part of the mesh.' : 'No longer part of the mesh.')
      onadopted?.(adopted)
    }
  }

  await ssh?.start()
  mesh.start()
  peers.start()
  neighbors?.start()
  spawner?.start()
  // Restarting onto a new release cuts short whatever a thread here is doing: it waits for none to be
  updater?.start(() => threads.list().some((meta) => meta.activity !== 'idle'))

  // Until it is adopted, the node announces itself to the account
  const advert = { name: config.name, capabilities, sshKey: sshKey?.publicKey, version: VERSION }
  const advertise = () => {
    if (!adopted) relays.publish(createAdvert(advert, me, config.account)).catch(() => {})
  }
  advertise()
  const advertising = setInterval(advertise, ADVERT_INTERVAL_SECONDS * 1000)

  // A spawned child reports its threads to its parent, which passes them on to whoever's watching
  const stopReporting = config.parent ? reportToParent({ me: me.pubkey, parent: config.parent, peers, threads }) : () => {}

  // A spawned child starts its first thread straight away, whether or not anyone is watching. One too
  // big to come in its environment, it asks its parent for, until it has it
  let stopped = false
  if (config.bootThread && !threads.has(config.bootThread.threadId)) threads.create(config.bootThread, config.parent ?? me.pubkey)
  const bootId = config.bootThreadFromParent
  if (bootId && config.parent && !threads.has(bootId)) {
    const parent = config.parent
    void (async () => {
      for (let attempt = 0; !stopped && !threads.has(bootId); attempt++) {
        try {
          const client = await rpc(parent)
          const thread = await client.call('thread.boot', {}).finally(() => client.close())
          if (!stopped && !threads.has(bootId)) threads.create(thread, parent)
          return
        } catch (error) {
          if (attempt % 10 === 0) console.warn(`Couldn’t get this thread’s first message from the server yet: ${error instanceof Error ? error.message : error}`)
          await sleep(Math.min(1_000 * 2 ** attempt, 10_000))
        }
      }
    })()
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
    get adopted() { return adopted },
    stop: () => {
      stopped = true
      clearInterval(advertising)
      updater?.stop()
      neighbors?.stop()
      stopReporting()
      spawner?.stopSweeping()
      feed.stop()
      peers.stop()
      mesh.stop()
      threads.stop()
      ssh?.stop()
      local.close()
    },
  }
}

/** What an agent is told about starting threads of its own */
function spawnContext(cli: string, nodes: string[]): string {
  return [
    `You can hand work to a separate agent thread, which runs on its own and shows up in the user's app: \`${cli} spawn-thread "<what it should do>"\`.`,
    'Give it everything it needs in the prompt: it shares no memory with you. When it finishes, its reply arrives here as a message;',
    `add \`--wait\` to wait for the reply instead (for short tasks). \`${cli} thread-status [id]\` shows how the threads you started are doing.`,
    nodes.length > 0 ? `\`--on <node>\` runs it on another machine: ${nodes.join(', ')}.` : '',
    `Run \`${cli} spawn-thread\` without a prompt for every option.`,
  ].filter(Boolean).join(' ')
}
