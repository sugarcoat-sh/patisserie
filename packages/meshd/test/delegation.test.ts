import { describe, expect, it } from 'vitest'
import { addUsage, summarize, type Envelope, type ThreadMeta } from '@patisserie/core'

import { fromParent, parseSendArgs, parseSpawnArgs, report } from '../src/delegation'
import { turnUsage } from '../src/harness/codex/codex'
import { costOf, priceOf } from '../src/harness/codex/pricing'

describe('spawn-thread arguments', () => {
  it('takes options anywhere, and the rest as the prompt', () => {
    expect(parseSpawnArgs(['--on', 'build-box', 'Run', 'the', 'tests', '--wait', '--harness', 'codex'])).toEqual({
      on: 'build-box', harness: 'codex', wait: true, prompt: 'Run the tests',
    })
  })

  it('takes everything after -- as the prompt, options and all', () => {
    expect(parseSpawnArgs(['--', 'explain', '--wait'])).toMatchObject({ wait: false, prompt: 'explain --wait' })
  })

  it('refuses no prompt, unknown options and unknown harnesses', () => {
    expect(() => parseSpawnArgs(['--wait'])).toThrow(/What should the thread do/)
    expect(() => parseSpawnArgs(['--fast', 'go'])).toThrow(/Unknown option --fast/)
    expect(() => parseSpawnArgs(['--harness', 'gpt', 'go'])).toThrow(/claude, codex, pi or antigravity/)
    expect(() => parseSpawnArgs(['go', '--on'])).toThrow(/--on needs a value/)
  })
})

describe('send-thread arguments', () => {
  it('takes the thread, then the message, with --wait anywhere before --', () => {
    expect(parseSendArgs(['abc', 'check', 'the', 'logs', '--wait'])).toEqual({ threadId: 'abc', wait: true, text: 'check the logs' })
    expect(parseSendArgs(['--wait', 'abc', 'go'])).toEqual({ threadId: 'abc', wait: true, text: 'go' })
    expect(parseSendArgs(['abc', '--', 'say', '--wait'])).toEqual({ threadId: 'abc', wait: false, text: 'say --wait' })
  })

  it('refuses no thread, no message and unknown options', () => {
    expect(() => parseSendArgs([])).toThrow(/Which thread/)
    expect(() => parseSendArgs(['abc'])).toThrow(/What should it do/)
    expect(() => parseSendArgs(['abc', '--fast', 'go'])).toThrow(/Unknown option --fast/)
  })

  it('tells the agent who it’s from, and where its reply goes', () => {
    const text = fromParent('parent-id', 'build-box', '  Try again with logs on.  ', true)
    expect(text).toContain('[From the thread that started this one (parent-id) on build-box:]')
    expect(text).toContain('\nTry again with logs on.\n')
    expect(text).toContain('goes back to it')
  })
})

describe('reporting back', () => {
  it('tells the parent how it went and what it said', () => {
    const text = report('Fix the build', 'abc', 'build-box', 'failed', '  It broke.  ')
    expect(text).toContain('[Thread “Fix the build” (abc) on build-box failed. Its reply:]')
    expect(text).toContain('\nIt broke.\n')
    expect(report('T', 'abc', 'here', 'completed', '')).toContain('(no reply)')
  })
})

describe('usage', () => {
  it("a Codex turn uses the thread's totals less what they were when it began", () => {
    const at = (input: number, cached: number, output: number) => ({ totalTokens: 0, inputTokens: input, cachedInputTokens: cached, cacheWriteInputTokens: 0, outputTokens: output, reasoningOutputTokens: 0 })
    expect(turnUsage(at(1_500, 800, 90), at(1_000, 600, 40))).toEqual({ inputTokens: 500, outputTokens: 50, cacheReadTokens: 200, cacheWriteTokens: 0 })
    expect(turnUsage(at(10, 0, 1), null)).toMatchObject({ inputTokens: 10, outputTokens: 1 })
  })

  it("prices a Codex turn from OpenAI's list price, cache reads and writes netted out of input", () => {
    const at = { totalTokens: 0, inputTokens: 1_000_000, cachedInputTokens: 600_000, cacheWriteInputTokens: 100_000, outputTokens: 10_000, reasoningOutputTokens: 4_000 }
    const price = priceOf('gpt-6.2-sol')!
    // 300k fresh at $2, 600k read at $0.10, 100k written at $2.50, 10k out at $10
    expect(turnUsage(at, null, price).costUsd).toBeCloseTo(0.6 + 0.06 + 0.25 + 0.1)
    expect(turnUsage(at, null, priceOf('gpt-6.3-astra')).costUsd).toBeCloseTo(2.4 + 0.24 + 1 + 0.4)
    // Writes cost the same as input where there's no separate price for them
    expect(costOf({ inputTokens: 100, outputTokens: 0, cacheWriteTokens: 100 }, priceOf('gpt-5.4')!)).toBeCloseTo(100 * 2.5 / 1_000_000)
    expect(priceOf('gpt-5-2025-08-07')).toEqual(priceOf('gpt-5'))
    expect(priceOf('some-local-model')).toBeUndefined()
    expect(turnUsage(at, null).costUsd).toBeUndefined()
  })

  it('adds up across turns in the thread summary, cost only when priced', () => {
    expect(addUsage(undefined, { inputTokens: 1, outputTokens: 2 })).toEqual({ inputTokens: 1, outputTokens: 2 })
    expect(addUsage({ inputTokens: 1, outputTokens: 2, costUsd: 0.5 }, { inputTokens: 3, outputTokens: 4, cacheReadTokens: 5 }))
      .toEqual({ inputTokens: 4, outputTokens: 6, cacheReadTokens: 5, costUsd: 0.5 })
    const meta = { id: 't', headSeq: 0, usage: { inputTokens: 1, outputTokens: 1 } } as ThreadMeta
    const ended = { seq: 1, threadId: 't', ts: 5, type: 'turn.completed', turnId: 'x', status: 'completed', usage: { inputTokens: 2, outputTokens: 3 } } as Envelope
    expect(summarize(meta, ended).usage).toEqual({ inputTokens: 3, outputTokens: 4 })
  })
})
