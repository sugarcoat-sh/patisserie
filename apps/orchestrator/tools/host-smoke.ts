#!/usr/bin/env -S npx tsx
/*
 * Smoke test for an orchestrator on this machine: `npm run smoke:local -- [host|docker|apple]`
 *
 * Runs a relay in this process and the built orchestrator (`npm run build` first) with the given
 * runtime, then plays the admin: adopts it, spawns a thread, reaches the child through it, waits
 * for the first turn to end, and stops the child. HOME is a scratch folder, so the harnesses find
 * no sign-in and the turn fails straight away: nothing is spent, and the whole path still runs.
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import {
  advertFilter, eventsChannel, generateKeypair, MeshSync, Peers, randomKey, readAdvert, RelayPool, RpcClient, sealRecord,
  type Api, type SeenAdvert, type StreamMessage,
} from '@patisserie/core'
import { startRelay } from '@patisserie/core/dev-relay'

const runtime = process.argv[2] ?? 'host'
const root = join(import.meta.dirname, '..')
const scratch = mkdtempSync(join(process.env.SMOKE_DIR ?? tmpdir(), 'patisserie-smoke-'))
const home = join(scratch, 'home')
const project = join(scratch, 'project')
mkdirSync(home)
mkdirSync(project)
// A repository, so the thread's checkpoints write into it: what they write must be ours, not root's
execFileSync('git', ['init', '-q', project])

const step = (text: string) => console.log(`\n▸ ${text}`)
const waitFor = async <T>(what: string, check: () => T | undefined | false | Promise<T | undefined | false>, timeoutMs = 60_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const value = await check()
      if (value) return value
    } catch {
      // Not yet
    }
    await sleep(500)
  }
  throw new Error(`Timed out waiting for ${what}`)
}

const relay = await startRelay(0)
// Containers reach the relay at this machine's own address: 127.0.0.1 in a container is the container
const lanAddress = Object.values(networkInterfaces()).flat().find((entry) => entry && entry.family === 'IPv4' && !entry.internal)?.address
const relayUrl = `ws://${runtime === 'host' ? '127.0.0.1' : lanAddress ?? '127.0.0.1'}:${relay.port}`
const account = generateKeypair()
const device = generateKeypair()
const meshKey = randomKey()
const relays = new RelayPool([relayUrl])
const admin = new MeshSync({ relays, me: device, account: account.pubkey, meshKeys: [meshKey] })
const peers = new Peers({
  me: device,
  relays,
  createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
  iceServers: () => [],
  accept: () => false,
})

// Adverts aren't stored: listen before it starts
const adverts: SeenAdvert[] = []
relays.subscribe(advertFilter(account.pubkey), (event) => {
  const advert = readAdvert(event)
  if (advert) adverts.push(advert)
})

const output: string[] = []
const messages: Record<string, unknown>[] = []

/** The orchestrator, as the desktop app runs it (children stop with it and start again with it) */
const startOrchestrator = () => {
  const child = spawn(process.execPath, [join(root, 'dist', 'orchestrator.mjs')], {
  stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  env: {
    ...process.env,
    HOME: home,
    MESHD_ACCOUNT: account.pubkey,
    MESHD_RELAYS: relayUrl,
    MESHD_STUN: '',
    MESHD_NAME: 'smoke',
    MESHD_STATE_DIR: join(scratch, 'state'),
    MESHD_RUN_DIR: join(scratch, 'run'),
    MESHD_WORKSPACE: project,
    MESHD_RUNTIME: runtime,
    MESHD_RUNTIME_OWNER: 'smoke',
    MESHD_SUSPEND_CHILDREN: '1',
    MESHD_IMAGE_CONTEXT: process.env.MESHD_IMAGE_CONTEXT,
    CLAUDE_CODE_OAUTH_TOKEN: '',
    ANTHROPIC_API_KEY: '',
  },
  })
  for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding('utf8').on('data', (chunk: string) => output.push(chunk))
  child.on('message', (message) => messages.push(message as Record<string, unknown>))
  return child
}
const stopOrchestrator = async () => {
  if (orchestrator.exitCode !== null) return
  orchestrator.kill('SIGTERM')
  await new Promise((resolve) => orchestrator.once('exit', resolve))
}

step(`Starting an orchestrator with the ${runtime} runtime`)
let orchestrator = startOrchestrator()

let failed = false
try {
  const started = await waitFor('it to start', () => messages.find((message) => message.type === 'started'))
  console.log(`  ${String(started.pubkey).slice(0, 12)}… · ${started.fingerprint}`)

  step('Adopting it')
  await relays.publish(sealRecord({ type: 'delegation', subject: device.pubkey, role: 'admin', name: 'smoke test' }, account, account.pubkey, [meshKey]))
  admin.start()
  peers.start()
  const advert = await waitFor('its advert', () => adverts.find((candidate) => candidate.pubkey === started.pubkey))
  await admin.publish({ type: 'node', subject: advert.pubkey, name: advert.name, capabilities: advert.capabilities, tags: [], sshKey: advert.sshKey })
  await admin.publish({ type: 'delegation', subject: advert.pubkey, role: 'spawner' })
  await admin.shareKey(advert.pubkey)
  await waitFor('it to report being adopted', () => messages.some((message) => message.type === 'adopted' && message.adopted))

  const rpc = await waitFor('a connection', async () => {
    const client = new RpcClient<Api>(await peers.open(advert.pubkey, 'control'))
    await client.call('peer.info')
    return client
  })
  console.log(`  connected · ${(await rpc.call('peer.info')).capabilities.join(', ')}`)

  step('Spawning a thread')
  const threadId = crypto.randomUUID()
  const child = await rpc.call('spawn.thread', { threadId, cwd: project, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'Say hello.' }] })
  console.log(`  child ${child.node.slice(0, 12)}…`)

  step('Waiting for the child to come up')
  const childRpc = await waitFor('the child', async () => {
    const client = new RpcClient<Api>(await peers.open(child.node, 'control', advert.pubkey))
    await client.call('peer.info')
    return client
  }, runtime === 'host' ? 60_000 : 600_000)
  const childInfo = await childRpc.call('peer.info')
  console.log(`  child is ${childInfo.name}, working in ${childInfo.workspace}`)

  // As the app does: from the orchestrator, which keeps the child's thread, never the child
  step('Following the thread through the orchestrator')
  const events: StreamMessage[] = []
  const channel = await peers.open(advert.pubkey, eventsChannel(threadId))
  channel.onmessage = (data) => events.push(JSON.parse(String(data)))
  await channel.send(JSON.stringify({ sinceSeq: 0 }))
  const ended = await waitFor('the first turn to end', () => events.find((event) => event.type === 'turn.completed'), 120_000)
  console.log(`  turn ${ended.type === 'turn.completed' ? `${ended.status}${ended.error ? `: ${ended.error.split('\n')[0]}` : ''}` : ''}`)

  // Everything the thread wrote in the folder (its checkpoints' objects and refs) is ours, as on any runtime
  const owned = (path: string): string[] => [path, ...(statSync(path).isDirectory() ? readdirSync(path).flatMap((name) => owned(join(path, name))) : [])]
  const files = owned(project)
  const notOurs = files.filter((path) => statSync(path).uid !== process.getuid?.())
  if (!files.some((path) => path.includes(join('refs', 'meshd')))) throw new Error('The thread made no checkpoint in the folder')
  if (notOurs.length > 0) throw new Error(`The thread left files that aren’t ours: ${notOurs.slice(0, 5).join(', ')}`)
  console.log(`  its ${files.length} files in the folder are all ours`)

  const listed = await rpc.call('spawn.list')
  console.log(`  listed: ${listed.map((entry) => `${entry.node.slice(0, 8)} ${entry.state}`).join(', ')}`)

  step('Quitting the orchestrator: its children stop too')
  await stopOrchestrator()
  messages.length = 0
  await waitFor('the child to be unreachable', async () => {
    try {
      await Promise.race([childRpc.call('peer.info'), sleep(3_000).then(() => { throw new Error('timeout') })])
      return false
    } catch {
      return true
    }
  }, 30_000)
  console.log('  child stopped')

  step('Starting it again: so do they')
  orchestrator = startOrchestrator()
  await waitFor('it to start', () => messages.find((message) => message.type === 'started'))
  const rpcAgain = await waitFor('a connection', async () => {
    const client = new RpcClient<Api>(await peers.open(advert.pubkey, 'control'))
    await client.call('peer.info')
    return client
  })
  const back = await waitFor('the child to come back', async () => {
    const client = new RpcClient<Api>(await peers.open(child.node, 'control', advert.pubkey))
    return (await client.call('peer.info')).name
  }, 120_000)
  console.log(`  ${back} is back`)

  step('Stopping the child')
  await rpcAgain.call('spawn.stop', { node: child.node })
  if (admin.view.nodes.has(child.node) || admin.view.revoked.has(child.node)) throw new Error('A private child reached Nostr')
  await waitFor('it to be gone', async () => (await rpcAgain.call('spawn.list')).length === 0)
  console.log(`\n✓ The ${runtime} runtime works end to end`)
} catch (error) {
  failed = true
  console.error(`\n✗ ${error instanceof Error ? error.message : error}\n\n--- orchestrator ---\n${output.join('').split('\n').slice(-40).join('\n')}`)
} finally {
  await stopOrchestrator()
  peers.stop()
  admin.stop()
  await relay.stop()
  rmSync(scratch, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
