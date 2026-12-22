import { expect, test } from 'vitest'
import { pageCall, turnTimings, type Envelope, type Item } from '@patisserie/core'

import { projectMessages } from '@/lib/thread-projection'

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

test('the agent asking for a secret shows where it asked, says how it was answered, and its wait is not work', () => {
  const command: Item = { id: 'c', kind: 'command', status: 'completed', command: 'meshd request-secret NPM_TOKEN publishing' }
  const events = [
    at(1_000, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'item.started', turnId: 'x', item: user('u', 'publish it') }),
    at(2_000, { type: 'item.started', turnId: 'x', item: { ...command, status: 'in_progress' } }),
    at(2_000, { type: 'secret.requested', turnId: 'x', requestId: 'r', name: 'NPM_TOKEN', reason: 'publishing' }),
  ]
  const [, waiting] = projectMessages('t', events, new Map(), new Map())
  expect(waiting?.parts.map((part) => part.type)).toEqual(['tool', 'secret'])
  expect(waiting?.parts[1]).toEqual({ type: 'secret', requestId: 'r', name: 'NPM_TOKEN', reason: 'publishing', state: 'waiting' })
  expect(turnTimings(events).get('x')?.waitingSince).toBe(2_000)

  const answered = [
    ...events,
    at(32_000, { type: 'secret.resolved', requestId: 'r', name: 'NPM_TOKEN', provided: true, by: 'me' }),
    at(33_000, { type: 'item.completed', turnId: 'x', item: command }),
    at(34_000, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
  ]
  const [, done] = projectMessages('t', answered, new Map(), new Map())
  expect(done?.parts[1]).toMatchObject({ type: 'secret', state: 'provided' })
  expect(done?.turn?.durationMs).toBe(3_000)
})

test('a secret asked for between turns gets a message of its own', () => {
  const events = [
    at(1_000, { type: 'secret.requested', requestId: 'r', name: 'PASSWORD', reason: '' }),
    at(2_000, { type: 'secret.resolved', requestId: 'r', name: 'PASSWORD', provided: false, by: 'me' }),
  ]
  const [message] = projectMessages('t', events, new Map(), new Map())
  expect(message).toMatchObject({ role: 'assistant', parts: [{ type: 'secret', name: 'PASSWORD', state: 'declined' }] })
})

test('a turn the agent started itself follows the last reply as one of its own, saying it was woken', () => {
  const reply = (id: string, text: string): Item => ({ id, kind: 'assistant_message', status: 'completed', text })
  const notice: Item = { id: 'n', kind: 'notice', level: 'info', status: 'completed', text: 'Monitor "deploy" finished' }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(0, { type: 'item.completed', turnId: 'x', item: user('u', 'watch the deploy') }),
    at(1_000, { type: 'item.completed', turnId: 'x', item: reply('a', 'watching') }),
    at(2_000, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
    at(60_000, { type: 'turn.started', turnId: 'y', input: [], basedOn: 4, by: 'node', origin: 'harness' }),
    at(60_000, { type: 'item.completed', turnId: 'y', item: notice }),
    at(61_000, { type: 'item.completed', turnId: 'y', item: reply('b', 'it shipped') }),
    at(62_000, { type: 'turn.completed', turnId: 'y', status: 'completed' }),
  ]
  const messages = projectMessages('t', events, new Map(), new Map())
  expect(messages.map((message) => [message.role, message.turnId, Boolean(message.woken)])).toEqual([
    ['user', undefined, false],
    ['assistant', 'x', false],
    ['assistant', 'y', true],
  ])
  expect(messages[2]?.parts).toEqual([{ type: 'text', text: 'Monitor "deploy" finished' }, { type: 'text', text: 'it shipped' }])
  expect(messages[2]?.turn).toMatchObject({ status: 'completed', durationMs: 2_000 })
})

test('a question asked by a tool call shows in its place, and says how it was answered', () => {
  const ask: Item = { id: 'tool', kind: 'tool_call', name: 'AskUserQuestion', status: 'in_progress', input: {} }
  const question = { id: 'Which?', question: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(0, { type: 'item.completed', turnId: 'x', item: user('u', 'hi') }),
    at(1_000, { type: 'item.started', turnId: 'x', item: ask }),
    at(1_000, { type: 'question.asked', turnId: 'x', requestId: 'q', itemId: 'tool', questions: [question] }),
  ]
  const waiting = projectMessages('t', events, new Map(), new Map()).at(-1)
  expect(waiting?.parts).toEqual([{ type: 'question', requestId: 'q', questions: [question], state: 'waiting' }])

  const answered = [...events, at(9_000, { type: 'question.answered', requestId: 'q', answers: { 'Which?': ['b'] }, by: 'me' })]
  expect(projectMessages('t', answered, new Map(), new Map()).at(-1)?.parts[0]).toMatchObject({ state: 'answered', answers: { answers: { 'Which?': ['b'] } } })
  // Its wait isn't work
  const done = [...answered, at(10_000, { type: 'turn.completed', turnId: 'x', status: 'completed' })]
  expect(projectMessages('t', done, new Map(), new Map()).at(-1)?.turn?.durationMs).toBe(2_000)
})

test('a question its turn ended without is no longer waiting; one asked between turns is a message of its own', () => {
  const question = { id: 'answer', question: 'Ready?', options: [] }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'question.asked', turnId: 'x', requestId: 'q', questions: [question] }),
    at(2_000, { type: 'turn.completed', turnId: 'x', status: 'failed', error: 'meshd restarted during this turn' }),
    at(3_000, { type: 'question.asked', requestId: 'later', questions: [question] }),
  ]
  const messages = projectMessages('t', events, new Map(), new Map())
  expect(messages.map((message) => message.parts.map((part) => part.type === 'question' && part.state))).toEqual([['unanswered'], ['waiting']])
  expect(messages[0]?.parts[0]).toMatchObject({ answers: { unanswered: 'expired' } })
})

test('pages the agent showed, artifacts Claude published, and kinds from newer nodes', () => {
  const artifact: Item = {
    id: 'art', kind: 'tool_call', name: 'Artifact', status: 'completed',
    input: { file_path: '/w/sales-chart.html' }, output: 'Published: https://claude.ai/code/artifact/0b1c-22 (version 1)',
  }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'item.completed', turnId: 'x', item: pageCall('p', { path: '/s/pages/t/p.html', title: 'Chart' }) }),
    // Not a page after all: no path
    at(1_000, { type: 'item.completed', turnId: 'x', item: { ...pageCall('p2', { path: '' }), input: {} } }),
    at(2_000, { type: 'item.completed', turnId: 'x', item: artifact }),
    at(3_000, { type: 'item.completed', turnId: 'x', item: { id: 'n', kind: 'hologram', status: 'completed' } as unknown as Item }),
  ]
  const parts = projectMessages('t', events, new Map(), new Map()).at(-1)?.parts
  expect(parts?.[0]).toEqual({ type: 'page', id: 'p', path: '/s/pages/t/p.html', title: 'Chart', state: 'done', versions: [{ id: 'p', path: '/s/pages/t/p.html', title: 'Chart' }] })
  expect(parts?.[1]).toMatchObject({ type: 'tool', name: 'meshd/show-page' })
  expect(parts?.[2]).toMatchObject({ type: 'tool', name: 'Artifact' })
  expect(parts?.[3]).toEqual({ type: 'artifact', id: 'art:artifact', url: 'https://claude.ai/code/artifact/0b1c-22', title: 'sales-chart' })
  expect(parts?.[4]).toMatchObject({ type: 'tool', name: 'hologram' })
})

test('the same file shown again is a new version of one page, and each version has what it saved', () => {
  const page = (id: string, source?: string) => pageCall(id, { path: `/s/pages/t/${id}.html`, title: id.toUpperCase(), ...(source ? { source } : {}) })
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1, { type: 'item.completed', turnId: 'x', item: page('v1', '/w/calc.html') }),
    at(2, { type: 'item.completed', turnId: 'x', item: page('other', '/w/chart.html') }),
    // From a node before versions: a page of its own
    at(3, { type: 'item.completed', turnId: 'x', item: page('old') }),
    at(4, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
    at(5, { type: 'page.state', itemId: 'v1', state: { rate: 4 }, by: 'me' }),
    at(6, { type: 'page.state', itemId: 'v1', state: { rate: 5 }, by: 'me' }),
    at(7, { type: 'turn.started', turnId: 'y', input: [], basedOn: 6, by: 'me' }),
    at(8, { type: 'item.completed', turnId: 'y', item: page('v2', '/w/calc.html') }),
  ]
  const pages = projectMessages('t', events, new Map(), new Map()).flatMap((message) => message.parts).filter((part) => part.type === 'page')
  const [v1, other, old, v2] = pages
  const versions = [{ id: 'v1', path: '/s/pages/t/v1.html', title: 'V1', saved: { rate: 5 } }, { id: 'v2', path: '/s/pages/t/v2.html', title: 'V2' }]
  expect(v1).toMatchObject({ id: 'v1', source: '/w/calc.html', saved: { rate: 5 }, versions })
  expect(v2).toMatchObject({ id: 'v2', versions })
  expect(v2?.saved).toBeUndefined()
  expect(other?.versions?.map((version) => version.id)).toEqual(['other'])
  expect(old?.versions?.map((version) => version.id)).toEqual(['old'])
})

test('a question that comes before the tool call asking it still shows in the call’s place, once', () => {
  const ask: Item = { id: 'tool', kind: 'tool_call', name: 'AskUserQuestion', status: 'in_progress', input: {} }
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(1_000, { type: 'item.completed', turnId: 'x', item: { id: 'r', kind: 'assistant_message', status: 'completed', text: 'Let me ask.' } }),
    at(1_000, { type: 'question.asked', turnId: 'x', requestId: 'q', itemId: 'tool', questions: [{ id: 'Q?', question: 'Q?', options: [] }] }),
    at(1_001, { type: 'item.started', turnId: 'x', item: ask }),
  ]
  const parts = projectMessages('t', events, new Map(), new Map()).at(-1)?.parts
  expect(parts?.map((part) => part.type)).toEqual(['text', 'question'])
})

test('a compaction shows as its own line: mid-turn among the agent’s steps, and a compaction turn as that alone', () => {
  const compacted = (status: Item['status'], trigger: 'auto' | 'manual'): Item => ({
    id: `c-${trigger}`, kind: 'notice', level: 'info', code: 'compacted', text: 'Compacted', status,
    compaction: { trigger, before: 180_000, after: 30_000 },
  })
  const events = [
    at(0, { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' }),
    at(0, { type: 'item.completed', turnId: 'x', item: user('u', 'refactor it') }),
    at(1_000, { type: 'item.started', turnId: 'x', item: compacted('in_progress', 'auto') }),
    at(9_000, { type: 'item.completed', turnId: 'x', item: compacted('completed', 'auto') }),
    at(9_000, { type: 'item.completed', turnId: 'x', item: { id: 'a', kind: 'assistant_message', status: 'completed', text: 'done' } }),
    at(10_000, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
    at(20_000, { type: 'turn.started', turnId: 'y', input: [], basedOn: 0, by: 'me', origin: 'compact' }),
    at(20_000, { type: 'item.started', turnId: 'y', item: compacted('in_progress', 'manual') }),
  ]
  const [, reply, compaction] = projectMessages('t', events, new Map(), new Map())
  expect(reply?.parts[0]).toMatchObject({ type: 'notice', code: 'compacted', state: 'done', compaction: { trigger: 'auto', before: 180_000, after: 30_000 } })
  expect(reply?.compaction).toBeUndefined()
  // No message of the user's starts it, and it's still going
  expect(compaction).toMatchObject({ role: 'assistant', compaction: true, parts: [{ type: 'notice', state: 'working' }] })

  // A compaction turn that ended without its notice ending: it ended with the turn
  const done = projectMessages('t', [...events, at(30_000, { type: 'turn.completed', turnId: 'y', status: 'failed', error: 'Not enough messages to compact' })], new Map(), new Map())
  expect(done.at(-1)).toMatchObject({ compaction: true, parts: [{ type: 'notice', state: 'error' }], turn: { status: 'failed', error: 'Not enough messages to compact' } })
})

test('an item whose id an earlier session of the harness used already is one of its own', () => {
  const reply = (text: string, status: Item['status'] = 'completed'): Item => ({ id: '1:0', kind: 'assistant_message', status, text })
  const turn = (turnId: string, ts: number, text: string) => [
    at(ts, { type: 'turn.started', turnId, input: [], basedOn: 0, by: 'me' }),
    at(ts, { type: 'item.completed', turnId, item: user(`u-${turnId}`, `ask ${text}`) }),
    at(ts, { type: 'item.started', turnId, item: reply('', 'in_progress') }),
  ]
  const events = [
    ...turn('x', 1_000, 'one'), at(2_000, { type: 'item.completed', turnId: 'x', item: reply('first') }), at(2_000, { type: 'turn.completed', turnId: 'x', status: 'completed' }),
    ...turn('y', 3_000, 'two'),
  ]
  // The second is still coming: what's streamed is its own, not the first one's
  const messages = projectMessages('t', events, new Map([['1:0', reply('seco', 'in_progress')]]), new Map())
  expect(messages.map((message) => message.parts[0])).toMatchObject([{ text: 'ask one' }, { text: 'first' }, { text: 'ask two' }, { text: 'seco' }])
  expect(new Set(messages.map((message) => message.id)).size).toBe(4)
})
