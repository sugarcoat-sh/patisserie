import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { claudeAccount, claudeLimits } from '../src/harness/claude'
import { codexLimits, codexRequestLimits } from '../src/harness/codex/codex'
import type { GetAccountRateLimitsResponse } from '../src/harness/codex/protocol/v2/GetAccountRateLimitsResponse'
import type { HarnessAdapter, LimitsReading } from '../src/harness/harness'
import { PlanLimits } from '../src/limits'
import { LimitsLog } from '../src/limits-log'

type ClaudeReport = Parameters<typeof claudeLimits>[0]

describe('claudeLimits', () => {
  it('reads the five-hour and weekly windows', () => {
    const report = {
      subscription_type: 'max',
      rate_limits_available: true,
      rate_limits: {
        five_hour: { utilization: 42, resets_at: '2026-12-03T10:00:00Z' },
        seven_day: { utilization: 17.5, resets_at: null },
      },
    } as unknown as ClaudeReport
    expect(claudeLimits(report)).toEqual({
      plan: 'max',
      session: { usedPercent: 42, windowMinutes: 300, resetsAt: Date.parse('2026-12-03T10:00:00Z') },
      weekly: { usedPercent: 17.5, windowMinutes: 10080 },
    })
  })

  it('says why when the sign-in has no plan limits', () => {
    const report = { subscription_type: null, rate_limits_available: false, rate_limits: null } as unknown as ClaudeReport
    expect(claudeLimits(report)).toEqual({ unavailable: expect.any(String) })
  })
})

describe('claudeAccount', () => {
  it('is the same for one account however its email is written, and differs by organization', () => {
    const account = claudeAccount({ email: 'Someone@example.test', organization: 'Personal' })
    expect(account).toMatch(/^[0-9a-f]{32}$/)
    expect(claudeAccount({ email: 'someone@example.test', organization: 'Personal' })).toBe(account)
    expect(claudeAccount({ email: 'someone@example.test', organization: 'Team' })).not.toBe(account)
  })

  it('is absent when Claude doesn’t say whose sign-in it is', () => {
    expect(claudeAccount({ tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN' })).toBeUndefined()
    expect(claudeAccount(undefined)).toBeUndefined()
  })
})

describe('codexLimits', () => {
  const window = (usedPercent: number, windowDurationMins: number | null, resetsAt: number | null) => ({ usedPercent, windowDurationMins, resetsAt })
  const response = (primary: ReturnType<typeof window> | null, secondary: ReturnType<typeof window> | null) => ({
    rateLimits: { limitId: 'codex', primary, secondary, planType: 'plus' },
    rateLimitsByLimitId: null,
  }) as unknown as GetAccountRateLimitsResponse

  it('sorts the windows by length, with resets in milliseconds', () => {
    expect(codexLimits(response(window(12, 300, 1_800_000_000), window(30, 10080, 1_800_500_000)))).toEqual({
      plan: 'plus',
      session: { usedPercent: 12, windowMinutes: 300, resetsAt: 1_800_000_000_000 },
      weekly: { usedPercent: 30, windowMinutes: 10080, resetsAt: 1_800_500_000_000 },
    })
    // A weekly window in the primary slot is still the weekly one
    expect(codexLimits(response(window(5, 10080, null), null))).toEqual({ plan: 'plus', weekly: { usedPercent: 5, windowMinutes: 10080 } })
  })

  it('says why when there are no windows', () => {
    expect(codexLimits(response(null, null)).unavailable).toBeTruthy()
  })

  it('reads what comes with a request, but not another quota’s, or nothing', () => {
    expect(codexRequestLimits(response(window(12, 300, null), null))).toEqual({ plan: 'plus', session: { usedPercent: 12, windowMinutes: 300 } })
    expect(codexRequestLimits(response(null, null))).toBeUndefined()
    const other = response(window(12, 300, null), null)
    expect(codexRequestLimits({ rateLimits: { ...other.rateLimits, limitId: 'some-model' } })).toBeUndefined()
  })
})

describe('PlanLimits', () => {
  const adapter = (read: () => Promise<LimitsReading>) => {
    const calls = { count: 0 }
    const harness = { id: 'codex', limits: () => (calls.count++, read()) } as unknown as HarnessAdapter
    return { harness, calls }
  }

  it('shares a reading for a minute, and reads again when asked for a fresh one', async () => {
    let now = 1_000_000
    const { harness, calls } = adapter(async () => ({ session: { usedPercent: 10, windowMinutes: 300 } }))
    const limits = new PlanLimits({ harnesses: [harness], env: () => ({}), now: () => now })

    const [first] = await Promise.all([limits.read(), limits.read()])
    expect(first).toEqual([{ harness: 'codex', at: 1_000_000, session: { usedPercent: 10, windowMinutes: 300 } }])
    expect(calls.count).toBe(1)

    now += 30_000
    await limits.read()
    expect(calls.count).toBe(1)
    await limits.read({ fresh: true })
    expect(calls.count).toBe(2)

    now += 61_000
    await limits.read()
    expect(calls.count).toBe(3)
  })

  it('answers why when a harness fails, and tries again next time', async () => {
    const { harness, calls } = adapter(async () => {
      throw new Error('no network')
    })
    const limits = new PlanLimits({ harnesses: [harness], env: () => ({}) })
    const [reading] = await limits.read()
    expect(reading?.unavailable).toContain('no network')
    await limits.read()
    expect(calls.count).toBe(2)
  })

  it('leaves out harnesses that can’t say', async () => {
    const limits = new PlanLimits({ harnesses: [{ id: 'pi' } as unknown as HarnessAdapter], env: () => ({}) })
    expect(await limits.read()).toEqual([])
  })
})

describe('limits kept up by agents’ own requests', () => {
  const HOUR = 60 * 60_000
  const start = 1_000 * HOUR
  const window = (usedPercent: number, resetsAt = start + 3 * HOUR) => ({ usedPercent, windowMinutes: 300, resetsAt })
  const weekly = { usedPercent: 20, windowMinutes: 10_080, resetsAt: start + 90 * HOUR }

  async function setUp(read: () => Promise<LimitsReading> = async () => ({ plan: 'max', account: 'a', session: window(10), weekly })) {
    const path = join(await mkdtemp(join(tmpdir(), 'limits-')), 'meshd.db')
    const calls = { count: 0 }
    const clock = { now: start }
    const harness = { id: 'claude', limits: () => (calls.count++, read()) } as unknown as HarnessAdapter
    const open = () => new PlanLimits({ harnesses: [harness], env: () => ({}), log: new LimitsLog(path, clock.now), now: () => clock.now })
    return { limits: open(), open, calls, clock }
  }

  it('answers with what a request said, without starting the harness, still knowing whose plan it is', async () => {
    const { limits, calls, clock } = await setUp()
    await limits.read()
    clock.now += 30 * 60_000
    limits.heard({ harness: 'claude', at: clock.now, session: window(14) })
    expect(await limits.read()).toEqual([{ harness: 'claude', at: clock.now, plan: 'max', account: 'a', session: window(14), weekly }])
    expect(calls.count).toBe(1)
  })

  it('answers at once with an old reading, and reads again behind it', async () => {
    let used = 10
    const { limits, calls, clock } = await setUp(async () => ({ session: window(used) }))
    await limits.read()
    used = 25
    clock.now += 5 * 60_000
    expect((await limits.read())[0]?.session?.usedPercent).toBe(10)
    expect(calls.count).toBe(2)
    await vi.waitFor(async () => expect((await limits.read())[0]?.session?.usedPercent).toBe(25))
    expect(calls.count).toBe(2)
  })

  it('shows what requests say when the sign-in can only run the model, and why not once that’s past', async () => {
    const { limits, clock } = await setUp(async () => ({ unavailable: 'can’t', canSignIn: true }))
    expect(await limits.read()).toEqual([{ harness: 'claude', at: start, unavailable: 'can’t', canSignIn: true }])
    limits.heard({ harness: 'claude', at: start, session: window(14) })
    expect(await limits.read({ fresh: true })).toEqual([{ harness: 'claude', at: start, session: window(14) }])
    clock.now += 4 * HOUR
    expect((await limits.read())[0]?.unavailable).toBe('can’t')
  })

  it('asks a harness whose requests don’t say as its agents work, once a minute at most', async () => {
    const { limits, calls, clock } = await setUp()
    limits.worked('claude')
    limits.worked('claude')
    expect(calls.count).toBe(1)
    await limits.read()
    clock.now += 61_000
    limits.worked('claude')
    expect(calls.count).toBe(2)
    await limits.read()
    // From now on its requests do
    limits.heard({ harness: 'claude', at: clock.now, session: window(14) })
    clock.now += 61_000
    limits.worked('claude')
    expect(calls.count).toBe(2)
  })

  it('keeps how each window filled up, a point per change, for the next start too', async () => {
    const { limits, open, clock } = await setUp()
    // Before anyone said whose plan it is
    limits.heard({ harness: 'claude', at: start - 60_000, session: window(9) })
    await limits.read({ fresh: true })
    const minute = (at: number, session: ReturnType<typeof window>) => {
      clock.now = start + at * 60_000
      limits.heard({ harness: 'claude', at: clock.now, session })
    }
    minute(1, window(10))
    minute(2, window(12))
    // The same number, rounded
    minute(3, window(11.6))
    minute(200, window(1, start + 8 * HOUR))
    const at = (minutes: number) => start + minutes * 60_000
    const session = [
      { at: at(-1), until: at(-1), usedPercent: 9, resetsAt: start + 3 * HOUR },
      { at: at(0), until: at(1), usedPercent: 10, resetsAt: start + 3 * HOUR },
      { at: at(2), until: at(3), usedPercent: 12, resetsAt: start + 3 * HOUR },
      { at: at(200), until: at(200), usedPercent: 1, resetsAt: start + 8 * HOUR },
    ]
    const again = open()
    expect(again.history()).toMatchObject([{ harness: 'claude', account: 'a', session }])
    expect(again.history(at(3))[0]?.session).toEqual(session.slice(2))
    expect((await again.read())[0]).toMatchObject({ account: 'a', session: window(1, start + 8 * HOUR), weekly })
  })
})

describe('Logins for usage', () => {
  const flow = (name: string) => ({ url: `https://example.test/${name}`, finish: async () => ({}), cancel: () => {} })

  it('signs in for usage only with the harness’s usage sign-in, never its vault one', async () => {
    const { Logins } = await import('../src/logins')
    const harness = { id: 'claude', login: async () => flow('vault'), limitsLogin: async () => flow('usage') } as unknown as HarnessAdapter
    const logins = new Logins([harness])
    expect((await logins.start('claude')).url).toBe('https://example.test/vault')
    expect((await logins.start('claude', 'limits')).url).toBe('https://example.test/usage')
    expect(await logins.finish((await logins.start('claude', 'limits')).loginId, 'code#state')).toEqual({ env: {} })
  })

  it('refuses a usage sign-in for a harness without one', async () => {
    const { Logins } = await import('../src/logins')
    const logins = new Logins([{ id: 'codex', login: async () => flow('vault') } as unknown as HarnessAdapter])
    await expect(logins.start('codex', 'limits')).rejects.toThrow(/can’t be signed in to read its usage/)
  })
})
