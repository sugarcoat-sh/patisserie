import { expect, test } from 'vitest'

import { byDay, formatCost, formatTokens, groupBy, startOfDay, totals } from '@/lib/usage'
import type { UsageRecord } from '@/services/messages'

const day = startOfDay(Date.UTC(2026, 10, 10, 12))
const record = (at: number, model: string, usage: UsageRecord['usage'], extra: Partial<UsageRecord> = {}): UsageRecord => ({
  threadId: 't', turnId: 'u', title: 'T', serverId: 's', model, at, durationMs: 1_000, status: 'completed', usage, tools: 2, ...extra,
})

const records = [
  record(day + 1_000, 'opus', { inputTokens: 100, outputTokens: 10, costUsd: 0.5 }),
  record(day + 2_000, 'gpt', { inputTokens: 1_000, outputTokens: 50 }, { status: 'failed' }),
  record(day + 26 * 3_600_000, 'opus', { inputTokens: 10, outputTokens: 1, cacheReadTokens: 7, costUsd: 0.25 }),
]

test('totals add up, counting only priced turns toward cost', () => {
  expect(totals(records)).toMatchObject({ turns: 3, inputTokens: 1_110, outputTokens: 61, cacheReadTokens: 7, costUsd: 0.75, pricedTurns: 2, tools: 6, failed: 1 })
})

test('days run from start to end, empty ones included', () => {
  const days = byDay(records, day, day + 3 * 24 * 3_600_000)
  expect(days.map((entry) => entry.turns)).toEqual([2, 1, 0, 0])
})

test('groups sort by cost, then tokens', () => {
  expect(groupBy(records, (entry) => ({ key: entry.model!, label: entry.model! })).map((group) => group.key)).toEqual(['opus', 'gpt'])
})

test('numbers read short', () => {
  expect([formatTokens(512), formatTokens(1_234), formatTokens(45_000), formatTokens(2_500_000)]).toEqual(['512', '1.2k', '45k', '2.5M'])
  expect([formatCost(0), formatCost(0.004), formatCost(3.456)]).toEqual(['$0', '<$0.01', '$3.46'])
})
