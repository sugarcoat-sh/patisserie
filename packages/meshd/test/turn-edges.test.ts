import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import { RpcError, type Envelope, type UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/*
 * What happens at a turn's edges, while the workspace is being snapshotted: the harness hasn't had the
 * message yet, or is done with the turn, but the thread is still in it. Snapshots here wait to be let go
 */

const text = (input: UserInput[]) => input.map((part) => (part.type === 'text' ? part.text : '')).join('|')
const said = (text: string): HarnessEvent => ({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text } })

/** `dir`: of a node that was here before, started again. `steer: false`: a harness that takes nothing mid-turn, so messages wait */
async function setUp({ dir, steer = true, awaited }: { dir?: string; steer?: boolean; awaited?: string } = {}) {
  dir ??= await mkdtemp(join(tmpdir(), 'turn-edges-'))
  const prompts: string[] = []
  const calls = { interrupts: 0, responses: [] as string[] }
  let events = new AsyncQueue<HarnessEvent>()
  let failure: Error | undefined
  const harness: HarnessAdapter = {
    id: 'claude',
    supports: { steer, approvals: true, resume: true },
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: harness.supports }),
    start: () => {
      if (failure) throw failure
      const mine = events = new AsyncQueue<HarnessEvent>()
      return {
        events: mine,
        resumeToken: 'conversation',
        send: (input) => void prompts.push(text(input)),
        interrupt: async () => {
          calls.interrupts++
          mine.push({ type: 'turn.ended', status: 'interrupted' })
        },
        respond: (approvalId) => void calls.responses.push(approvalId),
        close: () => mine.end(),
      }
    },
  }

  // Each snapshot waits until the test lets it go, while `held`
  let held = false
  const waiting: (() => void)[] = []
  const snapshot = () => (held ? new Promise<undefined>((resolve) => waiting.push(() => resolve(undefined))) : Promise.resolve(undefined))
  const log = new EventLog(join(dir, 'meshd.db'))
  const threads = Threads.open({
    log,
    // An id, so the turn's end is snapshotted too
    checkpoints: { snapshot: async () => { await snapshot(); return 'commit' }, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [harness],
    credentials: { env: {} } as unknown as Credentials,
    node: 'node',
    awaited,
    context: () => '',
  })
  const history = () => log.since('t1', 0) as Envelope[]
  return {
    dir, log, threads, prompts, calls, history,
    emit: (...emitted: HarnessEvent[]) => emitted.forEach((event) => events.push(event)),
    create: (prompt: string) => threads.create({ threadId: 't1', cwd: '/work', harness: 'claude', approval: 'ask', input: [{ type: 'text', text: prompt }] }, 'phone'),
    send: (prompt: string, mode: 'steer' | 'queue', turnId: string = crypto.randomUUID()) =>
      threads.send({ threadId: 't1', turnId, input: [{ type: 'text', text: prompt }], by: 'phone', basedOn: threads.meta('t1')!.headSeq, mode }),
    failStarts: (error: Error | undefined) => void (failure = error),
    hold: () => void (held = true),
    snapshotting: () => vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0)),
    release: () => {
      held = false
      waiting.splice(0).forEach((go) => go())
    },
    ended: () => history().filter((event) => event.type === 'turn.completed'),
    /** What the user said, as the thread has it: each message's id, and the turn it's in */
    messages: () => history().flatMap((event) => (event.type === 'item.completed' && event.item.kind === 'user_message' ? [{ id: event.item.id, turnId: event.turnId, text: text(event.item.content) }] : [])),
  }
}

test('stopping before the harness has the message ends the turn, and the agent hears of it with the next one', async () => {
  const { threads, prompts, calls, create, send, hold, snapshotting, release, ended } = await setUp()
  hold()
  create('delete everything')
  await snapshotting()
  await threads.interrupt('t1')
  release()

  await vi.waitFor(() => expect(ended()).toMatchObject([{ status: 'interrupted' }]))
  expect(prompts).toEqual([])
  expect(threads.meta('t1')?.activity).toBe('idle')

  // "Carry on" makes no sense to an agent that never heard what it was asked
  send('carry on', 'queue')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  expect(prompts[0]).toContain('delete everything')
  expect(prompts[0]).toMatch(/carry on$/)
  expect(calls.interrupts).toBe(0)
})

test('a harness that can’t be started fails the turn, and the thread carries on', async () => {
  const { threads, prompts, create, send, failStarts, ended } = await setUp()
  failStarts(new Error('no space left on device'))
  create('hello')
  await vi.waitFor(() => expect(ended()).toMatchObject([{ status: 'failed', error: expect.stringContaining('no space left on device') }]))
  expect(threads.meta('t1')?.activity).toBe('idle')

  failStarts(undefined)
  send('and now?', 'queue')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  expect(prompts[0]).toContain('and now?')
})

test('a message sent while a finished turn is being recorded starts the next one, so its reply is kept', async () => {
  const { prompts, create, send, emit, hold, snapshotting, release, ended, history } = await setUp()
  create('first')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  hold()
  emit(said('done'), { type: 'turn.ended', status: 'completed' })
  await snapshotting()

  expect(send('one more thing', 'steer')).toEqual({ ok: true })
  expect(prompts).toEqual(['first'])
  release()
  await vi.waitFor(() => expect(prompts).toEqual(['first', 'one more thing']))
  emit(said('that too'), { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended()).toHaveLength(2))

  const turns = history().filter((event) => event.type === 'turn.started')
  const reply = history().find((event) => event.type === 'item.completed' && event.item.kind === 'assistant_message' && event.item.text === 'that too')
  expect(turns).toHaveLength(2)
  expect(reply).toMatchObject({ turnId: turns[1]!.turnId })
})

test('stopping a turn that’s over, while it’s being recorded, doesn’t stop the agent’s next one', async () => {
  const { threads, prompts, calls, create, emit, hold, snapshotting, release, ended } = await setUp()
  create('first')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  hold()
  emit({ type: 'turn.ended', status: 'completed' })
  await snapshotting()
  await threads.interrupt('t1')
  release()
  await vi.waitFor(() => expect(ended()).toMatchObject([{ status: 'completed' }]))
  expect(calls.interrupts).toBe(0)
})

test('an approval is answered once: again, or after its turn, it changes nothing', async () => {
  const { threads, prompts, calls, create, emit, ended, history } = await setUp()
  const ask = (approvalId: string): HarnessEvent => ({ type: 'approval.requested', approvalId, itemId: approvalId, request: { tool: 'Bash', input: {} } })
  const resolved = () => history().filter((event) => event.type === 'approval.resolved')
  create('deploy it')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  emit(ask('a1'))
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('awaiting_approval'))

  threads.respond('t1', 'a1', 'allow', 'phone')
  threads.respond('t1', 'a1', 'deny', 'tablet')
  expect(calls.responses).toEqual(['a1'])
  expect(resolved()).toMatchObject([{ decision: 'allow', by: 'phone' }])

  // Left unanswered as the turn ends: an idle thread stays idle (or its container would never be suspended)
  emit(ask('a2'), { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended()).toHaveLength(1))
  threads.respond('t1', 'a2', 'allow', 'tablet')
  expect(threads.meta('t1')?.activity).toBe('idle')
  expect(resolved()).toHaveLength(1)
})

test('a message sent again, as its answer was lost on the way, is taken once: steered, waiting or starting a turn', async () => {
  const { threads, prompts, create, send, emit, ended, messages } = await setUp()
  create('first')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  expect(threads.meta('t1')?.messageIds).toBe(true)

  // Into the running turn. The second time round that turn may be long over, which is no matter
  expect([send('and this', 'steer', 'm1'), send('and this', 'steer', 'm1')]).toEqual([{ ok: true }, { ok: true }])
  emit({ type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended()).toHaveLength(1))
  const looked = threads.meta('t1')!.headSeq
  expect(send('and this', 'steer', 'm1')).toEqual({ ok: true })

  // As the next turn. Sent again as it was the first time, before that turn began: not stale
  const next = () => threads.send({ threadId: 't1', turnId: 'm2', input: [{ type: 'text', text: 'next' }], by: 'phone', basedOn: looked, mode: 'queue' })
  expect([next(), next()]).toEqual([{ ok: true }, { ok: true }])
  await vi.waitFor(() => expect(prompts).toEqual(['first', 'and this', 'next']))
  expect(next()).toEqual({ ok: true })

  expect(messages()).toMatchObject([{ text: 'first' }, { id: 'm1', text: 'and this' }, { id: 'm2', turnId: 'm2', text: 'next' }])
})

test('stopping a turn keeps the messages that waited for it: in the conversation, and for the agent’s next one', async () => {
  const { threads, prompts, create, send, ended, messages } = await setUp({ steer: false })
  create('first')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  send('then the docs', 'steer', 'waiting')
  await threads.interrupt('t1')
  await vi.waitFor(() => expect(ended()).toMatchObject([{ status: 'interrupted' }]))

  // Stopped is stopped: nothing goes ahead by itself
  expect(threads.meta('t1')?.activity).toBe('idle')
  expect(prompts).toEqual(['first'])
  expect(messages()).toMatchObject([{ text: 'first' }, { id: 'waiting', turnId: ended()[0]!.turnId }])

  send('go on', 'queue')
  await vi.waitFor(() => expect(prompts).toHaveLength(2))
  expect(prompts[1]).toMatch(/then the docs.*go on$/s)
})

test('a message waiting for its turn when the node stops has it once the node is back, and is still taken once', async () => {
  const before = await setUp({ steer: false })
  before.create('first')
  await vi.waitFor(() => expect(before.prompts).toHaveLength(1))
  before.send('second', 'steer', 'm2')
  before.send('third', 'steer', 'm3')

  const after = await setUp({ dir: before.dir, steer: false })
  expect(after.ended()).toMatchObject([{ status: 'failed' }])
  expect(after.send('second', 'queue', 'm2')).toEqual({ ok: true })
  // Not before the node says a harness can start
  expect(after.prompts).toEqual([])
  after.threads.resume()
  // Its session went with the node, so the agent hears the conversation first
  await vi.waitFor(() => expect(after.prompts).toEqual([expect.stringMatching(/\|second$/)]))
  after.emit(said('done'), { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(after.prompts.slice(1)).toEqual(['third']))
  expect(after.messages().map(({ id }) => id).slice(1)).toEqual(['m2', 'm3'])
  expect(after.log.waiting('t1')).toBeUndefined()
})

test('a message the node stopped on before the agent had it reaches the agent with the next one', async () => {
  const before = await setUp()
  before.create('first')
  await vi.waitFor(() => expect(before.prompts).toHaveLength(1))
  before.emit(said('done'), { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(before.ended()).toHaveLength(1))
  before.hold()
  before.send('delete the old logs', 'queue')
  await before.snapshotting()

  const after = await setUp({ dir: before.dir })
  after.send('did you?', 'queue')
  await vi.waitFor(() => expect(after.prompts).toHaveLength(1))
  expect(after.prompts[0]).toMatch(/delete the old logs.*did you\?$/s)
  // Told once
  after.emit({ type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(after.ended()).toHaveLength(3))
  after.send('thanks', 'queue')
  await vi.waitFor(() => expect(after.prompts.at(-1)).toBe('thanks'))
})

test('a change to how the thread is listed doesn’t turn away a message written before it', async () => {
  const { threads, prompts, create, emit, ended } = await setUp()
  create('first')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  emit({ type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(ended()).toHaveLength(1))
  const basedOn = threads.meta('t1')!.headSeq
  threads.update('t1', { title: 'Renamed on the tablet' })
  expect(threads.send({ threadId: 't1', turnId: 'm2', input: [{ type: 'text', text: 'next' }], by: 'phone', basedOn, mode: 'queue' })).toEqual({ ok: true })
})

test('a database from before messages were kept waiting is brought up to date, and its threads say messages can be sent again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'turn-edges-'))
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(dir, 'meshd.db'))
  db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, meta TEXT NOT NULL, resume_token TEXT)')
  db.prepare('INSERT INTO threads (id, meta) VALUES (?, ?)').run('t1', JSON.stringify({ id: 't1', title: 'Old', cwd: '/work', harness: 'claude', headSeq: 0, activity: 'idle', updatedAt: 5, switchableHarnesses: ['claude'] }))
  db.close()

  const { threads, prompts, send } = await setUp({ dir })
  // Nothing happened in it, so it stays where it was in the list
  expect(threads.meta('t1')).toMatchObject({ messageIds: true, updatedAt: 5 })
  send('still there?', 'queue')
  await vi.waitFor(() => expect(prompts).toEqual(['still there?']))
})

test('a message for a thread whose container is still getting it waits, rather than finding no thread', async () => {
  const { threads, create } = await setUp({ awaited: 't1' })
  const send = (threadId: string) => () => threads.send({ threadId, turnId: 'm1', input: [], by: 'phone', basedOn: 0, mode: 'steer' })
  expect(send('t1')).toThrow(expect.objectContaining({ code: RpcError.UNREACHABLE }))
  expect(send('t2')).toThrow('No thread')
  create('first')
  expect(send('t1')()).toEqual({ ok: true })
  await threads.delete('t1')
  expect(send('t1')).toThrow('No thread')
})
