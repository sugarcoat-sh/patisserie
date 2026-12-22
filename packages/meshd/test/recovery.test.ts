import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import { RpcError, type Channel, type ChildMessage, type Envelope, type NewThread, type RestoredThread, type ToChild, type UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import { Recovery } from '../src/recovery'
import type { Spawner } from '../src/spawn'
import type { Checkpoints } from '../src/threads/checkpoints'
import { ChildLog, ChildThreads } from '../src/threads/children'
import { EventLog } from '../src/threads/event-log'
import { recap } from '../src/threads/recap'
import { Threads } from '../src/threads/threads'

/*
 * A thread whose container is gone for good (removed outside its server) is taken up in a new one on
 * the next message: the new child gets the history its server kept, carries on from it, and its agent
 * is told the conversation so far
 */

type TestChannel = Channel & { onmessage: (data: string) => void; sent: unknown[] }
const channel = (): TestChannel => {
  const made = {
    label: 'x', sent: [] as unknown[], onmessage: null as ((data: string) => void) | null,
    closed: new Promise<void>(() => {}),
    send: async (data: string) => void made.sent.push(JSON.parse(data)),
    close: () => {},
  }
  return made as unknown as TestChannel
}
const tell = (to: TestChannel, message: ChildMessage) => to.onmessage(JSON.stringify(message))
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))
const text = (value: string): UserInput[] => [{ type: 'text', text: value }]

/** A harness that answers every message, remembering what it was sent */
function answering() {
  const sent: UserInput[][] = []
  const adapter: HarnessAdapter = {
    id: 'claude',
    supports: { steer: false, approvals: false, resume: false },
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: adapter.supports }),
    start: () => {
      const events = new AsyncQueue<HarnessEvent>()
      return {
        events,
        resumeToken: undefined,
        send: (input) => {
          sent.push(input)
          events.push({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text: `Done: ${input.map((part) => (part.type === 'text' ? part.text : '')).join(' ').slice(0, 20)}` } })
          events.push({ type: 'turn.ended', status: 'completed' })
        },
        interrupt: async () => {},
        respond: () => {},
        close: () => events.end(),
      }
    },
  }
  return { adapter, sent }
}

async function childNode(node: string) {
  const dir = await mkdtemp(join(tmpdir(), 'recovery-'))
  const harness = answering()
  const threads = Threads.open({
    log: new EventLog(join(dir, 'meshd.db')),
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [harness.adapter, { ...harness.adapter, id: 'codex' }],
    credentials: { env: {}, secrets: [], generation: 0 } as unknown as Credentials,
    node,
    context: () => '',
  })
  return { threads, sent: harness.sent }
}

/** A server holding a child's thread, which had one turn before its container went */
async function serverWithLostChild() {
  const children = new ChildThreads({ store: new ChildLog(join(await mkdtemp(join(tmpdir(), 'recovery-server-')), 'meshd.db')) })
  const request: NewThread = { threadId: 't1', cwd: '/workspace', harness: 'claude', approval: 'auto', input: text('Fix the tests') }
  children.spawned('old', request, '/code/app')
  const old = await childNode('old')
  old.threads.create(request, 'phone')
  await vi.waitFor(() => expect(old.threads.meta('t1')?.lastTurn).toBe('completed'))
  const link = channel()
  children.attach(link, 'old')
  old.threads.follow({}, (message) => tell(link, message))
  tell(link, { type: 'synced' })
  await tick()
  return { children, headSeq: children.meta('t1')!.headSeq }
}

/** A spawner whose containers are child nodes here: the new one takes the thread up as a container would */
function spawning(fail = false) {
  const made: { node: string; threads: Threads; sent: UserInput[][] }[] = []
  const spawned: { request: NewThread; restore?: RestoredThread }[] = []
  const spawner = {
    lost: async () => true,
    spawnThread: async (request: NewThread, { restore, beforeRun }: { restore?: RestoredThread; beforeRun?: (node: string) => void } = {}) => {
      spawned.push({ request, ...(restore ? { restore } : {}) })
      beforeRun?.('new')
      if (fail) throw new Error('no space left on device')
      const child = await childNode('new')
      child.threads.restore({ ...request, cwd: '/workspace', restore: restore! })
      made.push({ node: 'new', ...child })
      return { node: 'new', threadId: request.threadId, state: 'starting' as const, folder: request.cwd }
    },
  } as unknown as Spawner
  return { spawner, made, spawned }
}

test('a message to a thread whose container is gone starts it again in a new one, carrying on from its history', async () => {
  const { children, headSeq } = await serverWithLostChild()
  const { spawner, made, spawned } = spawning()
  const recovery = new Recovery({ spawner, children, connected: () => false })
  expect(await recovery.lost('old')).toBe(true)

  expect(await recovery.rebuild('old', { threadId: 't1', turnId: 'u2', selection: { harness: 'codex', model: 'gpt', effort: 'low' }, input: text('Now the docs'), basedOn: headSeq, mode: 'queue' }, 'phone')).toEqual({ ok: true })
  // In the same folder, with the harness the follow-up selected
  expect(spawned[0]?.request).toMatchObject({ threadId: 't1', cwd: '/code/app', harness: 'codex', model: 'gpt', effort: 'low', approval: 'auto' })
  expect(children.nodeOf('t1')).toBe('new')

  // The new child sends up only what's new, and the server's copy carries on
  const fresh = made[0]!
  const link = channel()
  children.attach(link, 'new')
  expect(link.sent).toEqual([{ type: 'sync', heads: { t1: headSeq } } satisfies ToChild])
  fresh.threads.follow({ t1: headSeq }, (message) => tell(link, message))
  await vi.waitFor(() => expect(fresh.threads.meta('t1')).toMatchObject({ lastTurn: 'completed', harness: 'codex', model: 'gpt', effort: 'low' }))
  await tick()
  const history = children.history('t1')
  expect(history.map((event) => event.seq)).toEqual(history.map((_, index) => index + 1))
  const notice = history.find((event): event is Envelope<Extract<typeof event, { type: 'item.completed' }>> => event.type === 'item.completed' && event.item.kind === 'notice')
  expect(notice?.item).toMatchObject({ kind: 'notice', code: 'container_rebuilt', level: 'warn' })
  expect(notice?.turnId).toBe('u2')

  // The agent, in a new session, hears the conversation so far, then the message
  const [first] = fresh.sent
  expect(first?.[0]).toMatchObject({ type: 'text' })
  expect((first?.[0] as { text: string }).text).toContain('container was lost')
  expect((first?.[0] as { text: string }).text).toContain('User: Fix the tests')
  expect(first?.[1]).toEqual({ type: 'text', text: 'Now the docs' })
})

test('a message written without seeing what came since is stale, and nothing is started', async () => {
  const { children, headSeq } = await serverWithLostChild()
  const { spawner, spawned } = spawning()
  const recovery = new Recovery({ spawner, children, connected: () => false })
  expect(await recovery.rebuild('old', { threadId: 't1', turnId: 'u2', input: text('Hm'), basedOn: headSeq - 2, mode: 'queue' }, 'phone')).toEqual({ error: 'stale', headSeq })
  expect(spawned).toEqual([])
})

test('a message the lost container had already isn’t taken again, and one sent while its thread is being started again waits', async () => {
  const { children, headSeq } = await serverWithLostChild()
  const { spawner, spawned } = spawning()
  const recovery = new Recovery({ spawner, children, connected: () => false })
  const had = children.history('t1').flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'user_message' ? [event.item.id] : []))
  expect(await recovery.rebuild('old', { threadId: 't1', turnId: had[0]!, input: text('Fix the tests'), basedOn: 0, mode: 'queue' }, 'phone')).toEqual({ ok: true })
  expect(spawned).toEqual([])

  const send = (turnId: string) => recovery.rebuild('old', { threadId: 't1', turnId, input: text(turnId), basedOn: headSeq, mode: 'queue' }, 'phone')
  const [first, again, other] = await Promise.allSettled([send('u2'), send('u2'), send('u3')])
  expect([first, again]).toMatchObject([{ value: { ok: true } }, { value: { ok: true } }])
  // The new container started with the first: this one isn't there, so it mustn't be said to be
  expect(other).toMatchObject({ status: 'rejected', reason: { code: RpcError.UNREACHABLE } })
  expect(spawned).toHaveLength(1)
})

test('a thread whose new container couldn’t start stays where it was, and the app keeps the message', async () => {
  const { children, headSeq } = await serverWithLostChild()
  const { spawner } = spawning(true)
  const recovery = new Recovery({ spawner, children, connected: () => false })
  await expect(recovery.rebuild('old', { threadId: 't1', turnId: 'u2', input: text('Hm'), basedOn: headSeq, mode: 'queue' }, 'phone')).rejects.toMatchObject({ code: RpcError.UNREACHABLE })
  expect(children.nodeOf('t1')).toBe('old')
})

test('a connected child, or one whose events aren’t kept here, isn’t lost', async () => {
  const { children } = await serverWithLostChild()
  const { spawner } = spawning()
  expect(await new Recovery({ spawner, children, connected: () => true }).lost('old')).toBe(false)
  expect(await new Recovery({ spawner, children, connected: () => false }).lost('stranger')).toBe(false)
})

test('a recap keeps the newest of a long conversation, and says what it left out', () => {
  const said = (seq: number, kind: 'user' | 'agent', value: string): Envelope => ({
    seq, threadId: 't', ts: seq, type: 'item.completed', turnId: 'u',
    item: kind === 'user' ? { id: `${seq}`, kind: 'user_message', status: 'completed', content: text(value) } : { id: `${seq}`, kind: 'assistant_message', status: 'completed', text: value },
  }) as Envelope
  const step: Envelope = { seq: 3, threadId: 't', ts: 3, type: 'item.completed', turnId: 'u', item: { id: 's', kind: 'command', status: 'completed', command: 'ls' } } as Envelope
  const events = [said(1, 'user', 'a'.repeat(50)), said(2, 'agent', 'b'.repeat(50)), step, said(4, 'user', 'c'.repeat(50))]
  expect(recap(events)).toBe(`User: ${'a'.repeat(50)}\n\nAgent: ${'b'.repeat(50)}\n\n[the agent took 1 step: commands, edits, tool calls]\n\nUser: ${'c'.repeat(50)}`)
  expect(recap(events, { maxChars: 120 })).toBe(`[2 earlier entries left out]\n\n[the agent took 1 step: commands, edits, tool calls]\n\nUser: ${'c'.repeat(50)}`)
})
