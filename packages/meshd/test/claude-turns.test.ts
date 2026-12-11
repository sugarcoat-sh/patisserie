import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'

import { ClaudeTurns } from '../src/harness/claude'
import type { HarnessEvent } from '../src/harness/harness'

/*
 * Where Claude's turns begin and end. A turn usually starts with a send, but a background task the
 * agent left running (a monitor, a background command) can wake it to start one with nothing sent
 */

const message = (fields: Record<string, unknown>) => fields as unknown as SDKMessage
const state = (value: 'idle' | 'running' | 'requires_action') => message({ type: 'system', subtype: 'session_state_changed', state: value })
const result = (outputTokens = 5) => message({
  type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0.01,
  usage: { input_tokens: 10, output_tokens: outputTokens },
})
let messages = 0
const said = (text: string) => message({
  type: 'assistant', parent_tool_use_id: null,
  message: { id: `m${++messages}`, content: [{ type: 'text', text }] },
})
const background = (...tasks: { id: string; type?: string; description: string; ambient?: boolean }[]) => message({
  type: 'system', subtype: 'background_tasks_changed',
  tasks: tasks.map((task) => ({ task_id: task.id, task_type: task.type ?? 'monitor', description: task.description, ambient: task.ambient })),
})
const notification = (taskId: string, summary: string, status = 'completed') => message({
  type: 'system', subtype: 'task_notification', task_id: taskId, status, summary, output_file: '', uuid: crypto.randomUUID(),
})

const feed = (turns: ClaudeTurns, ...messages: SDKMessage[]): HarnessEvent[] => messages.flatMap((each) => turns.handle(each))
const types = (events: HarnessEvent[]) => events.map((event) => event.type)

describe('ClaudeTurns', () => {
  it('ends a turn we sent once Claude Code is idle, not at its result', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    expect(types(feed(turns, state('running'), said('hi')))).toEqual(['item.completed'])
    expect(feed(turns, result())).toEqual([])
    expect(feed(turns, state('idle'))).toMatchObject([{ type: 'turn.ended', status: 'completed' }])
  })

  it('starts a turn of its own when a background task wakes the agent, with the task’s end in it', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    expect(feed(turns, state('running'), background({ id: 'w', description: 'Watch the deploy' }))).toEqual([
      { type: 'background', tasks: [{ id: 'w', kind: 'monitor', description: 'Watch the deploy' }] },
    ])
    feed(turns, said('watching'), result(), state('idle'))

    // The monitor ends between turns: the notice waits for the turn it starts
    expect(feed(turns, notification('w', 'Monitor "Watch the deploy" finished'), background())).toEqual([{ type: 'background', tasks: [] }])
    const woken = feed(turns, state('running'), said('it shipped'))
    expect(woken).toMatchObject([
      { type: 'turn.began' },
      { type: 'item.completed', item: { kind: 'notice', level: 'info', text: 'Monitor "Watch the deploy" finished' } },
      { type: 'item.completed', item: { kind: 'assistant_message', text: 'it shipped' } },
    ])
    expect(types(feed(turns, result(), state('idle')))).toEqual(['turn.ended'])
  })

  it('keeps one turn across the results of background agents finishing, counting all they used', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    expect(feed(turns, state('running'), result(5), said('one more thing'), result(7))).toHaveLength(1)
    expect(feed(turns, state('idle'))).toMatchObject([{ type: 'turn.ended', usage: { inputTokens: 20, outputTokens: 12 } }])
  })

  it('says nothing of a foreground subagent ending, nor of tasks Claude Code runs for itself', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    expect(feed(turns, state('running'), background({ id: 'mine', description: 'Watcher', ambient: true }))).toEqual([{ type: 'background', tasks: [] }])
    expect(feed(turns, notification('subagent', 'Explored the repo'), notification('mine', 'Watched'))).toEqual([])
  })

  it('a failed background task is a warning', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    feed(turns, state('running'), background({ id: 'b', type: 'local_bash', description: 'npm run dev' }))
    expect(feed(turns, notification('b', 'Background command "npm run dev" failed with exit code 1', 'failed'))).toMatchObject([
      { type: 'item.completed', item: { kind: 'notice', level: 'warn' } },
    ])
  })

  it('without state from Claude Code, ends turns at their result, and anything after starts a new one', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    expect(types(feed(turns, said('hi'), result()))).toEqual(['item.completed', 'turn.ended'])
    expect(types(feed(turns, said('woken')))).toEqual(['turn.began', 'item.completed'])
    expect(types(feed(turns, result()))).toEqual(['turn.ended'])
  })

  it('a turn we stopped is interrupted', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    feed(turns, state('running'))
    turns.interrupting = true
    expect(feed(turns, result(), state('idle'))).toMatchObject([{ type: 'turn.ended', status: 'interrupted' }])
    // Only that one
    turns.sent()
    expect(feed(turns, state('running'), result(), state('idle'))).toMatchObject([{ type: 'turn.ended', status: 'completed' }])
  })
})

describe('ClaudeTurns compaction and context', () => {
  const compacting = () => message({ type: 'system', subtype: 'status', status: 'compacting', uuid: 'c1' })
  const boundary = (trigger: 'auto' | 'manual', before = 180_000, after = 30_000) =>
    message({ type: 'system', subtype: 'compact_boundary', uuid: 'b1', compact_metadata: { trigger, pre_tokens: before, post_tokens: after } })
  const request = (usage: Record<string, unknown>, parent: string | null = null) => message({
    type: 'assistant', parent_tool_use_id: parent,
    message: { id: `m${++messages}`, content: [], usage: { input_tokens: 10, output_tokens: 90, cache_read_input_tokens: 100_000, cache_creation_input_tokens: 900, ...usage } },
  })

  it('shows a compaction as it happens, and what it left of the context', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    expect(feed(turns, state('running'), compacting())).toMatchObject([
      { type: 'thread.activity', activity: 'thinking' },
      { type: 'item.started', item: { id: 'compact:c1', kind: 'notice', code: 'compacted', status: 'in_progress', compaction: { trigger: 'auto' } } },
    ])
    expect(feed(turns, boundary('auto'))).toMatchObject([
      { type: 'context', context: { tokens: 30_000 } },
      { type: 'item.completed', item: { id: 'compact:c1', status: 'completed', compaction: { trigger: 'auto', before: 180_000, after: 30_000 }, text: expect.stringContaining('180k to 30k') } },
    ])
  })

  it('a compaction asked for is the user’s, and one that fails says why', () => {
    const turns = new ClaudeTurns()
    turns.sent()
    turns.compactRequested()
    feed(turns, state('running'), compacting())
    expect(feed(turns, message({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'Not enough messages', uuid: 'x' }))).toMatchObject([
      { type: 'item.completed', item: { id: 'compact:c1', status: 'failed', level: 'warn', compaction: { trigger: 'manual' }, text: 'Couldn’t compact the conversation: Not enough messages' } },
    ])
    // The next one is Claude's own again
    expect(feed(turns, boundary('auto')).at(-1)).toMatchObject({ item: { compaction: { trigger: 'auto' } } })
  })

  it('a compaction between turns is shown with the turn it starts', () => {
    const turns = new ClaudeTurns()
    expect(feed(turns, compacting(), boundary('auto')).map((event) => event.type)).toEqual(['context'])
    expect(types(feed(turns, state('running')))).toEqual(['turn.began', 'thread.activity', 'item.started', 'item.completed'])
  })

  it('measures the context from the conversation’s own requests, not its subagents’, and when its cache runs out', () => {
    const turns = new ClaudeTurns()
    turns.cacheTtlMs = 5 * 60_000
    turns.sent()
    const [measured] = feed(turns, state('running'), request({ cache_creation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 0 } }))
    expect(measured).toMatchObject({ type: 'context', context: { tokens: 101_000 } })
    // Its writes were cached for an hour
    const expires = (measured as Extract<HarnessEvent, { type: 'context' }>).context.cacheExpiresAt!
    expect(expires - Date.now()).toBeGreaterThan(55 * 60_000)
    expect(feed(turns, request({ input_tokens: 50_000 }, 'task-1'))).toEqual([])
    // The same again is nothing new
    expect(feed(turns, request({}))).toEqual([])
    // What Claude Code measures keeps when its cache runs out, and where it compacts while that's off for the turn
    expect(turns.measured({ tokens: 101_500, window: 200_000, compactAt: 167_000 })).toMatchObject({ context: { window: 200_000, compactAt: 167_000 } })
    expect(turns.measured({ tokens: 101_500, window: 200_000, keepCompactAt: true })).toBeUndefined()
    expect(turns.measured({ tokens: 101_500, window: 200_000 })).toMatchObject({ context: { tokens: 101_500 } })
  })
})
