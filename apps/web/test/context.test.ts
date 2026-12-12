import { expect, test } from 'vitest'

import { compactionOutlook, durationUntil, isNearlyFull, untilLabel } from '@/lib/context'

const now = 1_000_000

test('the composer says when the node will compact an idle thread before its cache expires', () => {
  const meta = { activity: 'idle' as const, context: { tokens: 120_000, window: 200_000 }, compaction: { idle: true, plannedAt: now + 12 * 60_000 } }
  expect(compactionOutlook(meta, now)).toEqual({ kind: 'planned', at: now + 12 * 60_000, tokens: 120_000 })
  // Past, or while a turn runs (which calls it off): nothing to say
  expect(compactionOutlook({ ...meta, compaction: { idle: true, plannedAt: now - 1 } }, now)).toBeNull()
  expect(compactionOutlook({ ...meta, activity: 'thinking' }, now)).toBeNull()
})

test('the composer says when the context is nearly where the agent compacts by itself, and whether that can be skipped', () => {
  const context = { window: 200_000, compactAt: 160_000 }
  expect(compactionOutlook({ activity: 'idle', context: { ...context, tokens: 100_000 } }, now)).toBeNull()
  expect(compactionOutlook({ activity: 'idle', context: { ...context, tokens: 140_000 }, compaction: { skip: true } }, now))
    .toEqual({ kind: 'auto', percent: 70, over: false, skippable: true })
  expect(compactionOutlook({ activity: 'idle', context: { ...context, tokens: 165_000 }, compaction: { manual: true } }, now))
    .toEqual({ kind: 'auto', percent: 83, over: true, skippable: false })
  // A harness that doesn't say where it compacts: nothing to foresee
  expect(compactionOutlook({ activity: 'idle', context: { tokens: 190_000, window: 200_000 } }, now)).toBeNull()
  expect(compactionOutlook({ activity: 'idle', context: null }, now)).toBeNull()
})

test('nearly full is nearly where it compacts, or else the window’s edge', () => {
  expect(isNearlyFull({ tokens: 140_000, window: 200_000, compactAt: 160_000 })).toBe(true)
  expect(isNearlyFull({ tokens: 140_000, window: 200_000 })).toBe(false)
  expect(isNearlyFull({ tokens: 180_000, window: 200_000 })).toBe(true)
  expect(isNearlyFull({ tokens: 180_000 })).toBe(false)
})

test('how long until something happens', () => {
  expect(untilLabel(now + 20_000, now)).toBe('in under a minute')
  expect(untilLabel(now + 12 * 60_000, now)).toBe('in 12 min')
  expect(untilLabel(now + 65 * 60_000, now)).toBe('in 1 h 5 min')
  expect(untilLabel(now + 120 * 60_000, now)).toBe('in 2 h')
  expect(durationUntil(now + 20_000, now)).toBe('<1 min')
  expect(durationUntil(now + 12 * 60_000, now)).toBe('12 min')
})
