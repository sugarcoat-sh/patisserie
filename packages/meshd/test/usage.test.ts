import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { Channel, ChildMessage, Envelope, ThreadMeta, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import type { Checkpoints } from '../src/threads/checkpoints'
import { ChildLog, ChildThreads } from '../src/threads/children'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'
import { UsageLog } from '../src/threads/usage-log'

/*
 * A server keeps what every turn of its threads used, its own and its children's, so every device
 * shows the same usage: recorded as each turn ends, kept when the thread is deleted, and recorded
 * from their history for threads from before it was kept
 */

/** Runs a command, replies, and ends the turn having used 100 tokens in and 10 out, for 2 cents */
const harness: HarnessAdapter = {
  id: 'claude',
  supports: { steer: false, approvals: false, resume: false },
  probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: harness.supports }),
  start: () => {
    const events = new AsyncQueue<HarnessEvent>()
    return {
      events,
      resumeToken: undefined,
      send: (input: UserInput[]) => {
        events.push({ type: 'item.started', item: { id: crypto.randomUUID(), kind: 'command', status: 'in_progress', command: 'ls' } })
        events.push({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text: `done: ${input.length}` } })
        events.push({ type: 'turn.ended', status: 'completed', usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.02 } })
      },
      interrupt: async () => {},
      respond: () => {},
      close: () => events.end(),
    }
  },
}

async function setUp() {
  const path = join(await mkdtemp(join(tmpdir(), 'usage-')), 'meshd.db')
  const open = ({ recording = true } = {}) => {
    const log = new EventLog(path)
    const usage = new UsageLog(path)
    const threads = Threads.open({
      log,
      checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
      harnesses: [harness],
      credentials: { env: {} } as unknown as Credentials,
      node: 'me',
      context: () => '',
      ...(recording ? { onRecorded: usage.recorder(log) } : {}),
    })
    return { log, usage, threads }
  }
  return { open }
}

const request = { threadId: 't1', cwd: '/work', harness: 'claude' as const, model: 'opus', approval: 'auto' as const, input: [{ type: 'text' as const, text: 'Tidy up' }] }

test('each turn is recorded as it ends, and stays when its thread is deleted', async () => {
  const { open } = await setUp()
  const { usage, threads } = open()
  threads.create(request, 'phone')
  await vi.waitFor(() => expect(threads.meta('t1')?.lastTurn).toBe('completed'))

  const first = await usage.read()
  expect(first.turns).toEqual([{
    threadId: 't1', turnId: expect.any(String), title: 'Tidy up', harness: 'claude', model: 'opus',
    at: expect.any(Number), durationMs: expect.any(Number), status: 'completed',
    usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.02 }, tools: 1,
  }])

  // Asked again from where it left off: only what's new
  expect(threads.send({ threadId: 't1', turnId: 'u2', input: [{ type: 'text', text: 'Again' }], by: 'phone', basedOn: threads.meta('t1')!.headSeq, mode: 'queue' })).toEqual({ ok: true })
  await vi.waitFor(async () => expect((await usage.read(first.cursor)).turns).toHaveLength(1))
  expect(await usage.read((await usage.read()).cursor)).toEqual({ turns: [], cursor: (await usage.read()).cursor })

  threads.delete('t1')
  expect((await usage.read()).turns).toHaveLength(2)
})

test('threads from before usage was kept are recorded from their history, once', async () => {
  const { open } = await setUp()
  const before = open({ recording: false })
  before.threads.create(request, 'phone')
  await vi.waitFor(() => expect(before.threads.meta('t1')?.lastTurn).toBe('completed'))
  expect((await before.usage.read()).turns).toEqual([])

  // The node updates: what's there already is recorded once, and not again on the next start
  const history = () => before.log.threads().map((meta) => ({ meta, events: () => before.log.since(meta.id, 0) }))
  const after = open()
  await after.usage.backfill(history)
  expect((await after.usage.read()).turns).toMatchObject([{ threadId: 't1', title: 'Tidy up', tools: 1, usage: { costUsd: 0.02 } }])

  const threads = vi.fn(history)
  await open().usage.backfill(threads)
  expect(threads).not.toHaveBeenCalled()
})

test('a child’s turns are recorded as the server keeps its events', async () => {
  const path = join(await mkdtemp(join(tmpdir(), 'usage-')), 'meshd.db')
  const store = new ChildLog(path)
  const usage = new UsageLog(path)
  const children = new ChildThreads({ store, onRecorded: usage.recorder(store) })

  const link = { label: 'x', onmessage: null, closed: new Promise<void>(() => {}), send: async () => {}, close: () => {} } as unknown as Channel & { onmessage: (data: string) => void }
  children.attach(link, 'child')
  const meta: ThreadMeta = {
    id: 't1', title: 'In a container', cwd: '/workspace', harness: 'codex', model: 'gpt', approval: 'auto', node: 'child',
    createdAt: 1, updatedAt: 1, headSeq: 1, activity: 'idle', preview: '', archived: false,
  }
  const event = (seq: number, ts: number, body: Partial<Envelope> & Pick<Envelope, 'type'>) => ({ seq, threadId: 't1', ts, ...body }) as Envelope
  const tell = (message: ChildMessage) => link.onmessage(JSON.stringify(message))
  tell({ type: 'threads', node: 'child', threads: [meta] })
  tell({ type: 'event', event: event(1, 1_000, { type: 'thread.created', thread: meta }) })
  tell({ type: 'event', event: event(2, 2_000, { type: 'turn.started', turnId: 'u', input: [], basedOn: 1, by: 'me' }) })
  tell({ type: 'event', event: event(3, 3_000, { type: 'item.started', turnId: 'u', item: { id: 'i', kind: 'command', status: 'in_progress', command: 'ls' } }) })
  tell({ type: 'event', event: event(4, 9_000, { type: 'turn.completed', turnId: 'u', status: 'completed', usage: { inputTokens: 5, outputTokens: 1 } }) })

  await vi.waitFor(async () => expect((await usage.read()).turns).toEqual([{
    threadId: 't1', turnId: 'u', title: 'In a container', harness: 'codex', model: 'gpt', at: 9_000, durationMs: 7_000,
    status: 'completed', usage: { inputTokens: 5, outputTokens: 1 }, tools: 1,
  }]))
})
