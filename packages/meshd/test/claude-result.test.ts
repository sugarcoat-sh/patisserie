import type { SDKResultMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'

import { claudeRequestLimits, ClaudeSpending, turnEnded as ended } from '../src/harness/claude'

const result = (fields: Record<string, unknown>) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'Hello!',
  usage: { input_tokens: 10, output_tokens: 5 },
  total_cost_usd: 0.01,
  ...fields,
}) as unknown as SDKResultMessage

const turnEnded = (message: SDKResultMessage, interrupting: boolean) => ended(message, interrupting, { inputTokens: 1, outputTokens: 1 })

describe('turnEnded', () => {
  it('completes on a successful result', () => {
    const ended = turnEnded(result({}), false)
    expect(ended.status).toBe('completed')
    expect(ended.error).toBeUndefined()
  })

  it('fails when Claude reports an error as a "success" result (not signed in, say)', () => {
    const ended = turnEnded(result({ is_error: true, result: 'Not logged in · Please run /login' }), false)
    expect(ended).toMatchObject({ status: 'failed', error: 'Not logged in · Please run /login' })
  })

  it('fails on an error result, with its errors or else why it stopped', () => {
    expect(turnEnded(result({ subtype: 'error_during_execution', errors: ['boom'] }), false)).toMatchObject({ status: 'failed', error: 'boom' })
    expect(turnEnded(result({ subtype: 'error_max_turns', errors: [] }), false)).toMatchObject({ status: 'failed', error: 'max turns' })
  })

  it('is interrupted when we asked it to stop, whatever the result says', () => {
    expect(turnEnded(result({ is_error: true, result: 'aborted' }), true)).toMatchObject({ status: 'interrupted' })
  })
})

describe('ClaudeSpending', () => {
  const model = (times: number, costUSD: number, more = {}) => ({
    inputTokens: 1000 * times, outputTokens: 100 * times, cacheReadInputTokens: 10_000 * times, cacheCreationInputTokens: 2000 * times, costUSD, ...more,
  })
  // Claude Code's results carry the session's running count, as it really sends them
  const after = (modelUsage: Record<string, unknown>) => result({ modelUsage, total_cost_usd: 99 })
  const turn = { inputTokens: 1000, outputTokens: 100, cacheReadTokens: 10_000, cacheWriteTokens: 2000 }

  it('counts what each turn added, not what the session has used by then', () => {
    const spending = new ClaudeSpending(false)
    expect(spending.turn(after({ 'claude-opus-5-6': model(1, 0.25) }))).toEqual({ ...turn, costUsd: 0.25, models: { 'claude-opus-5-6': { ...turn, costUsd: 0.25 } } })
    expect(spending.turn(after({ 'claude-opus-5-6': model(2, 0.5) }))).toMatchObject({ ...turn, costUsd: 0.25 })
  })

  it('counts a resumed session’s first turn from what it had used before', () => {
    const spending = new ClaudeSpending(true)
    spending.resumedAt(after({ 'claude-opus-5-6': model(2, 0.5) }).modelUsage)
    expect(spending.turn(after({ 'claude-opus-5-6': model(3, 0.75) }))).toMatchObject({ ...turn, costUsd: 0.25 })
  })

  it('leaves the cost out when what it had used before isn’t known, and counts on from there', () => {
    const spending = new ClaudeSpending(true)
    expect(spending.turn(after({ 'claude-opus-5-6': model(3, 0.75) }))).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0 })
    expect(spending.turn(after({ 'claude-opus-5-6': model(4, 1) }))).toMatchObject({ costUsd: 0.25 })
  })

  it('splits a turn by the models it ran, by their plain names, and leaves out those it didn’t', () => {
    const spending = new ClaudeSpending(false)
    spending.turn(after({ 'claude-sonnet-5-6': model(1, 0.5) }))
    const usage = spending.turn(after({ 'claude-sonnet-5-6': model(1, 0.5), 'claude-opus-5-6[1m]': model(1, 0.25), 'haiku': model(1, 0.125, { canonicalModel: 'claude-haiku-5-5' }) }))
    expect(Object.keys(usage.models ?? {})).toEqual(['claude-opus-5-6', 'claude-haiku-5-5'])
    expect(usage).toMatchObject({ inputTokens: 2000, costUsd: 0.375 })
  })

  it('starts from nothing when the session does (/clear)', () => {
    const spending = new ClaudeSpending(false)
    spending.turn(after({ 'claude-opus-5-6': model(5, 1.25) }))
    expect(spending.turn(after({ 'claude-opus-5-6': model(1, 0.25) }))).toMatchObject({ ...turn, costUsd: 0.25 })
  })
})

describe('claudeRequestLimits', () => {
  it('reads both windows from what came with a request', () => {
    expect(claudeRequestLimits({
      status: 'allowed', rateLimitType: 'five_hour', resetsAt: 1_798_800_000,
      unifiedWindows: { five_hour: { utilization: 0.41300000000000003, resetsAt: 1_798_800_000 }, seven_day: { utilization: 0.2, resetsAt: 1_799_200_000 } },
    })).toEqual({
      session: { usedPercent: 41.3, windowMinutes: 300, resetsAt: 1_798_800_000_000 },
      weekly: { usedPercent: 20, windowMinutes: 10_080, resetsAt: 1_799_200_000_000 },
    })
  })

  it('reads the one an older Claude Code names, and nothing when there’s no number', () => {
    expect(claudeRequestLimits({ status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.8, resetsAt: 1_799_200_000 }))
      .toEqual({ weekly: { usedPercent: 80, windowMinutes: 10_080, resetsAt: 1_799_200_000_000 } })
    expect(claudeRequestLimits({ status: 'allowed', rateLimitType: 'five_hour' })).toBeUndefined()
  })
})
