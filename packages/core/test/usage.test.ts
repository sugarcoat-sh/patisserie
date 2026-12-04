import { expect, test } from 'vitest'

import { turnUsage, type Envelope } from '../src'

const event = (seq: number, ts: number, body: Partial<Envelope> & Pick<Envelope, 'type'>) => ({ seq, threadId: 't', ts, ...body }) as Envelope
const thread = { title: 'Tidy up', harness: 'claude' as const, model: 'opus' }

test('a turn counts the time it worked, not the time it waited on the user, and the tools it ran', () => {
  const events = [
    event(1, 0, { type: 'turn.started', turnId: 'u', input: [], basedOn: 0, by: 'me' }),
    event(2, 1_000, { type: 'item.started', turnId: 'u', item: { id: 'a', kind: 'command', status: 'in_progress', command: 'ls' } }),
    event(3, 1_000, { type: 'item.started', turnId: 'u', item: { id: 'b', kind: 'assistant_message', status: 'in_progress', text: '' } }),
    event(4, 2_000, { type: 'approval.requested', turnId: 'u', approvalId: 'p', itemId: 'a', request: { tool: 'Bash', input: { command: 'rm' } } }),
    event(5, 7_000, { type: 'approval.resolved', approvalId: 'p', decision: 'allow', by: 'me' }),
    event(6, 9_000, { type: 'turn.completed', turnId: 'u', status: 'completed', usage: { inputTokens: 3, outputTokens: 1 } }),
    // Still going: not finished, so not counted
    event(7, 10_000, { type: 'turn.started', turnId: 'v', input: [], basedOn: 6, by: 'me' }),
  ]
  expect(turnUsage(events, thread)).toEqual([{
    threadId: 't', turnId: 'u', title: 'Tidy up', harness: 'claude', model: 'opus', at: 9_000, durationMs: 4_000,
    status: 'completed', usage: { inputTokens: 3, outputTokens: 1 }, tools: 1,
  }])
})

test('a turn whose start isn’t among the events counts no time', () => {
  expect(turnUsage([event(9, 5_000, { type: 'turn.completed', turnId: 'u', status: 'failed' })], { title: 'T' }))
    .toEqual([{ threadId: 't', turnId: 'u', title: 'T', at: 5_000, durationMs: 0, status: 'failed', tools: 0 }])
})
