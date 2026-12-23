import type { ModelUsage } from '@patisserie/core'

import type { UsageRecord } from '@/services/messages'

/*
 * Usage added up: totals, per day, and per model, server and thread. Pure, over the turn records
 * the Messages service works out from each thread's events.
 */

export type Totals = {
  turns: number
  /** Input at full price: neither read from the prompt cache nor written to it */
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

/** `models`: the day's by model (see `modelKey`) */
export type Day = Totals & { day: number; models: Map<string, Totals> }

const DAY_MS = 24 * 60 * 60 * 1000

export const emptyTotals = (): Totals => ({
  turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, pricedTurns: 0, durationMs: 0, tools: 0, failed: 0,
})

/** Harnesses that count what's read from and written to the cache within input, as their providers' APIs do; the others count it apart */
const CACHE_WITHIN_INPUT = new Set<string | undefined>(['codex', 'antigravity'])

function addTokens(totals: Totals, record: UsageRecord, usage: ModelUsage | undefined): void {
  const read = usage?.cacheReadTokens ?? 0
  const written = usage?.cacheWriteTokens ?? 0
  const input = usage?.inputTokens ?? 0
  totals.inputTokens += CACHE_WITHIN_INPUT.has(record.harness) ? Math.max(0, input - read - written) : input
  totals.outputTokens += usage?.outputTokens ?? 0
  totals.cacheReadTokens += read
  totals.cacheWriteTokens += written
  if (usage?.costUsd !== undefined) {
    totals.costUsd += usage.costUsd
    totals.pricedTurns++
  }
}

function add(totals: Totals, record: UsageRecord): void {
  addTokens(totals, record, record.usage)
  addTurn(totals, record)
}

function addTurn(totals: Totals, record: UsageRecord): void {
  totals.turns++
  totals.durationMs += record.durationMs
  totals.tools += record.tools
  if (record.status === 'failed') totals.failed++
}

export const allTokens = (totals: Totals) => totals.inputTokens + totals.cacheReadTokens + totals.cacheWriteTokens + totals.outputTokens

/** What a model's usage goes under: its id, or the harness's default when a turn didn't say which it ran */
const modelKey = (record: UsageRecord, model = record.model) => model || `${record.harness ?? 'unknown'}:default`

/** A turn's usage by model: its subagents may have run others than the thread's */
function byModelOf(record: UsageRecord): [key: string, usage: ModelUsage | undefined][] {
  const models = Object.entries(record.usage?.models ?? {})
  if (!models.length) return [[modelKey(record), record.usage]]
  return models.map(([model, usage]) => [modelKey(record, model), usage])
}

/** Add a turn to each model that had a part in it. The turn itself, and its time, count for the one that did most */
function addByModel(models: Map<string, Totals>, record: UsageRecord): void {
  const parts = byModelOf(record)
  const size = (usage: ModelUsage | undefined) => usage?.costUsd ?? 0
  const main = parts.reduce((most, part) => (size(part[1]) > size(most[1]) ? part : most))
  for (const part of parts) {
    let totals = models.get(part[0])
    if (!totals) models.set(part[0], (totals = emptyTotals()))
    addTokens(totals, record, part[1])
    if (part === main) addTurn(totals, record)
  }
}

/**
 * What Claude's turns cost, each by itself. Until nodes recorded usage by model, they gave Claude Code's
 * running total for the session as the cost of each of its turns, so a thread's tenth turn had the
 * nine before it in it as well: what such a turn cost is what was added since the one before. A total
 * lower than that one's started over. One higher than the next was two totals added together (an
 * agent that reported in twice in a turn), and the next says what it should have been.
 * `records`: oldest first, all there are of each thread
 */
export function withOwnCosts(records: UsageRecord[]): UsageRecord[] {
  const isTotal = ({ harness, usage }: UsageRecord) => harness === 'claude' && usage?.costUsd !== undefined && !usage.models
  const threads = new Map<string, number[]>()
  records.forEach((record, index) => {
    if (!isTotal(record)) return
    const key = `${record.serverId}|${record.threadId}`
    const turns = threads.get(key)
    if (turns) turns.push(index)
    else threads.set(key, [index])
  })
  const fixed = [...records]
  for (const turns of threads.values()) {
    let before = 0
    turns.forEach((index, turn) => {
      const record = records[index]!
      const next = records[turns[turn + 1] ?? -1]?.usage?.costUsd
      const said = record.usage!.costUsd!
      const total = next !== undefined && next < said && next >= before ? next : said
      fixed[index] = { ...record, usage: { ...record.usage!, costUsd: total >= before ? total - before : total } }
      before = total
    })
  }
  return fixed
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
  for (let day = startOfDay(from); day <= to; day = startOfDay(day + DAY_MS + DAY_MS / 2)) days.set(day, { ...emptyTotals(), day, models: new Map() })
  for (const record of records) {
    const day = days.get(startOfDay(record.at))
    if (!day) continue
    add(day, record)
    addByModel(day.models, record)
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
  return [...groups.values()].sort(mostFirst)
}

const mostFirst = (a: Totals, b: Totals) => b.costUsd - a.costUsd || allTokens(b) - allTokens(a)

/** The same by model, each turn split between those it ran */
export function groupByModel(records: UsageRecord[], labelOf: (key: string) => string): Group[] {
  const models = new Map<string, Totals>()
  for (const record of records) addByModel(models, record)
  return [...models].map(([key, totals]) => ({ ...totals, key, label: labelOf(key) })).sort(mostFirst)
}

/** Colours there are for models in the chart (`--series-1` to `--series-8`); the rest are "Other" */
export const MODEL_COLORS = 8
const LATELY_MS = 30 * DAY_MS

/**
 * Which colour each model has, from 1. Worked out from every turn there is, not just those shown, so a
 * model keeps its colour whatever the period. When there are more models than colours, those used the
 * most lately have one. In the order they were first used, so a new model doesn't change the others'
 */
export function modelColors(records: UsageRecord[], now = Date.now()): Map<string, number> {
  const rank = (some: UsageRecord[]) => groupByModel(some, (key) => key).map(({ key }) => key)
  const most = new Set([...rank(records.filter(({ at }) => at >= now - LATELY_MS)), ...rank(records)])
  const coloured = new Set([...most].slice(0, MODEL_COLORS))
  const colors = new Map<string, number>()
  for (const record of records) for (const [key] of byModelOf(record)) if (coloured.has(key) && !colors.has(key)) colors.set(key, colors.size + 1)
  return colors
}

/** Models drawn as one: one with a colour of its own, or all those without */
export type ModelSeries = Totals & { key: string; label: string; color: string; models: string[] }

/** What the chart stacks, from the bottom up: each model in the order of the colours, then the rest together */
export function modelSeries(groups: Group[], colors: Map<string, number>): ModelSeries[] {
  const own = groups.filter(({ key }) => colors.has(key)).sort((a, b) => colors.get(a.key)! - colors.get(b.key)!)
  const rest = groups.filter(({ key }) => !colors.has(key))
  const series = own.map((group): ModelSeries => ({ ...group, color: `var(--series-${colors.get(group.key)})`, models: [group.key] }))
  if (!rest.length) return series
  const other = emptyTotals()
  for (const group of rest) for (const amount of Object.keys(other) as (keyof Totals)[]) other[amount] += group[amount]
  return [...series, { ...other, key: 'other', label: 'Other models', color: 'var(--status-idle)', models: rest.map(({ key }) => key) }]
}

/** An axis from nothing to a round number no less than `most`, with a line at every quarter or so */
export function niceScale(most: number): { max: number; ticks: number[] } {
  if (!(most > 0)) return { max: 1, ticks: [0] }
  const rough = most / 4
  const power = 10 ** Math.floor(Math.log10(rough))
  const step = [1, 2, 2.5, 5, 10].map((times) => times * power).find((size) => size >= rough * 0.999)!
  const count = Math.ceil(most / step - 1e-9)
  return { max: step * count, ticks: Array.from({ length: count + 1 }, (_, index) => step * index) }
}

/** A model's name for people, when no server lists it: "Opus 5.6" for `claude-opus-5-6`, "GPT-6.3 Astra" for `gpt-6.3-astra` */
export function modelName(id: string): string {
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id)
  if (claude) return `${capital(claude[1]!)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  const gpt = /^gpt-([\d.]+)((?:-[a-z]+)*)$/.exec(id)
  if (gpt) return [`GPT-${gpt[1]}`, ...gpt[2]!.split('-').filter(Boolean).map(capital)].join(' ')
  return id
}

const capital = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

/** "3.4B", "1.2M", "34k", "512" */
export function formatTokens(count: number): string {
  if (count >= 1_000_000_000) return `${(count / 1_000_000_000).toFixed(count >= 10_000_000_000 ? 0 : 1)}B`
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(count >= 10_000_000 ? 0 : 1)}M`
  if (count >= 1_000) return `${(count / 1_000).toFixed(count >= 10_000 ? 0 : 1)}k`
  return String(Math.round(count))
}

export function formatCost(usd: number): string {
  if (usd === 0) return '$0'
  if (usd < 0.01) return '<$0.01'
  return `$${usd.toFixed(usd >= 100 ? 0 : 2)}`
}
