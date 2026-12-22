import { pageCall, type Envelope, type Item, type ThreadEvent } from '@patisserie/core'
import { describe, expect, it } from 'vitest'

import { projectMessages, Projection } from '@/lib/thread-projection'

/*
 * A conversation kept up event by event has to come out as one made from all the events at once, and
 * leave what hasn't changed the very same objects, which is what keeps a long one quick to draw.
 */

/** Numbers that look random and are the same every run (mulberry32) */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A thread as the app holds it, and things that may happen to it next */
function thread(seed: number) {
  const next = random(seed)
  const pick = <T>(from: T[]): T | undefined => from[Math.floor(next() * from.length)]
  const events: Envelope[] = []
  const live = new Map<string, Item>()
  const approvals = new Map<string, string>()
  const turns: string[] = []
  const items: { turnId: string; item: Item }[] = []
  const open = { turn: undefined as string | undefined, questions: [] as string[], secrets: [] as string[] }
  let count = 0
  const id = (kind: string) => `${kind}${++count}`

  const add = (event: ThreadEvent) => {
    events.push({ ...event, seq: events.length + 1, threadId: 't', ts: events.length * 1000 } as Envelope)
    if (event.type === 'item.started') live.set(event.item.id, event.item)
    if (event.type === 'item.completed') live.delete(event.item.id)
  }
  const start = (turnId: string, item: Item) => {
    items.push({ turnId, item })
    add({ type: 'item.started', turnId, item: { ...item, status: 'in_progress' } })
  }
  const newItem = (): Item => {
    const status = 'completed' as const
    switch (Math.floor(next() * 5)) {
      case 0: return { id: id('text'), kind: 'assistant_message', status, text: 'said' }
      case 1: return { id: id('thought'), kind: 'reasoning', status, text: 'hm' }
      case 2: return pageCall(id('page'), { path: `/copies/${++count}.html`, title: 'Page', ...(next() < 0.7 ? { source: pick(['/a.html', '/b.html'])! } : {}) })
      // pi's and Antigravity's ids once started over with each start of the harness
      case 3: return { id: pick(['1', '2', '3'])!, kind: 'assistant_message', status, text: `from ${count}` }
      default: return { id: id('run'), kind: 'command', status, command: 'ls', output: 'out' }
    }
  }
  const steps: (() => void)[] = [
    () => {
      if (open.turn) return
      open.turn = id('turn')
      turns.push(open.turn)
      const origin = pick([undefined, undefined, 'harness', 'compact'] as const)
      add({ type: 'turn.started', turnId: open.turn, input: [], basedOn: 0, by: 'u', ...(origin ? { origin } : {}) })
      if (!origin) add({ type: 'item.completed', turnId: open.turn, item: { id: open.turn, kind: 'user_message', status: 'completed', content: [{ type: 'text', text: 'go' }] } })
    },
    () => open.turn && start(open.turn, newItem()),
    () => open.turn && start(open.turn, newItem()),
    () => {
      const last = items.at(-1)
      if (last) add({ type: 'item.completed', ...last })
    },
    // Any item, however long ago: one that ended after its turn did
    () => {
      const any = pick(items)
      if (any && next() < 0.3) add({ type: 'item.completed', ...any })
    },
    () => {
      const [itemId, item] = pick([...live]) ?? []
      if (item?.kind === 'assistant_message') live.set(itemId!, { ...item, text: `${item.text} more` })
    },
    // Steering
    () => open.turn && add({ type: 'item.completed', turnId: open.turn, item: { id: id('steer'), kind: 'user_message', status: 'completed', content: [{ type: 'text', text: 'also' }] } }),
    () => {
      const itemId = pick([...live.keys()])
      if (!itemId || !open.turn) return
      const approvalId = id('approval')
      approvals.set(itemId, approvalId)
      add({ type: 'approval.requested', turnId: open.turn, approvalId, itemId, request: {} as never })
    },
    () => {
      const [itemId, approvalId] = pick([...approvals]) ?? []
      if (!itemId) return
      approvals.delete(itemId)
      add({ type: 'approval.resolved', approvalId: approvalId!, decision: 'allow', by: 'u' })
    },
    () => {
      const requestId = id('question')
      open.questions.push(requestId)
      // Asked by a call that's there already, by one still on its way, or by none
      const itemId = next() < 0.4 ? pick([...live.keys()]) : next() < 0.5 ? id('late-call') : undefined
      add({ type: 'question.asked', requestId, questions: [], ...(itemId ? { itemId } : {}), ...(open.turn ? { turnId: open.turn } : {}) })
      if (itemId?.startsWith('late-call') && open.turn && next() < 0.7) start(open.turn, { id: itemId, kind: 'tool_call', status: 'completed', name: 'AskUserQuestion', input: {} })
    },
    () => {
      const requestId = pick(open.questions)
      if (requestId) add({ type: 'question.answered', requestId, by: 'u', answers: {} } as ThreadEvent)
    },
    () => {
      const requestId = id('secret')
      open.secrets.push(requestId)
      add({ type: 'secret.requested', requestId, name: 'KEY', reason: 'why', ...(open.turn ? { turnId: open.turn } : {}) })
    },
    () => {
      const requestId = pick(open.secrets)
      if (requestId) add({ type: 'secret.resolved', requestId, name: 'KEY', provided: next() < 0.5, by: 'u' })
    },
    () => {
      const page = pick(items.filter(({ item }) => item.kind === 'tool_call'))
      if (page) add({ type: 'page.state', itemId: page.item.id, state: { at: ++count }, by: 'u' })
    },
    () => {
      if (!open.turn) return
      add({ type: 'turn.completed', turnId: open.turn, status: pick(['completed', 'failed', 'interrupted'] as const)! })
      open.turn = undefined
      // Nothing more comes of what was streaming, or waited for
      live.clear()
      approvals.clear()
    },
  ]
  return { events, live, approvals, step: () => void pick(steps)!() }
}

describe('a conversation kept up as it grows', () => {
  it('is the same as one made from every event at once, whatever happens and in whatever order', () => {
    for (let seed = 1; seed <= 150; seed++) {
      const { events, live, approvals, step } = thread(seed)
      const kept = new Projection('t')
      let shown = kept.messages(events, live, approvals)
      for (let n = 0; n < 80; n++) {
        const copy = structuredClone(shown)
        step()
        const now = kept.messages(events, live, approvals)
        const which = `seed ${seed}, after ${events.length} events`
        expect(now, which).toEqual(projectMessages('t', events, live, approvals))
        // What was shown already isn't changed under the app, which wouldn't notice: what changed is another object
        expect(shown, which).toEqual(copy)
        shown = now
      }
    }
  })

  const turn = (turnId: string, seq: number, text = 'done'): Envelope[] => ([
    { type: 'turn.started', turnId, input: [], basedOn: 0, by: 'u' },
    { type: 'item.completed', turnId, item: { id: turnId, kind: 'user_message', status: 'completed', content: [{ type: 'text', text: 'go' }] } },
    { type: 'item.completed', turnId, item: { id: `${turnId}-run`, kind: 'command', status: 'completed', command: 'ls' } },
    { type: 'item.completed', turnId, item: { id: `${turnId}-reply`, kind: 'assistant_message', status: 'completed', text } },
    { type: 'turn.completed', turnId, status: 'completed' },
  ] satisfies ThreadEvent[]).map((event, index) => ({ ...event, seq: seq + index, threadId: 't', ts: (seq + index) * 1000 }))

  it('only has something new where something changed, so only that is drawn again', () => {
    const kept = new Projection('t')
    const reply = (text: string): Item => ({ id: 'b-reply', kind: 'assistant_message', status: 'in_progress', text })
    const events = [...turn('a', 1), ...turn('b', 6).slice(0, 3)]
    const before = kept.messages(events, new Map([['b-reply', reply('so')]]), new Map())
    expect(kept.messages(events, new Map(), new Map())).toBe(before)

    events.push({ seq: 9, threadId: 't', ts: 9000, type: 'item.started', turnId: 'b', item: reply('') })
    const first = kept.messages(events, new Map([['b-reply', reply('so')]]), new Map())
    const second = kept.messages(events, new Map([['b-reply', reply('so far')]]), new Map())
    // The turn that's over, and the message that began this one
    expect(second.slice(0, 3).every((message, index) => message === first[index])).toBe(true)
    // In the reply, the step before what's streaming
    expect(second[3]).not.toBe(first[3])
    expect(second[3]!.parts[0]).toBe(first[3]!.parts[0])
    expect(second[3]!.parts[1]).toMatchObject({ text: 'so far' })
  })

  it('shows a turn the agent had nothing to say in where it happened, not after everything since', () => {
    const woken: Envelope[] = [
      { seq: 6, threadId: 't', ts: 6000, type: 'turn.started', turnId: 'w', input: [], basedOn: 0, by: 'n', origin: 'harness' },
      { seq: 7, threadId: 't', ts: 7000, type: 'turn.completed', turnId: 'w', status: 'completed' },
    ]
    const messages = projectMessages('t', [...turn('a', 1), ...woken, ...turn('b', 8)], new Map(), new Map())
    expect(messages.map(({ id }) => id)).toEqual(['a', 'a-run', 'w:end', 'b', 'b-run'])
    expect(messages[2]).toMatchObject({ woken: true, parts: [], turn: { status: 'completed', durationMs: 1000 } })
  })
})
