import type { HarnessLimits, LimitPoint, LimitsHistory, LimitWindow } from '@patisserie/core'

/*
 * Pace through a subscription's usage window: how much is left against how much would be left had
 * it been used evenly. Pure, over what a server's `harness.limits` reports.
 */

/**
 * `ahead`: using it faster than the window allows for (less left than the time left);
 * `behind`: slower (more left); `on`: within a few points of even
 */
export type Pace = 'ahead' | 'on' | 'behind'

export type WindowPace = {
  /** Percent of the window left to use, 0–100 */
  remaining: number
  /** Percent that would be left now, used evenly: the share of the window's time still to come. Unknown without a reset time */
  target?: number
  pace?: Pace
}

/** How far either side of the target still counts as on pace, in percentage points */
export const ON_PACE_POINTS = 5

const clamp = (value: number) => Math.min(100, Math.max(0, value))

export function windowPace(window: LimitWindow, now = Date.now()): WindowPace {
  const remaining = clamp(100 - window.usedPercent)
  if (window.resetsAt === undefined || window.windowMinutes <= 0) return { remaining }
  const target = clamp((100 * (window.resetsAt - now)) / (window.windowMinutes * 60_000))
  const pace: Pace = remaining < target - ON_PACE_POINTS ? 'ahead' : remaining > target + ON_PACE_POINTS ? 'behind' : 'on'
  return { remaining, target, pace }
}

export const PACE_LABELS: Record<Pace, string> = { ahead: 'Ahead of pace', on: 'On pace', behind: 'Behind pace' }

/** "5-hour", "Weekly", or the window's length for anything else */
export function windowName(window: LimitWindow): string {
  if (window.windowMinutes === 300) return '5-hour'
  if (window.windowMinutes === 7 * 24 * 60) return 'Weekly'
  if (window.windowMinutes % (24 * 60) === 0) return `${window.windowMinutes / (24 * 60)}-day`
  if (window.windowMinutes % 60 === 0) return `${window.windowMinutes / 60}-hour`
  return `${window.windowMinutes}-minute`
}

/** "in 2h 14m", "in 3d 4h", "in 12m", or "now" once it's passed */
export function formatResetsIn(resetsAt: number, now = Date.now()): string {
  const minutes = Math.ceil((resetsAt - now) / 60_000)
  if (minutes <= 0) return 'now'
  if (minutes < 60) return `in ${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `in ${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`
  return `in ${Math.floor(hours / 24)}d${hours % 24 ? ` ${hours % 24}h` : ''}`
}

/** "40 minutes", "1 hour", "3 hours", "2 days": roughly how long */
export function formatSpan(ms: number): string {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 55) return `${Math.max(1, minutes)} ${minutes <= 1 ? 'minute' : 'minutes'}`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return hours === 1 ? '1 hour' : `${hours} hours`
  return `${Math.round(hours / 24)} days`
}

/** "Max", "Pro", "Plus": a plan as providers name it, capitalised */
export const planName = (plan: string) => plan.charAt(0).toUpperCase() + plan.slice(1)

/** One harness's limits as shown: an account's reading, and every server that reported it */
export type LimitsCard = { key: string; limits: HarnessLimits; serverIds: string[] }

const windowKey = (window?: LimitWindow) => (window ? `${window.usedPercent}@${window.resetsAt ?? ''}` : '')

/**
 * A window's reset moving later by more than this means it has started over since the other
 * reading. Less is a reading's own drift: Codex counts a window that hasn't started from now
 */
const STARTED_OVER_MS = 10 * 60_000

/**
 * Two readings of one account's window: the newer window once it has started over, otherwise the one
 * with less left, as it's the safer one to go by
 */
function mergeWindow(a?: LimitWindow, b?: LimitWindow): LimitWindow | undefined {
  if (!a || !b) return a ?? b
  if (a.resetsAt !== undefined && b.resetsAt !== undefined && Math.abs(b.resetsAt - a.resetsAt) > STARTED_OVER_MS) {
    return b.resetsAt > a.resetsAt ? b : a
  }
  return b.usedPercent > a.usedPercent ? b : a
}

/** Another server's reading of the same account, folded into what the card shows */
function mergeLimits(card: HarnessLimits, limits: HarnessLimits): HarnessLimits {
  const latest = limits.at > card.at ? limits : card
  const session = mergeWindow(card.session, limits.session)
  const weekly = mergeWindow(card.weekly, limits.weekly)
  const { session: _session, weekly: _weekly, ...rest } = latest
  return { ...rest, ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) }
}

/**
 * Servers' readings as cards, one per account. Servers say whose account they read (`account`), and
 * those on the same one share a card; where they disagree, each window shows the reading with less
 * left. Servers from before they said are matched by reporting the same windows instead. A harness
 * that no server could read shows once, with why, only while none could
 */
export function limitsCards(readings: { serverId: string; limits: HarnessLimits }[]): LimitsCard[] {
  const cards = new Map<string, LimitsCard>()
  const read = new Set(readings.filter(({ limits }) => limits.session || limits.weekly).map(({ limits }) => limits.harness))
  for (const { serverId, limits } of readings) {
    const available = Boolean(limits.session || limits.weekly)
    if (!available && read.has(limits.harness)) continue
    const key = !available
      ? `${limits.harness}|unavailable`
      : limits.account
        ? `${limits.harness}|account|${limits.account}`
        : `${limits.harness}|${limits.plan ?? ''}|${windowKey(limits.session)}|${windowKey(limits.weekly)}`
    const card = cards.get(key)
    if (!card) cards.set(key, { key, limits, serverIds: [serverId] })
    else {
      card.serverIds.push(serverId)
      card.limits = limits.account && available ? mergeLimits(card.limits, limits) : limits.at > card.limits.at ? limits : card.limits
    }
  }
  const order = (card: LimitsCard) => (card.limits.session || card.limits.weekly ? 0 : 1)
  return [...cards.values()].sort((a, b) => order(a) - order(b) || a.limits.harness.localeCompare(b.limits.harness))
}

/** Which of a plan's windows */
export type WindowKind = 'session' | 'weekly'

const HOUR_MS = 60 * 60_000

const sameAccount = (a: string | undefined, b: string | undefined) => !a || !b || a === b

/** A server's history, with what it has said since (`harness.limits.history`): a point still going when it was last asked comes again */
export function mergeHistory(before: LimitsHistory[], news: LimitsHistory[]): LimitsHistory[] {
  const key = ({ harness, account }: LimitsHistory) => `${harness}|${account ?? ''}`
  const points = (old: LimitPoint[], more: LimitPoint[]) => {
    // News is of the end: there can be weeks before it, which stay as they are
    const from = Math.min(...more.map(({ at }) => at))
    let end = old.length
    while (end && old[end - 1]!.at >= from) end--
    return [...old.slice(0, end), ...[...new Map([...old.slice(end), ...more].map((point) => [point.at, point])).values()].sort((a, b) => a.at - b.at)]
  }
  const merged = new Map(before.map((history) => [key(history), history]))
  for (const history of news) {
    const old = merged.get(key(history))
    merged.set(key(history), old ? { ...history, session: points(old.session, history.session), weekly: points(old.weekly, history.weekly) } : history)
  }
  return [...merged.values()]
}

/** How much was used at a moment */
export type Sample = { at: number; used: number }

/**
 * How the window a card shows filled up, from every server on that account, up to what the card says
 * now. Within a window less is never used than before, so where servers differ it's the most any saw
 */
export function samplesOf(card: LimitsCard, kind: WindowKind, histories: Record<string, LimitsHistory[]>): Sample[] {
  const window = card.limits[kind]
  if (!window) return []
  const samples = card.serverIds
    .flatMap((serverId) => histories[serverId] ?? [])
    .filter(({ harness, account }) => harness === card.limits.harness && sameAccount(account, card.limits.account))
    .flatMap((history) => history[kind])
    .filter(({ at, resetsAt }) => at <= card.limits.at && (resetsAt === undefined || window.resetsAt === undefined
      ? resetsAt === window.resetsAt
      : Math.abs(resetsAt - window.resetsAt) <= STARTED_OVER_MS))
    .flatMap(({ at, until, usedPercent }): Sample[] => (until > at ? [{ at, used: usedPercent }, { at: until, used: usedPercent }] : [{ at, used: usedPercent }]))
  samples.push({ at: card.limits.at, used: window.usedPercent })
  samples.sort((a, b) => a.at - b.at)
  let most = 0
  return samples.map(({ at, used }) => ({ at, used: Math.min(window.usedPercent, (most = Math.max(most, used))) }))
}

/** How much was used at `at`, as if it went evenly from each sample to the next */
export function usedAt(samples: Sample[], at: number): number | undefined {
  const next = samples.findIndex((sample) => sample.at >= at)
  if (next === -1) return samples.at(-1)?.used
  const [a, b] = [samples[next - 1], samples[next]!]
  if (!a) return b.at === at ? b.used : undefined
  return a.used + ((b.used - a.used) * (at - a.at)) / (b.at - a.at)
}

export type Forecast = {
  /** Points of the window used an hour */
  perHour: number
  /** What that's from: use since this long ago */
  overMs: number
  /** Percent used when the window starts over, if it goes on like this. At most 100 */
  atReset: number
  /** When it would be all used, if that's before it starts over */
  runsOutAt?: number
}

/** Less than this says nothing of what's to come */
const FORECAST_LEAST_MS = 10 * 60_000

/**
 * Where a window is heading, going by how much was used lately: the last hour of a short window, the last day of
 * a longer one, as people sleep. When what's known of it doesn't go back that far, by what is known,
 * or by all of the window so far. Nothing when it's too early to say
 */
export function forecast(window: LimitWindow, samples: Sample[], now = Date.now()): Forecast | undefined {
  const { resetsAt, usedPercent, windowMinutes } = window
  if (resetsAt === undefined || resetsAt <= now) return undefined
  const start = resetsAt - windowMinutes * 60_000
  const lately = now - (windowMinutes <= 24 * 60 ? HOUR_MS : 24 * HOUR_MS)
  const first = samples[0]
  // A window starts with nothing used
  let from: Sample = { at: start, used: 0 }
  if (lately > start && first) {
    if (first.at <= lately) from = { at: lately, used: usedAt(samples, lately) ?? 0 }
    else if (now - first.at >= FORECAST_LEAST_MS) from = first
  }
  const overMs = now - from.at
  if (overMs < FORECAST_LEAST_MS) return undefined
  const perHour = Math.max(0, usedPercent - from.used) / (overMs / HOUR_MS)
  const atReset = usedPercent + (perHour * (resetsAt - now)) / HOUR_MS
  if (atReset <= 100 || usedPercent >= 100) return { perHour, overMs, atReset: Math.min(100, atReset) }
  return { perHour, overMs, atReset: 100, runsOutAt: now + ((100 - usedPercent) / perHour) * HOUR_MS }
}
