import { describe, expect, it } from 'vitest'

import { claudeAccount, claudeLimits } from '../src/harness/claude'
import { codexLimits } from '../src/harness/codex/codex'
import type { GetAccountRateLimitsResponse } from '../src/harness/codex/protocol/v2/GetAccountRateLimitsResponse'
import type { HarnessAdapter, LimitsReading } from '../src/harness/harness'
import { PlanLimits } from '../src/limits'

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
