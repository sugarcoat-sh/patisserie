import type { UsageRecord } from '@/services/messages'

/*
 * Usage added up: totals, per day, and per model, server and thread. Pure, over the turn records
 * the Messages service works out from each thread's events.
 */

export type Totals = {
  turns: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  /** Only what the harnesses priced (Claude and pi say; meshd prices Codex's turns from OpenAI's list prices, on nodes since it began to) */
  costUsd: number
  /** Turns that said what they cost */
  pricedTurns: number
  durationMs: number
  tools: number
  failed: number
}

export type Group = Totals & { key: string; label: string }

export type Day = Totals & { day: number }

const DAY_MS = 24 * 60 * 60 * 1000

export const emptyTotals = (): Totals => ({
  turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, pricedTurns: 0, durationMs: 0, tools: 0, failed: 0,
})

function add(totals: Totals, record: UsageRecord): void {
  totals.turns++
  totals.inputTokens += record.usage?.inputTokens ?? 0
  totals.outputTokens += record.usage?.outputTokens ?? 0
  totals.cacheReadTokens += record.usage?.cacheReadTokens ?? 0
  totals.cacheWriteTokens += record.usage?.cacheWriteTokens ?? 0
  if (record.usage?.costUsd !== undefined) {
    totals.costUsd += record.usage.costUsd
    totals.pricedTurns++
  }
  totals.durationMs += record.durationMs
  totals.tools += record.tools
  if (record.status === 'failed') totals.failed++
}

/** Midnight, local time, of the day `at` falls on */
export const startOfDay = (at: number) => {
  const date = new Date(at)
  date.setHours(0, 0, 0, 0)
  return date.getTime()
}

export function totals(records: UsageRecord[]): Totals {
  const sum = emptyTotals()
  for (const record of records) add(sum, record)
  return sum
}

/** One entry per day from `from` to `to`, days with nothing included (so a chart's gaps are real) */
export function byDay(records: UsageRecord[], from: number, to: number): Day[] {
  const days = new Map<number, Day>()
  for (let day = startOfDay(from); day <= to; day = startOfDay(day + DAY_MS + DAY_MS / 2)) days.set(day, { ...emptyTotals(), day })
  for (const record of records) {
    const day = days.get(startOfDay(record.at))
    if (day) add(day, record)
  }
  return [...days.values()]
}

/** Grouped by whatever `keyOf` says, most expensive (then most tokens) first */
export function groupBy(records: UsageRecord[], keyOf: (record: UsageRecord) => { key: string; label: string }): Group[] {
  const groups = new Map<string, Group>()
  for (const record of records) {
    const { key, label } = keyOf(record)
    let group = groups.get(key)
    if (!group) groups.set(key, (group = { ...emptyTotals(), key, label }))
    add(group, record)
  }
  return [...groups.values()].sort((a, b) => b.costUsd - a.costUsd || (b.inputTokens + b.outputTokens) - (a.inputTokens + a.outputTokens))
}

/** "1.2M", "34k", "512" */
export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`
  return String(Math.round(count))
}

export function formatCost(usd: number): string {
  if (usd === 0) return '$0'
  if (usd < 0.01) return '<$0.01'
  return `$${usd.toFixed(usd >= 100 ? 0 : 2)}`
}
