import type { HarnessLimits, LimitWindow } from '@patisserie/core'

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
