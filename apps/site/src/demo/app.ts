import { computed } from 'vue'
import {
  generateKeypair, randomKey, RelayPool, RpcClient, sealRecord, toNpub,
  type Api, type Capability, type Channel, type NodeRecord, type Pubkey,
} from '@patisserie/core'

import { watchInUse } from '@/lib/in-use'
import type { PushBrowser } from '@/lib/push-browser'
import { pages, scene } from '@/scene'
import { App } from '@/services/app'
import { Composer } from '@/services/composer'
import { Connections, type ConnectionsDeps } from '@/services/connections'
import { Desktop } from '@/services/desktop'
import { Dictation } from '@/services/dictation'
import { Dev } from '@/services/dev'
import { Files } from '@/services/files'
import { Folders } from '@/services/folders'
import { Identity } from '@/services/identity'
import { Limits } from '@/services/limits'
import { Mesh } from '@/services/mesh'
import { Messages } from '@/services/messages'
import { Navigation } from '@/services/navigation'
import { Nostr } from '@/services/nostr'
import { Notifications } from '@/services/notifications'
import { Pairing } from '@/services/pairing'
import { Perf } from '@/services/perf'
import { Servers } from '@/services/servers'
import { Settings } from '@/services/settings'
import { Threads } from '@/services/threads'
import { UsageStats } from '@/services/usage'
import { Vault } from '@/services/vault'

import { MemoryRelay, MemoryStorage, pipe } from './memory'
import type { DemoServer } from './server'
import { cast } from './story'

/*
 * The app, put together as its own App.from does, but on nothing outside this page: storage and a relay
 * in memory, and servers that are scripts. Everything above that is the app's, so the demo looks and
 * works as the app does today.
 */

/** Connections to the servers in this page, where the app's would dial them over WebRTC */
class DemoConnections extends Connections {
  private readonly servers: Map<Pubkey, DemoServer>
  private readonly open = new Map<Pubkey, Promise<RpcClient<Api>>>()

  public constructor(deps: ConnectionsDeps, servers: Map<Pubkey, DemoServer>) {
    super(deps)
    this.servers = servers
  }

  public override rpc(node: Pubkey): Promise<RpcClient<Api>> {
    let client = this.open.get(node)
    if (!client) {
      client = this.channel(node, 'control').then((channel) => new RpcClient<Api>(channel))
      this.open.set(node, client)
      this.states.value[node] = 'connecting'
      client.then(() => (this.states.value[node] = 'connected'), () => (this.states.value[node] = 'offline'))
    }
    return client
  }

  public override async channel(node: Pubkey, label: string): Promise<Channel> {
    const server = this.servers.get(node)
    if (!server) throw new Error('This server only carries connections')
    const [here, there] = pipe(label)
    server.accept(there)
    return here
  }

  public override async verify(node: Pubkey): Promise<boolean> {
    return this.servers.has(node)
  }

  public override drop(): void {}
  public override async wake(): Promise<void> {}
}

/** Notifications belong to the app: the demo has none */
const noPush: PushBrowser = {
  missing: 'browser',
  permission: () => 'default',
  ask: async () => 'default',
  subscription: async () => undefined,
  subscribe: async () => { throw new Error('There are no notifications in the demo') },
  unsubscribe: async () => {},
  clear: async () => {},
}

export type DemoOptions = {
  theme: 'light' | 'dark' | 'system'
  /** How many times faster than usual agents work */
  pace?: number
  /** The thread that's open to begin with */
  thread?: string
}

export async function demoApp({ theme, pace, thread }: DemoOptions): Promise<{ app: App; start: () => void }> {
  const [account, device, workstation, mac] = [generateKeypair(), generateKeypair(), generateKeypair(), generateKeypair()]
  const meshKey = randomKey()
  const { servers: made, first, start } = await cast({ workstation: workstation.pubkey, mac: mac.pubkey }, pace)

  // The mesh, as the account and this device would have written it
  const relay = new MemoryRelay()
  await relay.publish(sealRecord({ type: 'delegation', subject: device.pubkey, role: 'admin', name: 'This browser' }, account, account.pubkey, [meshKey]))
  const node = (subject: Pubkey, name: string, capabilities: Capability[]): NodeRecord => ({ type: 'node', subject, name, capabilities, tags: [] })
  for (const { server, name } of made) {
    await relay.publish(sealRecord(node(server.id, name, server.info.capabilities), device, account.pubkey, [meshKey]))
    await relay.publish(sealRecord({ type: 'delegation', subject: server.id, role: 'spawner' }, device, account.pubkey, [meshKey]))
  }
  await relay.publish(sealRecord({ type: 'link', from: workstation.pubkey, to: mac.pubkey }, device, account.pubkey, [meshKey]))

  const settings = await Settings.from({ storage: new MemoryStorage({ theme }) })
  const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  const identity = await Identity.from({
    storage: new MemoryStorage({
      account: { id: toNpub(account.pubkey), pubkey: account.pubkey, createdAt: Date.now() },
      keys: { device: hex(device.secret), meshKeys: [hex(meshKey)] },
    }),
    relays: relay,
    settings,
    openRelays: () => Object.assign(new MemoryRelay(), { close: () => {} }),
  })

  const mesh = new Mesh({ relays: relay, identity })
  const connections = new DemoConnections({ relays: relay, identity, mesh }, new Map(made.map(({ server }) => [server.id, server])))
  const servers = new Servers({ mesh, connections })
  const vault = new Vault({ relays: relay, identity, mesh, servers, connections })
  const pairing = new Pairing({ relays: relay, identity, mesh, vault, settings })
  const threads = await Threads.from({ storage: new MemoryStorage(), servers, connections })
  const folders = new Folders({ servers, connections, threads, settings })
  const limits = new Limits({ servers, connections })
  const messages = await Messages.from({ storage: new MemoryStorage(), threads, servers, connections })
  const usage = new UsageStats({ servers, connections, messages })
  const composer = await Composer.from({ storage: new MemoryStorage(), servers, threads })
  // Without an engine: a landing page has no business with the visitor's microphone
  const dictation = new Dictation({ composer })
  const navigation = await Navigation.from({ scene, pages, isDesktop: settings.isDesktop })
  const dev = new Dev({ settings, threads, servers, messages })
  const perf = new Perf({ settings, scene })
  const desktop = new Desktop({ identity, mesh, settings })
  const files = new Files({ storage: new MemoryStorage(), threads, servers, connections, desktop, localCopy: (threadId, path) => messages.localCopy(threadId, path) })
  const nostr = new Nostr({ relays: new RelayPool([]), identity, mesh, connections })
  const notifications = await Notifications.from({
    storage: new MemoryStorage(), browser: noPush, mesh, servers, connections, threads,
    inUse: watchInUse(), inChat: computed(() => navigation.current.value === 'chat'), showChat: () => navigation.home(),
  })

  const opened = thread ?? first
  await until(() => threads.get(opened) !== undefined)
  threads.select(opened)
  return { app: new App({ settings, identity, mesh, connections, servers, vault, pairing, threads, folders, limits, usage, files, messages, composer, dictation, navigation, dev, perf, desktop, nostr, notifications }), start }
}

async function until(done: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !done() && Date.now() < end;) await new Promise((resolve) => setTimeout(resolve, 10))
}
