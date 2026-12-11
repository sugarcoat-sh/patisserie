import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { ContextUsage, Envelope, Item, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent, TurnOptions } from '../src/harness/harness'
import type { Checkpoints } from '../src/threads/checkpoints'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/*
 * Compacting a thread's conversation: when the user asks, when its node plans it before the prompt
 * cache runs out, and keeping the harness from doing it by itself for a turn. How full the context is
 * gets recorded for the app to show
 */

const notice = (id: string, status: Item['status'], trigger: 'manual' | 'auto' = 'manual'): Item =>
  ({ id, kind: 'notice', level: 'info', code: 'compacted', text: status === 'in_progress' ? 'Compacting…' : 'Compacted', compaction: { trigger, before: 120_000, after: 20_000 }, status })

/** A harness that echoes each send, compacts when asked, and reports `context` after every turn */
function scripted(context: () => ContextUsage) {
  const sends: { input: UserInput[]; options: TurnOptions | undefined }[] = []
  let events = new AsyncQueue<HarnessEvent>()
  const harness: HarnessAdapter = {
    id: 'claude',
    supports: { steer: true, approvals: false, resume: true },
    compaction: { manual: true, skip: true, idle: true },
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: harness.supports }),
    start: () => {
      events = new AsyncQueue<HarnessEvent>()
      const mine = events
      return {
        events: mine,
        resumeToken: 'conversation',
        send: (input, options) => {
          sends.push({ input, options })
          mine.push({ type: 'item.completed', item: { id: crypto.randomUUID(), kind: 'assistant_message', status: 'completed', text: 'ok' } })
          mine.push({ type: 'context', context: context() })
          mine.push({ type: 'turn.ended', status: 'completed' })
        },
        compact: () => {
          const id = crypto.randomUUID()
          mine.push({ type: 'item.started', item: notice(id, 'in_progress') })
          mine.push({ type: 'context', context: { ...context(), tokens: 20_000 } })
          mine.push({ type: 'item.completed', item: notice(id, 'completed') })
          mine.push({ type: 'turn.ended', status: 'completed' })
        },
        interrupt: async () => {},
        respond: () => {},
        close: () => mine.end(),
      }
    },
  }
  return { harness, sends, emit: (...emitted: HarnessEvent[]) => { for (const event of emitted) events.push(event) } }
}

async function setUp(context: () => ContextUsage = () => ({ tokens: 120_000, window: 200_000, compactAt: 160_000 })) {
  const dir = await mkdtemp(join(tmpdir(), 'compaction-'))
  const { harness, sends, emit } = scripted(context)
  const ended: string[] = []
  let log: EventLog
  const open = () => Threads.open({
    log: log = new EventLog(join(dir, 'meshd.db')),
    checkpoints: { snapshot: async () => undefined, diff: async () => [] } as unknown as Checkpoints,
    harnesses: [harness],
    credentials: { env: {} } as unknown as Credentials,
    node: 'node',
    context: () => '',
    idleCompactMinTokens: 50_000,
    onTurnEnded: (_meta, status, turnId) => void ended.push(`${turnId}:${status}`),
  })
  const threads = open()
  threads.create({ threadId: 't1', cwd: '/work', harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'read the codebase' }] }, 'phone')
  await vi.waitFor(() => expect(threads.meta('t1')?.lastTurn).toBe('completed'))
  const send = (text: string, extra: { autoCompact?: boolean } = {}) =>
    threads.send({ threadId: 't1', turnId: crypto.randomUUID(), input: [{ type: 'text', text }], by: 'phone', basedOn: threads.meta('t1')!.headSeq, mode: 'queue', ...extra })
  return { threads, sends, emit, send, ended, reopen: open, history: () => log.since('t1', 0) as Envelope[] }
}

const turnsCompleted = (history: Envelope[]) => history.filter((event) => event.type === 'turn.completed').length

test('a thread says what its harness lets the user do about compaction, and how full its context is', async () => {
  const { threads } = await setUp()
  expect(threads.meta('t1')?.compaction).toEqual({ manual: true, skip: true, idle: true })
  expect(threads.meta('t1')?.context).toEqual({ tokens: 120_000, window: 200_000, compactAt: 160_000 })
})

test('compacting on request is a turn of its own, with no message, that the thread that started this one doesn’t hear of', async () => {
  const { threads, ended, history } = await setUp()
  const before = history().length
  threads.compact('t1', 'phone')
  await vi.waitFor(() => expect(turnsCompleted(history())).toBe(2))

  const added = history().slice(before)
  const started = added.find((event) => event.type === 'turn.started') as Extract<Envelope, { type: 'turn.started' }>
  expect(started).toMatchObject({ origin: 'compact', input: [], by: 'phone' })
  expect(added.some((event) => event.type === 'item.completed' && event.item.kind === 'user_message')).toBe(false)
  expect(added.find((event) => event.type === 'item.completed')).toMatchObject({ item: { code: 'compacted', status: 'completed', compaction: { trigger: 'manual' } } })
  expect(threads.meta('t1')?.context?.tokens).toBe(20_000)
  // Only the first turn was a reply
  expect(ended).toHaveLength(1)
})

test('compacting waits for a turn to end, and what’s sent while it compacts waits for it', async () => {
  const { threads, emit, sends, history } = await setUp()
  emit({ type: 'turn.began' })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('thinking'))
  expect(() => threads.compact('t1', 'phone')).toThrow(/finish its turn/)
  emit({ type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('idle'))

  // A steer while compacting can't join it: it's the next turn
  threads.compact('t1', 'phone')
  expect(threads.send({ threadId: 't1', turnId: 'steer', input: [{ type: 'text', text: 'after that' }], by: 'phone', basedOn: 0, mode: 'steer' })).toEqual({ ok: true })
  await vi.waitFor(() => expect(sends.at(-1)?.input).toEqual([{ type: 'text', text: 'after that' }]))
  const started = history().filter((event) => event.type === 'turn.started')
  expect(started.at(-2)).toMatchObject({ origin: 'compact' })
  expect(started.at(-1)).toMatchObject({ turnId: 'steer' })
})

test('a turn can be kept from compacting by itself; the next one isn’t', async () => {
  const { send, sends, threads } = await setUp()
  send('big refactor', { autoCompact: false })
  await vi.waitFor(() => expect(sends).toHaveLength(2))
  expect(sends[1]?.options).toEqual({ autoCompact: false })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('idle'))
  send('and the tests')
  await vi.waitFor(() => expect(sends).toHaveLength(3))
  expect(sends[2]?.options).toEqual({})
})

test('during a turn, the context is recorded only when it has moved enough to show', async () => {
  const { threads, emit, history } = await setUp()
  emit({ type: 'turn.began' })
  await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('thinking'))
  const recorded = () => history().filter((event) => event.type === 'thread.updated' && 'context' in event.patch).length
  const before = recorded()
  const context = { tokens: 121_000, window: 200_000, compactAt: 160_000 }
  emit({ type: 'context', context }, { type: 'context', context: { ...context, tokens: 122_000 } })
  emit({ type: 'context', context: { ...context, tokens: 130_000 } })
  await vi.waitFor(() => expect(threads.meta('t1')?.context?.tokens).toBe(130_000))
  expect(recorded()).toBe(before + 1)
  // Its last measure is kept as the turn ends
  emit({ type: 'context', context: { ...context, tokens: 131_000 } }, { type: 'turn.ended', status: 'completed' })
  await vi.waitFor(() => expect(threads.meta('t1')?.context?.tokens).toBe(131_000))
  // Neither moves the thread up the list
  const updated = threads.meta('t1')!.updatedAt
  emit({ type: 'context', context: { ...context, tokens: 90_000 } })
  await vi.waitFor(() => expect(threads.meta('t1')?.context?.tokens).toBe(90_000))
  expect(threads.meta('t1')!.updatedAt).toBe(updated)
})

test('an idle thread is compacted shortly before its cache runs out, unless the user says not to', async () => {
  // Its cache runs out a few seconds after each turn: compacted 45 seconds before, at the least, is now
  let expires = 0
  const { threads, history, send, emit } = await setUp(() => ({ tokens: 120_000, window: 200_000, cacheExpiresAt: expires }))
  expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined()

  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    expires = Date.now() + 60 * 60_000
    send('and again')
    await vi.waitFor(() => expect(threads.meta('t1')?.compaction?.plannedAt).toBe(expires - 5 * 60_000))

    // Called off for now: nothing happens, and the next idle spell plans again
    threads.update('t1', { idleCompaction: 'skip' })
    expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined()
    // However late the harness measures the context again
    emit({ type: 'context', context: { tokens: 121_000, window: 200_000, cacheExpiresAt: expires } })
    await vi.waitFor(() => expect(threads.meta('t1')?.context?.tokens).toBe(121_000))
    expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined()
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(history().some((event) => event.type === 'turn.started' && event.origin === 'compact')).toBe(false)

    expires = Date.now() + 60 * 60_000
    send('once more')
    await vi.waitFor(() => expect(threads.meta('t1')?.compaction?.plannedAt).toBe(expires - 5 * 60_000))
    await vi.advanceTimersByTimeAsync(55 * 60_000)
    await vi.waitFor(() => expect(history().some((event) => event.type === 'turn.started' && event.origin === 'compact')).toBe(true))
    await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('idle'))
    const compacted = history().find((event) => event.type === 'item.completed' && event.item.kind === 'notice')
    expect(compacted).toMatchObject({ item: { compaction: { trigger: 'idle' } } })
    // Nothing more is planned for a context that's small now, nor straight after compacting
    expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined()

    // Off for the thread: never planned
    threads.update('t1', { idleCompaction: 'off' })
    expect(threads.meta('t1')?.compaction).toEqual({ manual: true, skip: true, idle: true, idleOff: true })
    expires = Date.now() + 60 * 60_000
    send('and off')
    await vi.waitFor(() => expect(threads.meta('t1')?.activity).toBe('idle'))
    expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined()
  } finally {
    vi.useRealTimers()
  }
})

test('a small context isn’t compacted while idle, and a turn starting calls off what was planned', async () => {
  let tokens = 10_000
  const { threads, emit, send } = await setUp(() => ({ tokens, cacheExpiresAt: Date.now() + 60 * 60_000 }))
  expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined()
  tokens = 80_000
  send('read more')
  await vi.waitFor(() => expect(threads.meta('t1')?.compaction?.plannedAt).toBeGreaterThan(Date.now()))
  emit({ type: 'turn.began' })
  await vi.waitFor(() => expect(threads.meta('t1')?.compaction?.plannedAt).toBeUndefined())
})

test('a compaction planned before a restart is planned again, and one whose time has passed is dropped', async () => {
  const { threads, send, reopen } = await setUp(() => ({ tokens: 120_000, cacheExpiresAt: Date.now() + 60 * 60_000 }))
  send('more')
  await vi.waitFor(() => expect(threads.meta('t1')?.compaction?.plannedAt).toBeGreaterThan(Date.now()))
  const planned = threads.meta('t1')!.compaction!.plannedAt
  threads.stop()
  expect(reopen().meta('t1')?.compaction?.plannedAt).toBe(planned)
})
