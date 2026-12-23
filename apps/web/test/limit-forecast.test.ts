import { describe, expect, it } from 'vitest'
import type { HarnessLimits, LimitsHistory } from '@patisserie/core'

import { forecast, mergeHistory, samplesOf, usedAt, type LimitsCard } from '@/lib/plan-limits'

const HOUR = 60 * 60_000
const MINUTE = 60_000
/** A five-hour window that began at `start`; it's two hours in */
const start = 1_000 * HOUR
const now = start + 2 * HOUR
const window = (usedPercent: number) => ({ usedPercent, windowMinutes: 300, resetsAt: start + 5 * HOUR })
const at = (minutes: number, used: number) => ({ at: start + minutes * MINUTE, used })

describe('forecast', () => {
  it('goes on at the rate of the last hour', () => {
    // 10% in the first hour, 20% in the second: three more of those
    expect(forecast(window(30), [at(0, 0), at(60, 10), at(120, 30)], now)).toEqual({ perHour: 20, overMs: HOUR, atReset: 90 })
  })

  it('says when it runs out, if that’s before it starts over', () => {
    expect(forecast(window(60), [at(0, 0), at(60, 20), at(120, 60)], now)).toEqual({ perHour: 40, overMs: HOUR, atReset: 100, runsOutAt: now + HOUR })
    expect(forecast(window(100), [at(60, 20), at(120, 100)], now)?.runsOutAt).toBeUndefined()
  })

  it('stays where it is when nothing was used lately', () => {
    expect(forecast(window(30), [at(0, 0), at(30, 30), at(120, 30)], now)).toMatchObject({ perHour: 0, atReset: 30 })
  })

  it('makes do with what’s known: since it was first seen, or the window so far', () => {
    expect(forecast(window(30), [at(90, 20), at(120, 30)], now)).toMatchObject({ perHour: 20, overMs: 30 * MINUTE })
    expect(forecast(window(30), [at(120, 30)], now)).toMatchObject({ perHour: 15, overMs: 2 * HOUR })
    // The window began less than an hour ago, with nothing used
    expect(forecast(window(10), [at(20, 8), at(30, 10)], start + 30 * MINUTE)).toMatchObject({ perHour: 20, overMs: 30 * MINUTE })
  })

  it('says nothing too early, or of a window that hasn’t begun or is over', () => {
    expect(forecast(window(5), [at(5, 5)], start + 5 * MINUTE)).toBeUndefined()
    expect(forecast({ usedPercent: 0, windowMinutes: 300 }, [], now)).toBeUndefined()
    expect(forecast(window(5), [at(5, 5)], start + 6 * HOUR)).toBeUndefined()
  })

  it('goes by the last day for a weekly window', () => {
    const weekly = { usedPercent: 40, windowMinutes: 10_080, resetsAt: start + 168 * HOUR }
    expect(forecast(weekly, [at(0, 0), at(24 * 60, 28), at(48 * 60, 40)], start + 48 * HOUR)).toMatchObject({ perHour: 0.5, overMs: 24 * HOUR, atReset: 100 })
  })
})

describe('how a window filled up', () => {
  const limits: HarnessLimits = { harness: 'claude', account: 'a', at: now, session: window(30) }
  const card: LimitsCard = { key: 'k', limits, serverIds: ['x', 'y'] }
  const point = (from: number, until: number, usedPercent: number, resetsAt = start + 5 * HOUR) => ({ at: start + from * MINUTE, until: start + until * MINUTE, usedPercent, resetsAt })
  const history = (session: ReturnType<typeof point>[], extra: Partial<LimitsHistory> = {}): LimitsHistory => ({ harness: 'claude', account: 'a', session, weekly: [], ...extra })

  it('joins what each server on the account saw of this window', () => {
    const samples = samplesOf(card, 'session', {
      // The window before this one doesn't count
      x: [history([point(-60, -50, 90, start), point(10, 30, 5)]), history([point(40, 40, 99)], { harness: 'codex' })],
      // Not known whose it is, and behind the other
      y: [history([point(20, 20, 4), point(60, 60, 12)], { account: undefined })],
      z: [history([point(70, 70, 70)])],
    })
    expect(samples).toEqual([at(10, 5), at(20, 5), at(30, 5), at(60, 12), at(120, 30)])
    expect([usedAt(samples, start), usedAt(samples, at(45, 0).at), usedAt(samples, at(90, 0).at)]).toEqual([undefined, 8.5, 21])
  })

  it('takes on what’s new, and a point that went on', () => {
    const before = [history([point(0, 5, 1), point(10, 12, 2)])]
    expect(mergeHistory(before, [history([point(10, 20, 2), point(25, 25, 3)])])).toEqual([history([point(0, 5, 1), point(10, 20, 2), point(25, 25, 3)])])
  })
})
