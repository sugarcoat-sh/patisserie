import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { Envelope, UserInput } from '@patisserie/core'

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

async function setUp() {
  const dir = await mkdtemp(join(tmpdir(), 'turn-edges-'))
  const prompts: string[] = []
  const calls = { interrupts: 0, responses: [] as string[] }
  let events = new AsyncQueue<HarnessEvent>()
  let failure: Error | undefined
  const harness: HarnessAdapter = {
    id: 'claude',
    supports: { steer: true, approvals: true, resume: true },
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
    context: () => '',
  })
  const history = () => log.since('t1', 0) as Envelope[]
  return {
    threads, prompts, calls, history,
    emit: (...emitted: HarnessEvent[]) => emitted.forEach((event) => events.push(event)),
    create: (prompt: string) => threads.create({ threadId: 't1', cwd: '/work', harness: 'claude', approval: 'ask', input: [{ type: 'text', text: prompt }] }, 'phone'),
    send: (prompt: string, mode: 'steer' | 'queue') =>
      threads.send({ threadId: 't1', turnId: crypto.randomUUID(), input: [{ type: 'text', text: prompt }], by: 'phone', basedOn: threads.meta('t1')!.headSeq, mode }),
    failStarts: (error: Error | undefined) => void (failure = error),
    hold: () => void (held = true),
    snapshotting: () => vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0)),
    release: () => {
      held = false
      waiting.splice(0).forEach((go) => go())
    },
    ended: () => history().filter((event) => event.type === 'turn.completed'),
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
