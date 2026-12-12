#!/usr/bin/env -S npx tsx
/*
 * Smoke test for the Docker setup: `npm run smoke` (from orchestrator/)
 *
 * Brings up the compose stack (with its local relay) for a throwaway account, then plays the admin:
 * adopts the orchestrator, spawns a thread container, reaches it through the orchestrator, watches
 * the thread start, and stops it again. The thread's turn fails unless credentials are set in the
 * environment (CLAUDE_CODE_OAUTH_TOKEN, say); either way it shows the whole path works.
 *
 * Needs the images built first: `docker compose --profile build build`, with any .env.
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import {
  advertFilter, eventsChannel, generateKeypair, MeshSync, Peers, randomKey, readAdvert, RelayPool, RpcClient, sealRecord,
  type Api, type SeenAdvert, type StreamMessage,
} from '@patisserie/core'

const PROJECT = 'patisserie-smoke'
const RELAY = 'ws://localhost:7777'
const root = join(import.meta.dirname, '..')

const account = generateKeypair()
const device = generateKeypair()
const meshKey = randomKey()
// Inside the repository rather than /tmp: a snap-packaged Docker can't see /tmp
mkdirSync(join(root, '.smoke'), { recursive: true })
const codeDir = mkdtempSync(join(root, '.smoke', 'run-'))
mkdirSync(join(codeDir, 'project'))
const envFile = join(codeDir, '.env')
writeFileSync(envFile, [
  `MESHD_ACCOUNT=${account.pubkey}`,
  'MESHD_RELAYS=ws://relay:8080',
  `CODE_DIR=${codeDir}`,
  `CLAUDE_CODE_OAUTH_TOKEN=${process.env.CLAUDE_CODE_OAUTH_TOKEN ?? ''}`,
].join('\n'))

const compose = (...args: string[]) => {
  const result = spawnSync('docker', ['compose', '-p', PROJECT, '--env-file', envFile, '--profile', 'local-relay', ...args], { cwd: root, stdio: 'inherit' })
  if (result.status !== 0) throw new Error(`docker compose ${args[0]} failed`)
}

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

const relays = new RelayPool([RELAY])
const admin = new MeshSync({ relays, me: device, account: account.pubkey, meshKeys: [meshKey] })
const peers = new Peers({
  me: device,
  relays,
  createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
  iceServers: () => [],
  accept: () => false,
})

let failed = false
let spawned: string | undefined
try {
  step('Starting the stack')
  compose('up', '-d', 'relay', 'docker', 'orchestrator')
  await waitFor('the relay', () => new Promise<boolean>((resolve) => {
    const socket = new WebSocket(RELAY)
    socket.onopen = () => (socket.close(), resolve(true))
    socket.onerror = () => resolve(false)
  }))

  step('Appointing this script as an admin device')
  await relays.publish(sealRecord({ type: 'delegation', subject: device.pubkey, role: 'admin', name: 'smoke test' }, account, account.pubkey, [meshKey]))
  admin.start()
  peers.start()

  step('Adopting the orchestrator')
  const adverts: SeenAdvert[] = []
  relays.subscribe(advertFilter(account.pubkey), (event) => {
    const advert = readAdvert(event)
    if (advert) adverts.push(advert)
  })
  const advert = await waitFor('its advert', () => adverts.find((candidate) => candidate.capabilities.includes('spawn')))
  console.log(`  ${advert.name} · ${advert.fingerprint} · ${advert.capabilities.join(', ')}`)
  await admin.publish({ type: 'node', subject: advert.pubkey, name: advert.name, capabilities: advert.capabilities, tags: [], sshKey: advert.sshKey })
  await admin.publish({ type: 'delegation', subject: advert.pubkey, role: 'spawner' })
  await admin.shareKey(advert.pubkey)

  const rpc = await waitFor('a connection', async () => {
    const client = new RpcClient<Api>(await peers.open(advert.pubkey, 'control'))
    await client.call('peer.info')
    return client
  })
  const info = await rpc.call('peer.info')
  console.log(`  connected · harnesses: ${info.harnesses.map((harness) => `${harness.id}${harness.authed ? '' : ' (not signed in)'}`).join(', ')}`)

  step('Spawning a thread container')
  const threadId = crypto.randomUUID()
  const child = await rpc.call('spawn.thread', {
    threadId, cwd: '/code/project', harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'Say hello.' }],
  })
  spawned = child.node
  console.log(`  child ${child.node.slice(0, 12)}…`)

  step('Waiting for the child to come up')
  const childRpc = await waitFor('the child', async () => {
    const client = new RpcClient<Api>(await peers.open(child.node, 'control', advert.pubkey))
    await client.call('peer.info')
    return client
  }, 120_000)
  console.log(`  child is ${(await childRpc.call('peer.info')).name}`)

  // As the app does: from the orchestrator, which keeps the child's thread, never the child
  step('Following the thread through the orchestrator')
  const events: StreamMessage[] = []
  const channel = await peers.open(advert.pubkey, eventsChannel(threadId))
  channel.onmessage = (data) => events.push(JSON.parse(String(data)))
  await channel.send(JSON.stringify({ sinceSeq: 0 }))
  const ended = await waitFor('the first turn to end', () => events.find((event) => event.type === 'turn.completed'), 180_000)
  console.log(`  turn ${ended.type === 'turn.completed' ? `${ended.status}${ended.error ? `: ${ended.error.split('\n')[0]}` : ''}` : ''}`)

  step('Stopping the child')
  await rpc.call('spawn.stop', { node: child.node })
  if (admin.view.nodes.has(child.node) || admin.view.revoked.has(child.node)) throw new Error('A private child reached Nostr')
  console.log('\n✓ The Docker path works end to end')
} catch (error) {
  failed = true
  console.error(`\n✗ ${error instanceof Error ? error.message : error}`)
  spawnSync('docker', ['compose', '-p', PROJECT, '--env-file', envFile, 'logs', '--tail', '40', 'orchestrator'], { cwd: root, stdio: 'inherit' })
} finally {
  peers.stop()
  admin.stop()
  // Only what this run made: the shared harness and Codex volumes belong to the real stack
  if (spawned) spawnSync('sh', ['-c', `docker rm -f $(docker ps -aq --filter label=patisserie.node=${spawned}) 2>/dev/null`], { stdio: 'ignore' })
  compose('down')
  spawnSync('docker', ['volume', 'rm', `${PROJECT}_orchestrator`], { stdio: 'ignore' })
  rmSync(codeDir, { recursive: true, force: true })
  process.exit(failed ? 1 : 0)
}
