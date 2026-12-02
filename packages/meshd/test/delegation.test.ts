import { describe, expect, it } from 'vitest'
import { addUsage, summarize, type Envelope, type ThreadMeta } from '@patisserie/core'

import { parseSpawnArgs, report } from '../src/delegation'
import { turnUsage } from '../src/harness/codex/codex'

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
    expect(() => parseSpawnArgs(['--harness', 'gpt', 'go'])).toThrow(/claude, codex or pi/)
    expect(() => parseSpawnArgs(['go', '--on'])).toThrow(/--on needs a value/)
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

  it('adds up across turns in the thread summary, cost only when priced', () => {
    expect(addUsage(undefined, { inputTokens: 1, outputTokens: 2 })).toEqual({ inputTokens: 1, outputTokens: 2 })
    expect(addUsage({ inputTokens: 1, outputTokens: 2, costUsd: 0.5 }, { inputTokens: 3, outputTokens: 4, cacheReadTokens: 5 }))
      .toEqual({ inputTokens: 4, outputTokens: 6, cacheReadTokens: 5, costUsd: 0.5 })
    const meta = { id: 't', headSeq: 0, usage: { inputTokens: 1, outputTokens: 1 } } as ThreadMeta
    const ended = { seq: 1, threadId: 't', ts: 5, type: 'turn.completed', turnId: 'x', status: 'completed', usage: { inputTokens: 2, outputTokens: 3 } } as Envelope
    expect(summarize(meta, ended).usage).toEqual({ inputTokens: 3, outputTokens: 4 })
  })
})
