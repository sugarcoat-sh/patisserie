import { describe, expect, test } from 'vitest'

import { formatResetsIn, limitsCards, windowName, windowPace } from '../src/lib/plan-limits'

const HOUR = 60 * 60_000
const DAY = 24 * HOUR
const WEEK = 7 * 24 * 60

describe('windowPace', () => {
  const now = 1_000_000_000_000

  test('on day 3 of the week, even use leaves about 58%', () => {
    // Three days in: four of the seven still to come
    const pace = windowPace({ usedPercent: 43, windowMinutes: WEEK, resetsAt: now + 4 * DAY }, now)
    expect(pace.target).toBeCloseTo(57.1, 1)
    expect(pace).toMatchObject({ remaining: 57, pace: 'on' })
  })

  test('less left than the time left is ahead of pace; more is behind', () => {
    expect(windowPace({ usedPercent: 70, windowMinutes: WEEK, resetsAt: now + 4 * DAY }, now).pace).toBe('ahead')
    expect(windowPace({ usedPercent: 10, windowMinutes: WEEK, resetsAt: now + 4 * DAY }, now).pace).toBe('behind')
  })

  test('within a few points of the target is on pace', () => {
    // Two and a half hours of five to go: 50% is the target
    expect(windowPace({ usedPercent: 46, windowMinutes: 300, resetsAt: now + 2.5 * HOUR }, now).pace).toBe('on')
    expect(windowPace({ usedPercent: 54, windowMinutes: 300, resetsAt: now + 2.5 * HOUR }, now).pace).toBe('on')
    expect(windowPace({ usedPercent: 56, windowMinutes: 300, resetsAt: now + 2.5 * HOUR }, now).pace).toBe('ahead')
  })

  test('without a reset time there is no target', () => {
    expect(windowPace({ usedPercent: 20, windowMinutes: 300 }, now)).toEqual({ remaining: 80 })
  })

  test('keeps to 0–100 past the reset or over the limit', () => {
    expect(windowPace({ usedPercent: 120, windowMinutes: 300, resetsAt: now - HOUR }, now)).toEqual({ remaining: 0, target: 0, pace: 'on' })
  })
})

describe('windowName', () => {
  test('names the usual windows', () => {
    expect(windowName({ usedPercent: 0, windowMinutes: 300 })).toBe('5-hour')
    expect(windowName({ usedPercent: 0, windowMinutes: WEEK })).toBe('Weekly')
    expect(windowName({ usedPercent: 0, windowMinutes: 30 * 24 * 60 })).toBe('30-day')
  })
})

describe('formatResetsIn', () => {
  test('counts down in the largest units that fit', () => {
    expect(formatResetsIn(12 * 60_000, 0)).toBe('in 12m')
    expect(formatResetsIn(2 * HOUR + 14 * 60_000, 0)).toBe('in 2h 14m')
    expect(formatResetsIn(3 * DAY + 4 * HOUR, 0)).toBe('in 3d 4h')
    expect(formatResetsIn(-5, 0)).toBe('now')
  })
})

describe('limitsCards', () => {
  const window = { usedPercent: 40, windowMinutes: 300, resetsAt: 5_000 }

  test('servers on the same account share a card, showing the latest reading', () => {
    const cards = limitsCards([
      { serverId: 'a', limits: { harness: 'codex', at: 1, plan: 'plus', session: window } },
      { serverId: 'b', limits: { harness: 'codex', at: 2, plan: 'plus', session: window } },
      { serverId: 'c', limits: { harness: 'codex', at: 3, plan: 'plus', session: { ...window, usedPercent: 90 } } },
    ])
    expect(cards.map((card) => [card.serverIds, card.limits.at])).toEqual([[['a', 'b'], 2], [['c'], 3]])
  })

  test('servers signed in to one account share a card even when their readings differ, showing the one with less left', () => {
    const weekly = { usedPercent: 40, windowMinutes: WEEK, resetsAt: 9 * DAY }
    const cards = limitsCards([
      { serverId: 'a', limits: { harness: 'claude', at: 1, plan: 'pro', account: 'x', session: window, weekly } },
      // Read a moment later: the 5-hour window has moved on, the weekly one not yet
      { serverId: 'b', limits: { harness: 'claude', at: 2, plan: 'pro', account: 'x', session: { ...window, usedPercent: 45, resetsAt: 5_000 + 60_000 }, weekly: { ...weekly, usedPercent: 38 } } },
      { serverId: 'c', limits: { harness: 'claude', at: 3, plan: 'pro', account: 'y', session: window } },
    ])
    expect(cards.map((card) => [card.key, card.serverIds])).toEqual([['claude|account|x', ['a', 'b']], ['claude|account|y', ['c']]])
    expect(cards[0]!.limits).toMatchObject({ at: 2, session: { usedPercent: 45 }, weekly: { usedPercent: 40 } })
  })

  test('a window that has started over since another reading of it shows the new one', () => {
    const old = { usedPercent: 90, windowMinutes: 300, resetsAt: HOUR }
    const fresh = { usedPercent: 3, windowMinutes: 300, resetsAt: 6 * HOUR }
    const [card] = limitsCards([
      { serverId: 'a', limits: { harness: 'codex', at: 1, account: 'x', session: old } },
      { serverId: 'b', limits: { harness: 'codex', at: 2, account: 'x', session: fresh } },
    ])
    expect(card!.limits.session).toEqual(fresh)
  })

  test('says why a harness has no limits only while no server could read them', () => {
    const unavailable = { serverId: 'a', limits: { harness: 'claude' as const, at: 1, unavailable: 'An API key has no plan limits' } }
    expect(limitsCards([unavailable]).map((card) => card.limits.unavailable)).toEqual(['An API key has no plan limits'])
    const read = { serverId: 'b', limits: { harness: 'claude' as const, at: 1, weekly: { ...window, windowMinutes: 10080 } } }
    expect(limitsCards([unavailable, read]).map((card) => card.serverIds)).toEqual([['b']])
  })
})
