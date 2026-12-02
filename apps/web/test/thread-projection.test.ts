import { expect, test } from 'vitest'
import type { Envelope, Item } from '@patisserie/core'

import { projectMessages, turnTimings } from '@/lib/thread-projection'

let seq = 0
const at = (ts: number, event: object) => ({ seq: ++seq, threadId: 't', ts, ...event }) as Envelope
const user = (id: string, text: string): Item => ({ id, kind: 'user_message', status: 'completed', content: [{ type: 'text', text }] })

test('a finished turn says how long the agent worked, and its reasoning how long it thought', () => {
  const thought: Item = { id: 'r', kind: 'reasoning', status: 'completed', text: 'hmm' }
  const reply: Item = { id: 'a', kind: 'assistant_message', status: 'completed', text: 'done' }
  const events = [
    at(1_000, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'item.started', turnId: 'x', item: user('u', 'hi') }),
    at(2_000, { type: 'item.started', turnId: 'x', item: { ...thought, status: 'in_progress' } }),
    at(5_000, { type: 'item.completed', turnId: 'x', item: thought }),
    at(5_000, { type: 'item.started', turnId: 'x', item: reply }),
    at(63_000, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
  ]
  const [asked, answered] = projectMessages('t', events, new Map(), new Map())
  expect(asked?.role).toBe('user')
  expect(answered?.parts[0]).toMatchObject({ type: 'reasoning', durationMs: 3_000 })
  expect(answered?.turn).toEqual({ status: 'completed', durationMs: 62_000, error: undefined })
})

test('a turn that failed before replying still shows why', () => {
  const events = [
    at(1_000, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'item.started', turnId: 'x', item: user('u', 'hi') }),
    at(4_000, { type: 'turn.completed', turnId: 'x', status: 'failed', error: 'Not logged in' }),
  ]
  const messages = projectMessages('t', events, new Map(), new Map())
  expect(messages.map((message) => message.role)).toEqual(['user', 'assistant'])
  expect(messages[1]?.turn).toEqual({ status: 'failed', durationMs: 3_000, error: 'Not logged in' })
})

test('time spent waiting on the user is not counted as work, overlapping approvals once', () => {
  const tool: Item = { id: 'c', kind: 'command', status: 'completed', command: 'ls' }
  const request = { type: 'approval.requested', turnId: 'x', itemId: 'c', request: { kind: 'command', command: 'ls' } }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(0, { type: 'item.completed', turnId: 'x', item: user('u', 'hi') }),
    at(10_000, { ...request, approvalId: 'a1' }),
    at(15_000, { ...request, approvalId: 'a2' }),
    at(40_000, { type: 'approval.resolved', approvalId: 'a1', decision: 'allow', by: 'me' }),
    at(70_000, { type: 'approval.resolved', approvalId: 'a2', decision: 'allow', by: 'me' }),
    at(70_000, { type: 'item.completed', turnId: 'x', item: tool }),
    at(80_000, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
  ]
  expect(turnTimings(events).get('x')).toMatchObject({ waitedMs: 60_000, waitingSince: undefined })
  expect(projectMessages('t', events, new Map(), new Map()).at(-1)?.turn?.durationMs).toBe(20_000)
})

test('while an approval is open, the turn is waiting since it was asked', () => {
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(5_000, { type: 'approval.requested', turnId: 'x', approvalId: 'a', itemId: 'c', request: {} }),
  ]
  expect(turnTimings(events).get('x')).toMatchObject({ startedAt: 0, waitedMs: 0, waitingSince: 5_000 })
})

test('a command still running when its turn failed shows as failed, not running', () => {
  const command: Item = { id: 'c', kind: 'command', status: 'in_progress', command: 'sleep 100' }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(0, { type: 'item.completed', turnId: 'x', item: user('u', 'hi') }),
    at(1_000, { type: 'item.started', turnId: 'x', item: command }),
    at(9_000, { type: 'turn.completed', turnId: 'x', status: 'failed', error: 'meshd restarted during this turn' }),
  ]
  // The live copy (streamed output) is still in progress too
  const parts = projectMessages('t', events, new Map([['c', command]]), new Map()).at(-1)?.parts
  expect(parts?.[0]).toMatchObject({ type: 'tool', state: 'error' })
})

test('images from the agent: being made, made, looked at, and one that failed', () => {
  const made: Item = { id: 'g', kind: 'image', status: 'completed', source: 'generated', path: '/c/g.png', caption: 'A pear' }
  const events = [
    at(1_000, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'item.started', turnId: 'x', item: { ...made, status: 'in_progress', path: undefined } }),
    at(2_000, { type: 'item.completed', turnId: 'x', item: made }),
    at(2_000, { type: 'item.completed', turnId: 'x', item: { id: 'v', kind: 'image', status: 'completed', source: 'viewed', path: '/w/a.png' } }),
    at(2_000, { type: 'item.completed', turnId: 'x', item: { id: 'f', kind: 'image', status: 'failed', source: 'generated', error: 'Limit reached' } }),
  ]
  const [reply] = projectMessages('t', events, new Map(), new Map())
  expect(reply?.parts).toEqual([
    { type: 'image', id: 'g', source: 'generated', path: '/c/g.png', caption: 'A pear', state: 'done' },
    { type: 'image', id: 'v', source: 'viewed', path: '/w/a.png', caption: undefined, state: 'done' },
    { type: 'image', id: 'f', source: 'generated', path: undefined, caption: undefined, state: 'error', error: 'Limit reached' },
  ])
  const working = projectMessages('t', events.slice(0, 2), new Map(), new Map())[0]
  expect(working?.parts[0]).toMatchObject({ type: 'image', state: 'working' })
})
