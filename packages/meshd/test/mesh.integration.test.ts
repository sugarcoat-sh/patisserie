import { afterAll, beforeAll, expect, test } from 'vitest'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { RTCPeerConnection } from 'node-datachannel/polyfill'

import {
  advertFilter, eventsChannel, THREADS_CHANNEL, THREADS_SINCE_CHANNEL, USAGE_CHANNEL, generateKeypair, MeshSync, Peers, randomKey, readAdvert, RelayPool, RpcClient, sealRecord,
  type Api, type Envelope, type SeenAdvert, type SpawnedChild, type StreamMessage, type ThreadMeta, type ThreadsMessage, type ThreadsNews, type UsageNews, type UserInput,
} from '@patisserie/core'

import { callLocal } from '../src/local'
import { configFromEnv, startMeshd, type ContainerRuntime, type HarnessAdapter, type HarnessEvent } from '../src'
import { AsyncQueue } from '../src/async-queue'
import { platformKey } from '../src/harness/versions'
import { AST_GREP_VERSION } from '../src/lint/linter'
import { sleep } from '../src/platform'
import { startRelay } from '@patisserie/core/dev-relay'

/*
 * The whole path, in one process: a node advertises, an admin adopts it over Nostr, connects over
 * WebRTC and runs a thread; then the node spawns a child (with a fake container runtime), and the
 * admin follows and drives the child's thread through the node, never the child itself.
 */

/** Replies "echo: <input>" and ends the turn */
const echoHarness: HarnessAdapter = {
  id: 'claude',
  supports: { steer: false, approvals: false, resume: false },
  probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: echoHarness.supports }),
  start: () => {
    const events = new AsyncQueue<HarnessEvent>()
    return {
      events,
      resumeToken: undefined,
      send: (input: UserInput[]) => {
        const text = `echo: ${input.map((part) => (part.type === 'text' ? part.text : '')).join('')}`
        const item = { id: crypto.randomUUID(), kind: 'assistant_message' as const, status: 'in_progress' as const, text: '' }
        events.push({ type: 'item.started', item })
        events.push({ type: 'item.delta', itemId: item.id, field: 'text', chunk: text })
        events.push({ type: 'item.completed', item: { ...item, status: 'completed', text } })
        events.push({ type: 'turn.ended', status: 'completed' })
      },
      interrupt: async () => {},
      respond: () => {},
      close: () => events.end(),
    }
  },
}

/** What the server runs of the echo harness, as kept up to date (see HarnessUpdates) */
const serverEcho: HarnessAdapter = {
  ...echoHarness,
  updates: { package: 'echo', current: () => ({ version: '2.0.0' }), pick: () => undefined },
}
/** What a container was told its server runs, which is newer than its own: it would install it, if it could */
const toldToRun: string[][] = []
const childEcho: HarnessAdapter = {
  ...echoHarness,
  updates: { package: 'echo', current: () => ({ version: '1.0.0' }), pick: (versions) => void toldToRun.push(versions) },
}

const relay = await startRelay(0)
const relayUrl = `ws://localhost:${relay.port}`
const account = generateKeypair()
const device = generateKeypair()
const meshKey = randomKey()
const relays = new RelayPool([relayUrl])
const stops: (() => void)[] = []

const admin = new MeshSync({ relays, me: device, account: account.pubkey, meshKeys: [meshKey] })
const peers = new Peers({
  me: device,
  relays,
  createConnection: (config) => new RTCPeerConnection(config) as unknown as globalThis.RTCPeerConnection,
  iceServers: () => [],
  accept: () => false,
})

const nodeEnv = async (name: string, extra: Record<string, string> = {}) => {
  const dir = await mkdtemp(join(tmpdir(), `meshd-${name}-`))
  return configFromEnv({
    MESHD_ACCOUNT: account.pubkey, MESHD_RELAYS: relayUrl, MESHD_NAME: name, MESHD_STUN: '', MESHD_SSH: '0',
    MESHD_STATE_DIR: join(dir, 'state'), MESHD_RUN_DIR: join(dir, 'run'), MESHD_WORKSPACE: dir, ...extra,
  })
}

/** Runs each "container" as another meshd in this process */
const children: SpawnedChild[] = []
const childNodes: Awaited<ReturnType<typeof startMeshd>>[] = []
const childRunDirs: string[] = []
const childEnvs: Record<string, string>[] = []
const inProcessRuntime: ContainerRuntime = {
  run: async (child) => {
    childEnvs.push(child.env)
    const config = await nodeEnv('child', child.env)
    childRunDirs.push(config.runDir)
    const bootThread = config.bootThread && { ...config.bootThread, cwd: config.workspace }
    const node = await startMeshd({ ...config, bootThread }, { harnesses: [childEcho] })
    childNodes.push(node)
    stops.push(node.stop)
    children.push({ node: child.node, threadId: child.threadId, state: 'running', folder: child.folder })
  },
  stop: async () => {},
  list: async () => children,
  // In the thread's own folder, as they run here: /workspace, where a container has it, may be this repository
  workspaceFor: (folder) => folder,
}

const waitFor = async <T>(check: () => T | undefined | false, timeoutMs = 15_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = check()
    if (value) return value
    await sleep(50)
  }
  throw new Error('Timed out')
}

/** Keep trying until it works: a freshly adopted node only accepts us once it has read the mesh */
const retry = async <T>(attempt: () => Promise<T>, timeoutMs = 20_000): Promise<T> => {
  const deadline = Date.now() + timeoutMs
  while (true) {
    try {
      return await attempt()
    } catch (error) {
      if (Date.now() > deadline) throw error
      await sleep(200)
    }
  }
}

/**
 * A thread's events, followed as the app does: when the channel closes (a node that has only just
 * started closes it while it hasn't read the mesh yet, so it can't tell we're an admin), open it
 * again and carry on from the last event
 */
const follow = (open: () => Promise<Awaited<ReturnType<typeof peers.open>>>) => {
  const received: StreamMessage[] = []
  let lastSeq = 0
  const run = async () => {
    while (!stopped) {
      const channel = await retry(open).catch(() => null)
      if (!channel) continue
      channel.onmessage = (data) => {
        const message = JSON.parse(String(data)) as StreamMessage
        if ('seq' in message) {
          if (message.seq <= lastSeq) return
          lastSeq = message.seq
        }
        received.push(message)
      }
      await channel.send(JSON.stringify({ sinceSeq: lastSeq })).catch(() => {})
      await channel.closed
      await sleep(250)
    }
  }
  void run()
  return received
}
let stopped = false

beforeAll(async () => {
  // The account appoints this device as an admin; the device keeps the mesh key for itself
  await relays.publish(sealRecord({ type: 'delegation', subject: device.pubkey, role: 'admin' }, account, account.pubkey, [meshKey]))
  admin.start()
  peers.start()
})

afterAll(() => {
  stopped = true
  stops.forEach((stop) => stop())
  peers.stop()
  admin.stop()
  relay.stop()
})

test('adopt a node, run a thread on it, then on a child it spawns', async () => {
  const adverts = new Map<string, SeenAdvert>()
  stops.push(relays.subscribe(advertFilter(account.pubkey), (event) => {
    const advert = readAdvert(event)
    if (advert) adverts.set(advert.name, advert)
  }))

  const node = await startMeshd(await nodeEnv('orchestrator'), { runtime: inProcessRuntime, harnesses: [serverEcho] })
  stops.push(node.stop)
  const advert = await waitFor(() => adverts.get('orchestrator'))
  expect(advert.capabilities).toContain('spawn')

  // Adopt: a node record, the mesh key, and a grant to spawn
  await admin.publish({ type: 'node', subject: advert.pubkey, name: advert.name, capabilities: advert.capabilities, tags: [] })
  await admin.publish({ type: 'delegation', subject: advert.pubkey, role: 'spawner' })
  await admin.shareKey(advert.pubkey)
  await waitFor(() => admin.view.spawners.has(advert.pubkey))

  // WebRTC can open before the node has read our delegation. Include the first read-only
  // request in the readiness check, without replaying any writes.
  const { rpc, status } = await retry(async () => {
    const rpc = new RpcClient<Api>(await peers.open(advert.pubkey, 'control'))
    try {
      return { rpc, status: await rpc.call('harness.updates.status') }
    } catch (error) {
      rpc.close()
      throw error
    }
  })
  expect((await rpc.call('peer.info')).name).toBe('orchestrator')

  // It notifies devices, once they've said where: this one hasn't
  expect(advert.capabilities).toContain('push')
  await rpc.call('push.presence', { window: 'w', active: true })
  await expect(rpc.call('push.test')).rejects.toThrow('hasn’t turned notifications on')

  // It keeps its harness CLIs up to date, and says which versions it runs; only its containers may ask to run the same
  expect(advert.capabilities).toContain('harness-updates')
  expect(status).toMatchObject({ auto: true, state: 'idle', harnesses: [{ harness: 'claude', current: '2.0.0', available: false }] })
  await expect(rpc.call('harness.versions', {})).rejects.toThrow(/thread container/)

  // The thread list, pushed: every thread under the node (its own and its children's), by node
  const listed = new Map<string, { node: string; meta: ThreadMeta }>()
  const threadsChannel = await peers.open(advert.pubkey, THREADS_CHANNEL)
  threadsChannel.onmessage = (data) => {
    const message = JSON.parse(String(data)) as ThreadsMessage
    for (const meta of message.type === 'threads' ? message.threads : [message.meta]) listed.set(meta.id, { node: message.node, meta })
  }

  // And from where it was left, for an app that comes back: all of it at first, then nothing it has already
  expect(advert.capabilities).toContain('threads-since')
  expect(await rpc.call('peer.ping')).toBeNull()
  const since = async (cursor?: string) => {
    const channel = await peers.open(advert.pubkey, THREADS_SINCE_CHANNEL)
    const news = new Promise<ThreadsNews>((resolve) => (channel.onmessage = (data) => resolve(JSON.parse(String(data)))))
    await channel.send(JSON.stringify({ cursor }))
    return news.finally(() => channel.close())
  }
  const start = await since()
  expect(start.messages).toMatchObject([{ type: 'threads', threads: [] }])

  // What's used, pushed as each turn ends, its own threads' and its children's
  expect(advert.capabilities).toContain('usage-live')
  const spent: string[] = []
  const usageChannel = await peers.open(advert.pubkey, USAGE_CHANNEL)
  usageChannel.onmessage = (data) => spent.push(...((JSON.parse(String(data)) as UsageNews).turns?.turns ?? []).map((turn) => turn.threadId))
  await usageChannel.send(JSON.stringify({}))

  // A thread on the node itself
  const threadId = crypto.randomUUID()
  const workspace = (await rpc.call('peer.info')).workspace
  // A repository, so turns are snapshotted (but for what this server keeps there)
  execFileSync('git', ['init', '-q'], { cwd: workspace })
  writeFileSync(join(workspace, '.gitignore'), 'state\nrun\n')
  await rpc.call('thread.create', { threadId, cwd: workspace, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'hi' }] })
  expect((await since(start.cursor)).messages).toMatchObject([{ type: 'threads', threads: [{ id: threadId }] }])
  const events = follow(() => peers.open(advert.pubkey, eventsChannel(threadId)))
  await waitFor(() => events.some((event) => event.type === 'turn.completed'))
  const reply = events.find((event): event is Envelope => event.type === 'item.completed' && event.item.kind === 'assistant_message')
  expect(reply?.type === 'item.completed' && reply.item.kind === 'assistant_message' && reply.item.text).toBe('echo: hi')
  await waitFor(() => listed.get(threadId)?.meta.activity === 'idle' && listed.get(threadId)!.meta.headSeq > 1)
  expect(listed.get(threadId)?.node).toBe(advert.pubkey)
  await waitFor(() => spent.includes(threadId))

  // Archived, it says so, now and to whoever follows the list later
  await rpc.call('thread.update', { threadId, archived: true })
  await waitFor(() => listed.get(threadId)?.meta.archived)
  const later = new Map<string, ThreadMeta>()
  const again = await peers.open(advert.pubkey, THREADS_CHANNEL)
  again.onmessage = (data) => {
    const message = JSON.parse(String(data)) as ThreadsMessage
    for (const meta of message.type === 'threads' ? message.threads : [message.meta]) later.set(meta.id, meta)
  }
  await waitFor(() => later.get(threadId)?.archived)
  again.close()

  // Secrets, from the vault: one for the folder threads work in, one for somewhere else
  expect((await rpc.call('peer.info')).capabilities).toContain('secrets')
  // …and home files the same way
  await rpc.call('creds.push', {
    env: {},
    secrets: [{ name: 'DEPLOY_TOKEN', value: 'deploy_value', folders: [workspace] }, { name: 'ELSEWHERE', value: 'elsewhere_value', folders: ['/nowhere'] }],
    files: [{ path: '~/.claude/settings.json', content: '{}', folders: [workspace] }, { path: '~/.elsewhere', content: 'x', folders: ['/nowhere'] }],
    // …and MCP servers, and skills
    mcpServers: [{ name: 'here', transport: { type: 'http', url: 'https://here.example', headers: { Authorization: '${DEPLOY_TOKEN}' } }, folders: [workspace] }, { name: 'elsewhere', transport: { type: 'stdio', command: 'x' }, folders: ['/nowhere'] }],
    skills: [{ name: 'greet', description: 'Greets', hash: 'h', files: [{ path: 'SKILL.md', content: 'hi' }], folders: [workspace] }, { name: 'elsewhere', description: '', hash: 'e', files: [], folders: ['/nowhere'] }],
    revision: 3, skillsRevision: 3,
  })
  const withSecrets = await rpc.call('peer.info')
  expect(withSecrets.capabilities).toEqual(expect.arrayContaining(['mcp', 'skills']))
  expect(withSecrets).toMatchObject({ vaultRevision: 3, skillsRevision: 3 })
  expect(withSecrets.secrets).toEqual(['DEPLOY_TOKEN', 'ELSEWHERE'])
  expect(withSecrets.files).toEqual(['~/.claude/settings.json', '~/.elsewhere'])
  // Its "containers" are processes on this machine: they never write home files
  expect(withSecrets.isolated).toBe(false)

  // A thread in its own container. The node answers for it: it's listed as soon as it's spawned
  expect((await rpc.call('peer.info')).capabilities).toContain('children')
  const childThread = crypto.randomUUID()
  const child = await rpc.call('spawn.thread', { threadId: childThread, cwd: workspace, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'from a child' }] })
  await waitFor(() => listed.get(childThread)?.node === child.node)
  await waitFor(() => admin.view.nodes.get(child.node)?.parent === advert.pubkey)

  // Its events come from the node, which keeps what the child sends it
  const childEvents = follow(() => peers.open(advert.pubkey, eventsChannel(childThread)))
  await waitFor(() => childEvents.some((event) => event.type === 'turn.completed'))
  const childReply = childEvents.find((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message')
  expect(childReply?.type === 'item.completed' && childReply.item.kind === 'assistant_message' && childReply.item.text).toBe('echo: from a child')

  // The container asked its server which versions to run, before its first turn
  expect(toldToRun[0]).toEqual(['2.0.0'])

  // The child's thread reached the list through the parent, without asking
  await waitFor(() => listed.get(childThread)?.node === child.node && listed.get(childThread)!.meta.activity === 'idle')
  await waitFor(() => spent.includes(childThread))

  // The container got the secret for its folder from its server (not in its environment, where its agent would see it), and not the other
  expect(JSON.stringify(childEnvs[0])).not.toContain('deploy_value')
  const childSocket = join(childRunDirs[0]!, 'meshd.sock')
  const tokenFile = await callLocal(childSocket, 'request-secret', [childThread, 'DEPLOY_TOKEN', 'deploying'])
  expect(readFileSync(tokenFile, 'utf8')).toBe('deploy_value')
  // Home files for its folder too, kept to write if it were in a container of its own (it isn't, so it doesn't)
  expect(JSON.parse(readFileSync(join(childRunDirs[0]!, 'files.json'), 'utf8'))).toEqual([{ path: '~/.claude/settings.json', content: '{}', folders: [workspace] }])
  // Its MCP servers too, still naming their secrets, and its skills, written out for its thread
  expect(JSON.parse(readFileSync(join(childRunDirs[0]!, 'mcp-servers.json'), 'utf8')).map((server: { name: string }) => server.name)).toEqual(['here'])
  expect(JSON.parse(readFileSync(join(childRunDirs[0]!, 'skills.json'), 'utf8')).map((skill: { name: string }) => skill.name)).toEqual(['greet'])
  expect(childEnvs[0]).not.toHaveProperty('MESHD_ISOLATED')
  // Nor an Antigravity folder to share: its threads use the user's own sign-in, on this machine
  expect(childEnvs[0]).not.toHaveProperty('MESHD_ANTIGRAVITY_DIR')

  // Its agent asks for one it doesn't have: the request reaches the device through the node, and the answer goes back the same way
  const asking = callLocal(childSocket, 'request-secret', [childThread, 'ELSEWHERE', 'to reach the other place'])
  const request = await waitFor(() => childEvents.find((event) => event.type === 'secret.requested'))
  expect(request).toMatchObject({ name: 'ELSEWHERE', reason: 'to reach the other place' })
  await rpc.call('secret.provide', { threadId: childThread, requestId: request.type === 'secret.requested' ? request.requestId : '', value: 'given_value' })
  expect(readFileSync(await asking, 'utf8')).toBe('given_value')
  await waitFor(() => childEvents.some((event) => event.type === 'secret.resolved' && event.provided))
  expect(JSON.stringify(childEvents)).not.toContain('given_value')
  const resolved = childEvents.find((event) => event.type === 'secret.resolved')
  await waitFor(() => resolved && 'seq' in resolved && listed.get(childThread)!.meta.headSeq >= resolved.seq)

  // Its agent asks the user a question (`meshd ask-user`): the answer goes back through the node the same way
  const questioning = callLocal(childSocket, 'ask-user', [childThread, '--option', 'Staging', '--option', 'Production', 'Where to?'])
  const question = await waitFor(() => childEvents.find((event) => event.type === 'question.asked'))
  expect(question).toMatchObject({ questions: [{ question: 'Where to?', options: [{ label: 'Staging' }, { label: 'Production' }] }] })
  await rpc.call('question.answer', { threadId: childThread, requestId: question.type === 'question.asked' ? question.requestId : '', answers: { answer: ['Staging'] } })
  expect(await questioning).toBe('The user answered: Staging')
  const answered = await waitFor(() => childEvents.find((event) => event.type === 'question.answered'))
  await waitFor(() => 'seq' in answered && listed.get(childThread)!.meta.headSeq >= answered.seq)

  // The next message goes to the node too, which passes it on
  const sent = await rpc.call('turn.send', { threadId: childThread, turnId: crypto.randomUUID(), input: [{ type: 'text', text: 'again' }], basedOn: listed.get(childThread)!.meta.headSeq, mode: 'queue' })
  expect(sent).toEqual({ ok: true })
  await waitFor(() => childEvents.some((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message' && event.item.text === 'echo: again'))

  // A device that opens the thread only now gets all of it from the node
  const late = follow(() => peers.open(advert.pubkey, eventsChannel(childThread)))
  await waitFor(() => late.some((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message' && event.item.text === 'echo: again'))
  expect(late.filter((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message')).toHaveLength(2)

  // A first message too big for a container's environment (a pasted image, say: Linux takes no
  // variable over 128 KiB) comes from the parent instead
  const bigThread = crypto.randomUUID()
  const big = 'x'.repeat(200 * 1024)
  const bigChild = await rpc.call('spawn.thread', { threadId: bigThread, cwd: workspace, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: big }] })
  await waitFor(() => admin.view.nodes.get(bigChild.node)?.parent === advert.pubkey)
  expect(admin.view.linked(bigChild.node, child.node)).toBe(true)
  expect(admin.view.linked(child.node, bigChild.node)).toBe(false)
  expect(node.relayWatch.log.some((entry) => entry.what === `link:${bigChild.node}:${child.node}`)).toBe(false)
  await waitFor(() => childNodes[0]?.adopted)
  expect(childNodes[0]!.relayWatch.log.filter((entry) => entry.kind === 30078 || entry.kind === 20078)).toEqual([])
  const stats = JSON.parse(await callLocal(childSocket, 'nostr-stats', []))
  expect(stats.sent.events).toBeGreaterThan(0)
  expect(stats.received.bytes).toBeGreaterThan(0)
  expect(stats.subscriptionRetries).toBe(0)
  const bigEvents = follow(() => peers.open(advert.pubkey, eventsChannel(bigThread)))
  const bigReply = await waitFor(() => bigEvents.find((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message'), 30_000)
  expect(bigReply.type === 'item.completed' && bigReply.item.kind === 'assistant_message' && bigReply.item.text).toBe(`echo: ${big}`)
  expect(childEnvs.at(-1)).toMatchObject({ MESHD_BOOT_THREAD_FROM_PARENT: bigThread })
  expect(childEnvs.at(-1)).not.toHaveProperty('MESHD_BOOT_THREAD')
  // Git works in the host's folder, though it isn't the container user's
  expect(childEnvs.at(-1)).toMatchObject({ GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' })
  // Only that child gets it
  await expect(rpc.call('thread.boot', {})).rejects.toThrow(/No first thread/)

  // The child's agent starts a thread of its own (`meshd spawn-thread`): its spawner starts it in another
  // container, the child's thread records it, and once it has replied, the reply comes back as a turn
  const socket = join(childRunDirs[0]!, 'meshd.sock')
  const started = await callLocal(socket, 'spawn-thread', [childThread, '--title', 'Helper', 'help', 'out'])
  expect(started).toMatch(/^Started thread “Helper” \(([0-9a-f-]+)\)/)
  const helperThread = /\(([0-9a-f-]+)\)/.exec(started)![1]!
  await waitFor(() => listed.get(childThread)?.meta.children?.some((entry) => entry.threadId === helperThread))
  await waitFor(() => listed.get(helperThread)?.meta.parent?.threadId === childThread && listed.get(helperThread)!.meta.lastTurn === 'completed')
  const report = await waitFor(() => childEvents.find((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message'
    && event.item.text.includes('[Thread “Helper”')), 30_000)
  expect(report.type === 'item.completed' && report.item.kind === 'assistant_message' && report.item.text).toContain('echo: help out')

  // And can ask how it's doing
  expect(await callLocal(socket, 'thread-status', [childThread, helperThread])).toContain('completed')

  // And give it more to do (`meshd send-thread`), in the same thread: waiting for the reply, which then
  // doesn't come back as a message too
  const waited = await callLocal(socket, 'send-thread', [childThread, '--wait', helperThread, 'look', 'again'])
  expect(waited).toContain('echo: [From the thread that started this one')
  expect(waited).toContain('look again')
  // Or not waiting: the reply comes back as a message, as the first did
  expect(await callLocal(socket, 'send-thread', [childThread, helperThread, 'one', 'more'])).toMatch(/^Sent to “Helper”/)
  const isReport = (event: StreamMessage, text: string) => event.type === 'item.completed' && event.item.kind === 'assistant_message'
    && event.item.text.includes('[Thread “Helper”') && event.item.text.includes(text)
  await waitFor(() => childEvents.some((event) => isReport(event, 'one more')), 30_000)
  expect(childEvents.filter((event) => isReport(event, 'look again'))).toHaveLength(0)
  expect(listed.get(helperThread)?.meta.parent?.threadId).toBe(childThread)
  // Only to threads it started
  await expect(callLocal(socket, 'send-thread', [childThread, bigThread, 'hi'])).rejects.toThrow(/didn’t start a thread/)
  // Someone else's thread can't be read by a node that didn't start it
  await expect(rpc.call('thread.childDone', { threadId: childThread, child: helperThread, status: 'completed', result: 'x' })).rejects.toThrow()

  // Archived through the node: archived for whoever follows the list from now on, and the child has it
  expect(await rpc.call('thread.update', { threadId: childThread, archived: true })).toMatchObject({ archived: true })
  await waitFor(() => listed.get(childThread)?.meta.archived)
  const afterwards = new Map<string, ThreadMeta>()
  const reopened = await peers.open(advert.pubkey, THREADS_CHANNEL)
  reopened.onmessage = (data) => {
    const message = JSON.parse(String(data)) as ThreadsMessage
    for (const meta of message.type === 'threads' ? message.threads : [message.meta]) afterwards.set(meta.id, meta)
  }
  await waitFor(() => afterwards.get(childThread)?.archived)
  await waitFor(() => childEvents.some((event) => event.type === 'thread.updated' && event.patch.archived === true))
  reopened.close()

  // Deleted through the node: the one on the node itself, and one in a container (which goes with it).
  // Whoever follows the list hears of it now, and a device that connects later is told it was deleted
  const deletedNow = new Set<string>()
  threadsChannel.onmessage = (data) => {
    const message = JSON.parse(String(data)) as ThreadsMessage
    if (message.type === 'threads') for (const { id } of message.deleted ?? []) deletedNow.add(id)
  }
  // Each one's snapshots leave the folder's repository with it, before its container goes if it's in one
  const snapshots = () => execFileSync('git', ['for-each-ref', 'refs/meshd/'], { cwd: workspace, encoding: 'utf8' }).split('\n').filter(Boolean).length
  expect(snapshots()).toBe(4)
  await rpc.call('thread.delete', { threadId })
  expect(snapshots()).toBe(2)
  await rpc.call('thread.delete', { threadId: bigThread })
  expect(snapshots()).toBe(0)
  await waitFor(() => deletedNow.has(threadId) && deletedNow.has(bigThread))
  await waitFor(() => admin.view.revoked.has(bigChild.node))
  // Deleting again is fine
  await rpc.call('thread.delete', { threadId: bigThread })

  const lateList = new Map<string, ThreadMeta>()
  const lateDeleted = new Set<string>()
  const lateChannel = await peers.open(advert.pubkey, THREADS_CHANNEL)
  lateChannel.onmessage = (data) => {
    const message = JSON.parse(String(data)) as ThreadsMessage
    if (message.type === 'threads') for (const { id } of message.deleted ?? []) lateDeleted.add(id)
    for (const meta of message.type === 'threads' ? message.threads : [message.meta]) lateList.set(meta.id, meta)
  }
  await waitFor(() => lateDeleted.has(threadId) && lateDeleted.has(bigThread))
  await sleep(300)
  expect(lateList.has(threadId) || lateList.has(bigThread)).toBe(false)
  expect(lateList.has(childThread)).toBe(true)
  lateChannel.close()

  // Link requests and rotation exercise the same child we just spawned.
  await checkLinks(advert.pubkey, child, childSocket, rpc)
}, 150_000)

async function checkLinks(orchestrator: SeenAdvert['pubkey'], child: SpawnedChild, socket: string, rpc: RpcClient<Api>) {
  // Within its spawner's reach: granted straight away
  const reply = await callLocal(socket, 'request-link', ['orchestrator', 'run the tests'])
  expect(reply).toContain('Linked')
  await waitFor(() => admin.view.linked(child.node, orchestrator))

  // Outside it: a request waits for an admin
  const outsider = generateKeypair()
  await admin.publish({ type: 'node', subject: outsider.pubkey, name: 'db', capabilities: [], tags: [] })
  await waitFor(() => admin.view.nodes.has(outsider.pubkey))
  await sleep(300)
  expect(await callLocal(socket, 'request-link', ['db'])).toContain('approve')
  await waitFor(() => admin.view.linkRequests.some(({ record }) => record.from === child.node && record.to === outsider.pubkey))

  // Revoke the outsider and rotate: the orchestrator reads records sealed with the new key
  await admin.publish({ type: 'revocation', subject: outsider.pubkey, at: Math.floor(Date.now() / 1000) })
  await sleep(100)
  await admin.rotate()
  await admin.publish({ type: 'delegation', subject: orchestrator, role: 'spawner', scope: { paths: ['/*'] } })
  const hello = await retry(async () => {
    const answer = await rpc.call('peer.hello', { version: 'test', capabilities: ['ui'] })
    if (!answer.grants[0]?.scope) throw new Error('not yet')
    return answer
  })
  expect(hello.grants[0]?.scope?.paths).toEqual(['/*'])
}

test('private children delegate across servers without relay membership, keys or signaling', async () => {
  const ssh = process.env.PATISSERIE_TEST_SSH === '1'
  const sockets = new Map<string, string>()
  const nodes = new Map<string, Awaited<ReturnType<typeof startMeshd>>>()
  const makeServer = async (name: string) => {
    const running = new Map<string, SpawnedChild>()
    const runtime: ContainerRuntime = {
      privateChildren: async () => true,
      exchange: (node, offer) => callLocal(sockets.get(node)!, 'child-offer', [offer]),
      list: async () => [...running.values()],
      run: async (child) => {
        expect(child.env).not.toHaveProperty('MESHD_MESH_KEY')
        expect(child.env).not.toHaveProperty('MESHD_RELAYS')
        const config = await nodeEnv('private', child.env)
        sockets.set(child.node, join(config.runDir, 'meshd.sock'))
        const bootThread = config.bootThread && { ...config.bootThread, cwd: config.workspace }
        const node = await startMeshd({ ...config, bootThread }, { harnesses: [echoHarness] })
        nodes.set(child.node, node)
        running.set(child.node, { node: child.node, threadId: child.threadId, folder: child.folder, state: 'running' })
      },
      stop: async (node) => {
        nodes.get(node)?.stop()
        running.delete(node)
      },
    }
    const config = await nodeEnv(name, { MESHD_SSH: ssh ? '1' : '0' })
    const server = await startMeshd(config, { runtime, harnesses: [echoHarness] })
    stops.push(server.stop)
    const subject = server.pubkey
    await admin.publish({ type: 'node', subject, name, capabilities: ['relay', 'spawn', 'children', 'harness:claude'], tags: [] })
    await admin.publish({ type: 'delegation', subject, role: 'spawner' })
    await admin.shareKey(subject)
    await waitFor(() => server.adopted)
    const rpc = new RpcClient<Api>(await peers.open(subject, 'control'))
    const listed = new Map<string, ThreadMeta>()
    const list = await peers.open(subject, THREADS_CHANNEL)
    list.onmessage = (data) => {
      const message = JSON.parse(String(data)) as ThreadsMessage
      for (const meta of message.type === 'threads' ? message.threads : [message.meta]) listed.set(meta.id, meta)
    }
    return { subject, rpc, listed, cwd: config.workspace, server }
  }
  const a = await makeServer('east')
  const b = await makeServer('west')
  for (const [from, to] of [[a.subject, b.subject], [b.subject, a.subject]] as const) {
    await admin.publish({ type: 'link', from, to })
  }
  const spawn = async (server: typeof a) => {
    const threadId = crypto.randomUUID()
    const child = await server.rpc.call('spawn.thread', {
      threadId, cwd: server.cwd, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'private' }],
    })
    await waitFor(() => nodes.get(child.node)?.adopted)
    // Its thread comes a moment later, and its agent's commands are only for one that's there
    await waitFor(() => server.listed.get(threadId)?.lastTurn === 'completed')
    return { ...child, socket: sockets.get(child.node)! }
  }
  const source = await spawn(a)
  const sibling = await spawn(a)
  const target = await spawn(b)
  expect(await callLocal(source.socket, 'request-link', ['thread-' + sibling.threadId.slice(0, 8)])).toContain('Linked')
  await retry(async () => {
    const reply = await callLocal(source.socket, 'request-link', ['thread-' + target.threadId.slice(0, 8)])
    expect(reply).toMatch(/Linked|already/)
  }, 45_000)
  // Optional on machines with OpenSSH and socat, using an isolated HOME.
  if (ssh) {
    for (const dest of [sibling, target]) {
      const host = 'thread-' + dest.threadId.slice(0, 8) + '.mesh'
      const config = join(source.socket, '..', 'ssh_config')
      const answer = await retry(() => promisify(execFile)('ssh', [
        '-F', config, '-S', 'none', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=5', host, 'echo connected',
      ]))
      expect(answer.stdout.trim()).toBe('connected')
    }
  }
  const reply = await callLocal(source.socket, 'spawn-thread', [source.threadId, '--on', 'west', '--wait', 'private helper'])
  expect(reply).toContain('echo: private helper')
  for (const [key, node] of nodes) {
    expect(admin.view.nodes.has(key)).toBe(false)
    expect(node.relayWatch.log).toEqual([])
    for (const server of [a, b]) expect(server.server.relayWatch.log.some(({ what }) => what.includes(key))).toBe(false)
  }
  for (const server of [a, b]) {
    for (const child of await server.rpc.call('spawn.list')) await server.rpc.call('spawn.stop', { node: child.node })
    server.rpc.close()
  }
  await admin.refresh()
  for (const key of nodes.keys()) expect(relays.watch.log.some(({ what }) => what.includes(key))).toBe(false)
}, 90_000)

test('a server’s lint rules reach its thread containers, which ask for them as turns end', async () => {
  // As if ast-grep had been installed already: this repository's own
  const harnessDir = await mkdtemp(join(tmpdir(), 'meshd-harnesses-'))
  const copies = join(harnessDir, 'versions', 'ast-grep', platformKey())
  mkdirSync(copies, { recursive: true })
  symlinkSync(join(dirname(createRequire(import.meta.url).resolve('@ast-grep/cli/package.json')), '..', '..', '..'), join(copies, AST_GREP_VERSION))

  const repo = await mkdtemp(join(tmpdir(), 'meshd-linted-'))
  execFileSync('git', ['init', '-q'], { cwd: repo })
  /** Echoes, having written the same slop to a file of its own each turn */
  let written = 0
  const sloppy: HarnessAdapter = {
    ...echoHarness,
    start: (options) => {
      const session = echoHarness.start(options)
      return { ...session, events: session.events, send: (input) => {
        writeFileSync(join(repo, `n${++written}.ts`), 'export const x = y as any\n')
        session.send(input)
      } }
    },
  }
  const sockets = new Map<string, string>()
  const running: SpawnedChild[] = []
  const runtime: ContainerRuntime = {
    privateChildren: async () => true,
    exchange: (node, offer) => callLocal(sockets.get(node)!, 'child-offer', [offer]),
    workspaceFor: (folder) => folder,
    list: async () => running,
    stop: async () => {},
    run: async (child) => {
      const config = await nodeEnv('linted', { ...child.env, MESHD_HARNESS_DIR: harnessDir })
      sockets.set(child.node, join(config.runDir, 'meshd.sock'))
      stops.push((await startMeshd(config, { harnesses: [sloppy] })).stop)
      running.push({ node: child.node, threadId: child.threadId, folder: child.folder, state: 'running' })
    },
  }
  const server = await startMeshd(await nodeEnv('linting'), { runtime, harnesses: [echoHarness] })
  stops.push(server.stop)
  await admin.publish({ type: 'node', subject: server.pubkey, name: 'linting', capabilities: ['relay', 'spawn', 'children', 'harness:claude'], tags: [] })
  await admin.publish({ type: 'delegation', subject: server.pubkey, role: 'spawner' })
  await admin.shareKey(server.pubkey)
  await waitFor(() => server.adopted)
  const rpc = new RpcClient<Api>(await peers.open(server.pubkey, 'control'))

  expect((await rpc.call('peer.info')).capabilities).toContain('lint')
  expect(await rpc.call('lint.status')).toMatchObject({ mode: 'off', own: [] })
  // Only its containers may ask for the rules
  await expect(rpc.call('lint.rules', {})).rejects.toThrow(/thread container/)
  expect(await rpc.call('lint.configure', { mode: 'fix' })).toMatchObject({ mode: 'fix' })

  const threadId = crypto.randomUUID()
  await rpc.call('spawn.thread', { threadId, cwd: repo, harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'write it' }] })
  // From the server's copy of the thread, as the app has it
  const events = follow(() => peers.open(server.pubkey, eventsChannel(threadId)))
  await waitFor(() => events.filter((event) => event.type === 'turn.completed').length === 2)
  const items = events.flatMap((event) => (event.type === 'item.completed' ? [event.item] : []))
  expect(items.filter((item) => item.kind === 'notice')).toMatchObject([
    { code: 'lint', lint: [{ path: 'n1.ts', line: 1, rule: 'any-cast-typescript' }] },
    { code: 'lint', lint: [{ path: 'n2.ts', line: 1 }] },
  ])
  // Asked once to fix it, and no more
  const asked = items.flatMap((item) => (item.kind === 'user_message' && item.content[0]?.type === 'text' ? [item.content[0].text] : []))
  expect(asked).toEqual(['write it', expect.stringContaining('n1.ts:1')])
  rpc.close()
}, 60_000)
