import { expect, test } from 'vitest'

import { byDay, formatCost, formatTokens, groupBy, groupByModel, modelColors, modelName, modelSeries, niceScale, startOfDay, totals, withOwnCosts } from '@/lib/usage'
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

test('input counts what’s neither from the cache nor for it, however the harness counts', () => {
  const usage = { inputTokens: 100, outputTokens: 1, cacheReadTokens: 70, cacheWriteTokens: 20 }
  expect(totals([record(day, 'm', usage, { harness: 'claude' })])).toMatchObject({ inputTokens: 100, cacheReadTokens: 70, cacheWriteTokens: 20 })
  expect(totals([record(day, 'm', usage, { harness: 'codex' })])).toMatchObject({ inputTokens: 10, cacheReadTokens: 70, cacheWriteTokens: 20 })
})

test('a day is split by the models each turn ran, and the turn counts once', () => {
  const part = (costUsd: number) => ({ inputTokens: 1, outputTokens: 1, costUsd })
  const turn = record(day + 1_000, 'opus', { inputTokens: 2, outputTokens: 2, costUsd: 1, models: { 'claude-opus-5-6': part(0.9), 'claude-haiku-5-5': part(0.1) } })
  const [first] = byDay([turn, records[0]!], day, day + 1)
  expect([...first!.models].map(([key, { costUsd, turns }]) => [key, costUsd, turns])).toEqual([['claude-opus-5-6', 0.9, 1], ['claude-haiku-5-5', 0.1, 0], ['opus', 0.5, 1]])
  expect(first).toMatchObject({ turns: 2, costUsd: 1.5 })
})

test('Claude’s running totals become what each turn cost', () => {
  const costs = (...turns: [cost: number, extra?: Partial<UsageRecord>][]) => withOwnCosts(turns.map(([costUsd, extra], index) =>
    record(day + index, 'opus', { inputTokens: 1, outputTokens: 1, costUsd }, { harness: 'claude', ...extra }))).map(({ usage }) => usage!.costUsd)
  expect(costs([1], [3], [6])).toEqual([1, 2, 3])
  // Each thread by itself
  expect(costs([1], [5, { threadId: 'other' }], [3])).toEqual([1, 5, 2])
  // The session started over
  expect(costs([4], [6], [1], [2])).toEqual([4, 2, 1, 1])
  // Two results in one turn, their totals added up: the next one tells
  expect(costs([2], [7], [4])).toEqual([2, 2, 0])
  // Codex said each turn's own, as Claude's do since they're by model
  expect(costs([1, { harness: 'codex' }], [3, { harness: 'codex' }])).toEqual([1, 3])
  const own = { inputTokens: 1, outputTokens: 1, costUsd: 3 }
  expect(costs([5], [0, { usage: { ...own, models: { opus: own } } }])).toEqual([5, 3])
})

test('a model keeps its colour whatever the period; when there are too many, those used most lately have one', () => {
  const use = (at: number, model: string, costUsd: number) => record(at, model, { inputTokens: 1, outputTokens: 1, costUsd })
  const all = [use(day, 'old', 1), use(day + 1, 'new', 50), ...records]
  expect([...modelColors(all, day)]).toEqual([['old', 1], ['new', 2], ['opus', 3], ['gpt', 4]])

  const many = Array.from({ length: 10 }, (_, index) => use(day + index, `m${index}`, index < 2 ? 0.1 : 1))
  const colors = modelColors(many, day)
  expect([...colors.keys()]).toEqual(['m2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'])
  const series = modelSeries(groupByModel(many, (key) => key), colors)
  expect(series.map(({ key }) => key)).toEqual([...colors.keys(), 'other'])
  expect(series.at(-1)).toMatchObject({ models: ['m0', 'm1'], costUsd: 0.2, turns: 2 })
})

test('models are named, and scales end on a round number', () => {
  expect(['claude-opus-5-6', 'claude-haiku-4-5-20251001', 'gpt-6.3-astra', 'gemini-4-neon'].map(modelName)).toEqual(['Opus 5.6', 'Haiku 4.5', 'GPT-6.3 Astra', 'gemini-4-neon'])
  expect([niceScale(0), niceScale(7), niceScale(100)]).toEqual([{ max: 1, ticks: [0] }, { max: 8, ticks: [0, 2, 4, 6, 8] }, { max: 100, ticks: [0, 25, 50, 75, 100] }])
})
