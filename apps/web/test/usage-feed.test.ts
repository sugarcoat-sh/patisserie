import { deflateSync } from 'node:zlib'

import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { HarnessLimits, LimitPoint, TurnUsage, UsageNews } from '@patisserie/core'

import { Limits } from '../src/services/limits'
import { UsageStats } from '../src/services/usage'
import { UsageFeed } from '../src/services/usage-feed'
import { MemoryDatabase } from './memory-storage'

/*
 * The app follows what each server says is used, whichever page is open: nothing is asked for, what it
 * was sent is kept, and it says how much it has when it comes back
 */

const NOW = Date.UTC(2026, 11, 23, 12)
const reading = (usedPercent: number, at = NOW): HarnessLimits => ({ harness: 'claude', at, session: { usedPercent, windowMinutes: 300, resetsAt: NOW + 3_600_000 } })
const point = (at: number, usedPercent: number, until = at): LimitPoint => ({ at, until, usedPercent, resetsAt: NOW + 3_600_000 })
const history = (...session: LimitPoint[]) => [{ harness: 'claude' as const, session, weekly: [] }]
const turn = (turnId: string, at: number): TurnUsage => ({ threadId: 't', turnId, title: 'T', at, durationMs: 1, status: 'completed', tools: 0 })

function connect({ storage = new MemoryDatabase(), capabilities = ['limits', 'limits-history', 'usage', 'usage-live'], answer = (_: string): unknown => { throw new Error('asked') } } = {}) {
  const server = ref({ id: 'a', name: 'a', state: 'connected', info: { capabilities } })
  const servers = { workspaces: computed(() => [server.value]), get: (id: string) => (id === 'a' ? server.value : undefined) }
  const open: { label: string; sent: unknown[]; push: (news: UsageNews, packed?: boolean) => void; close: () => void }[] = []
  const calls: string[] = []
  const connections = {
    channel: async (_: string, label: string) => {
      let close!: () => void
      const channel = {
        onmessage: null as ((data: unknown) => void) | null, sent: [] as unknown[],
        closed: new Promise<void>((resolve) => (close = resolve)), send: async (text: string) => void channel.sent.push(JSON.parse(text)), close: () => close(),
      }
      open.push({ label, sent: channel.sent, push: (news, packed) => channel.onmessage?.(packed ? new Uint8Array(deflateSync(JSON.stringify(news))) : JSON.stringify(news)), close })
      return channel
    },
    rpc: async () => ({ call: async (method: string) => (calls.push(method), answer(method)) }),
  }
  const limits = new Limits({ servers, connections } as never)
  const usage = new UsageStats({ servers, connections, messages: { usageRecords: () => [] } } as never)
  new UsageFeed({ storage, servers, connections, limits, usage } as never).start()
  const set = (more: Partial<typeof server.value>) => void (server.value = { ...server.value, ...more })
  return { limits, usage, open, calls, storage, set }
}
const used = (limits: Limits) => limits.cards.value[0]?.limits.session?.usedPercent
const turns = (usage: UsageStats) => usage.records.value.map(({ turnId }) => turnId)

beforeEach(() => void vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW }))
afterEach(() => void vi.useRealTimers())

test('shows what a server sends as it comes, in order, and asks for nothing', async () => {
  const { limits, usage, open, calls } = connect()
  await vi.waitFor(() => expect(open.map(({ label, sent }) => [label, ...sent])).toEqual([['usage', { history: 0 }]]))
  open[0]!.push({ turns: { turns: [turn('one', 1), turn('two', 2)], cursor: 'x:2', all: true } }, true)
  open[0]!.push({ turns: { turns: [turn('three', 3)], cursor: 'x:3' } })
  open[0]!.push({ limits: [reading(10)], history: history(point(NOW - 60_000, 8), point(NOW, 10)) })
  open[0]!.push({ limits: [reading(12)], history: history(point(NOW, 10, NOW + 1), point(NOW + 2, 12)) })
  await vi.waitFor(() => expect([turns(usage), used(limits)]).toEqual([['one', 'two', 'three'], 12]))
  expect(limits.histories.value.a![0]!.session.map(({ at, until, usedPercent }) => [at - NOW, until - NOW, usedPercent])).toEqual([[-60_000, -60_000, 8], [0, 1, 10], [2, 2, 12]])
  await usage.refresh()
  expect(calls).toEqual([])
})

test('while someone looks, has the server look again once a minute; its answer doesn’t undo what it sent since', async () => {
  const { limits, open, calls } = connect({ answer: () => [reading(10)] })
  await vi.waitFor(() => expect(open).toHaveLength(1))
  open[0]!.push({ limits: [reading(12, NOW + 1)] })
  await vi.waitFor(() => expect(used(limits)).toBe(12))
  for (let seconds = 0; seconds < 60; seconds += 10) {
    await limits.refresh()
    await vi.advanceTimersByTimeAsync(10_000)
  }
  expect(calls).toEqual(['harness.limits'])
  expect(used(limits)).toBe(12)
  await limits.refresh()
  expect(calls).toHaveLength(2)
})

test('the next time the app opens it’s all there before a server is, and the server is told how much that is', async () => {
  const { open, storage } = connect()
  await vi.waitFor(() => expect(open).toHaveLength(1))
  open[0]!.push({ limits: [reading(10)], history: history(point(NOW, 10)) })
  open[0]!.push({ turns: { turns: [turn('one', 1)], cursor: 'x:1', all: true } })
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(5_000)
    expect(storage.data.size).toBe(2)
  })

  const next = connect({ storage })
  next.set({ state: 'connecting' })
  await vi.waitFor(() => expect([turns(next.usage), used(next.limits)]).toEqual([['one'], 10]))
  expect(next.open).toHaveLength(0)
  next.set({ state: 'connected' })
  // The history a minute over again
  await vi.waitFor(() => expect(next.open[0]?.sent).toEqual([{ history: NOW - 60_000, turns: 'x:1' }]))
  // Closed under a connection that stays: opened again
  next.open[0]!.close()
  await vi.waitFor(async () => {
    await vi.advanceTimersByTimeAsync(2_000)
    expect(next.open).toHaveLength(2)
  })
})

test('a server from before is asked, as it was', async () => {
  const answers: Record<string, unknown> = { 'harness.limits': [reading(10)], 'harness.limits.history': history(point(NOW, 10)), 'usage.turns': { turns: [turn('one', 1)], cursor: 1 } }
  const { limits, usage, open, calls } = connect({ capabilities: ['limits', 'limits-history', 'usage'], answer: (method) => answers[method] })
  await Promise.all([limits.refresh(), usage.refresh()])
  await limits.refresh()
  expect(calls.sort()).toEqual(['harness.limits', 'harness.limits', 'harness.limits.history', 'harness.limits.history', 'usage.turns'])
  expect([turns(usage), used(limits), open.length]).toEqual([['one'], 10, 0])
})
