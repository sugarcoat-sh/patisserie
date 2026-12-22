import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

import { expect, test, vi } from 'vitest'
import type { Channel, ChildMessage, Envelope, StreamMessage, Subscribe, ThreadMeta, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../src/async-queue'
import type { Credentials } from '../src/credentials'
import type { HarnessAdapter, HarnessEvent } from '../src/harness/harness'
import type { Checkpoints } from '../src/threads/checkpoints'
import { ChildLog, ChildThreads } from '../src/threads/children'
import { EventLog } from '../src/threads/event-log'
import { Threads } from '../src/threads/threads'

/*
 * What goes to an app that watches a thread: what it missed, together and compressed when it can take
 * it so, then what happens, in order and nothing twice
 */

/** An app's end of a thread's channel. `slow`: what's sent waits until it's let through */
function watcher({ slow = false } = {}) {
  const sent: (string | Uint8Array)[] = []
  const waiting: (() => void)[] = []
  let close!: () => void
  const closed = new Promise<void>((resolve) => (close = resolve))
  const channel = {
    label: 'x', onmessage: null as ((data: string) => void) | null, closed, close,
    send: async (data: string | Uint8Array) => {
      if (slow) await new Promise<void>((resolve) => waiting.push(resolve))
      sent.push(data)
    },
  }
  return {
    channel: channel as unknown as Channel, sent, closed,
    subscribe: (subscribe: Subscribe) => channel.onmessage!(JSON.stringify(subscribe)),
    letThrough: () => waiting.splice(0).forEach((go) => go()),
    /** Everything it has, in order, however it came */
    got: () => sent.flatMap((data): StreamMessage[] => (typeof data === 'string' ? [JSON.parse(data)] : JSON.parse(inflateSync(data).toString()))),
  }
}

/** A thread whose harness says only what the test has it say */
async function setUp(input: UserInput[] = [{ type: 'text', text: 'Go' }]) {
  const dir = await mkdtemp(join(tmpdir(), 'streams-'))
  const events = new AsyncQueue<HarnessEvent>()
  const harness: HarnessAdapter = {
    id: 'claude',
    supports: { steer: false, approvals: false, resume: true },
    probe: async () => ({ id: 'claude', installed: true, authed: true, models: [], supports: harness.supports }),
    start: () => ({ events, resumeToken: 'x', send: () => {}, interrupt: async () => {}, respond: () => {}, close: () => events.end() }),
  }
  const log = new EventLog(join(dir, 'meshd.db'))
  const threads = await Threads.open({
    log, checkpoints: { snapshot: async () => undefined, diff: async () => [], deleteThread: async () => {} } as unknown as Checkpoints,
    harnesses: [harness], credentials: { env: () => ({}), forSession: async () => ({}) } as unknown as Credentials, node: 'node', context: () => '',
  })
  const meta = threads.create({ threadId: 't1', cwd: dir, harness: 'claude', approval: 'auto', input }, 'me')
  await vi.waitFor(() => expect(log.since(meta.id, 0).some((event) => event.type === 'item.completed')).toBe(true))
  return { threads, log, id: meta.id, say: (...said: HarnessEvent[]) => { for (const event of said) events.push(event) } }
}
const text = (id: string, value: string, status: 'in_progress' | 'completed' = 'completed') => ({ id, kind: 'assistant_message' as const, status, text: value })
const kinds = (messages: StreamMessage[]) => messages.map((message) => ('item' in message ? `${message.type} ${message.item.id}` : message.type))

test('an app that was away gets a long conversation compressed, then how it is now, then what happened meanwhile', async () => {
  const { threads, log, id, say } = await setUp()
  for (let n = 0; n < 400; n++) say({ type: 'item.completed', item: text(`r${n}`, `Reply ${n}. `.repeat(300)) })
  await vi.waitFor(() => expect(log.since(id, 0).length).toBeGreaterThan(400))
  const before = log.since(id, 0)
  const size = before.reduce((sum, event) => sum + JSON.stringify(event).length, 0)

  const app = watcher({ slow: true })
  threads.subscribe(id, app.channel)
  app.subscribe({ sinceSeq: 0, batches: true })
  // While that's on its way, the agent carries on
  say({ type: 'item.completed', item: text('late', 'And one more') })
  await vi.waitFor(() => {
    app.letThrough()
    expect(kinds(app.got())).toContain('item.completed late')
  })

  const got = app.got()
  expect(got.slice(0, before.length)).toEqual(before)
  expect(kinds(got.slice(before.length))).toEqual(['snapshot', 'item.completed late'])
  const batches = app.sent.filter((data) => typeof data !== 'string')
  expect(batches.length).toBeGreaterThan(1)
  expect(batches.reduce((sum, data) => sum + data.length, 0)).toBeLessThan(size / 10)
  threads.stop()
})

test('an app from before batches gets each event on its own, and so does one that has missed little', async () => {
  const { threads, log, id, say } = await setUp()
  for (let n = 0; n < 50; n++) say({ type: 'item.completed', item: text(`r${n}`, 'word '.repeat(100)) })
  await vi.waitFor(() => expect(log.since(id, 0).length).toBeGreaterThan(50))
  const all = log.since(id, 0)

  for (const subscribe of [{ sinceSeq: 0 }, { sinceSeq: all.at(-3)!.seq, batches: true as const }]) {
    const app = watcher()
    threads.subscribe(id, app.channel)
    app.subscribe(subscribe)
    expect(app.sent.every((data) => typeof data === 'string')).toBe(true)
    expect(app.got().slice(0, -1)).toEqual(all.filter((event) => event.seq > subscribe.sinceSeq))
    expect(app.got().at(-1)).toMatchObject({ type: 'snapshot' })
  }
  threads.stop()
})

test('a channel that fails partway through is closed, so the app asks again from what it got', async () => {
  const { threads, log, id, say } = await setUp()
  for (let n = 0; n < 50; n++) say({ type: 'item.completed', item: text(`r${n}`, 'word '.repeat(100)) })
  await vi.waitFor(() => expect(log.since(id, 0).length).toBeGreaterThan(50))
  const app = watcher()
  Object.assign(app.channel, { send: async () => Promise.reject(new Error('Gone')) })
  threads.subscribe(id, app.channel)
  app.subscribe({ sinceSeq: 0, batches: true })
  await app.closed
  threads.stop()
})

test('a reply streams in few messages, in order, and an app that joins partway has all of it once', async () => {
  const { threads, id, say } = await setUp()
  const app = watcher()
  threads.subscribe(id, app.channel)
  app.subscribe({ sinceSeq: 0 })
  const parent: ChildMessage[] = []
  const unfollow = threads.follow({}, (message) => parent.push(message))

  const words = Array.from({ length: 200 }, (_, n) => `word${n} `)
  const streamed = (messages: StreamMessage[], itemId: string) => messages.flatMap((message) => (message.type === 'item.delta' && message.itemId === itemId ? [message.chunk] : []))
  say({ type: 'item.started', item: text('a', '', 'in_progress') }, ...words.map((chunk) => ({ type: 'item.delta' as const, itemId: 'a', field: 'text' as const, chunk })))
  // Joins with some of it still to go out
  await vi.waitFor(() => expect(kinds(app.got())).toContain('item.started a'))
  const late = watcher()
  threads.subscribe(id, late.channel)
  late.subscribe({ sinceSeq: 0 })
  await vi.waitFor(() => expect(streamed(app.got(), 'a').join('')).toBe(words.join('')))
  expect(streamed(app.got(), 'a').length).toBeLessThan(20)
  const parents = parent.flatMap((message) => (message.type === 'live' ? [message.event] : []))
  expect(streamed(parents, 'a').join('')).toBe(words.join(''))
  const snapshot = late.got().find((message) => message.type === 'snapshot')
  const held = snapshot?.items.find((item) => item.id === 'a')
  expect((held?.kind === 'assistant_message' ? held.text : '') + streamed(late.got(), 'a').join('')).toBe(words.join(''))

  // Another item's text, and an event, come after what was said before them
  say(
    { type: 'item.started', item: text('b', '', 'in_progress') },
    { type: 'item.delta', itemId: 'a', field: 'text', chunk: 'one' },
    { type: 'item.delta', itemId: 'b', field: 'text', chunk: 'two' },
    { type: 'item.delta', itemId: 'a', field: 'text', chunk: 'three' },
    { type: 'item.started', item: text('c', '', 'in_progress') },
    // Said in full by its end
    { type: 'item.delta', itemId: 'c', field: 'text', chunk: 'four' },
    { type: 'item.completed', item: text('c', 'four') },
    { type: 'item.completed', item: text('a', 'done') },
  )
  await vi.waitFor(() => expect(kinds(app.got())).toContain('item.completed a'))
  const after = app.got().slice(kinds(app.got()).indexOf('item.started b')).filter((message) => message.type !== 'thread.activity')
  expect(after.map((message) => (message.type === 'item.delta' ? `${message.itemId}: ${message.chunk}` : kinds([message])[0]))).toEqual([
    'item.started b', 'a: one', 'b: two', 'a: three', 'item.started c', 'item.completed c', 'item.completed a',
  ])
  unfollow()
  threads.stop()
})

test('an attached picture is kept and sent once, with the message it’s in', async () => {
  const picture: UserInput = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo'.repeat(100) }
  const { threads, log, id } = await setUp([{ type: 'text', text: 'What’s this?' }, picture])
  const events = log.since(id, 0)
  expect(events.find((event) => event.type === 'turn.started')).toMatchObject({ input: [{ type: 'text', text: 'What’s this?' }, { type: 'image', mimeType: 'image/png', data: '' }] })
  expect(events.find((event) => event.type === 'item.completed')).toMatchObject({ item: { kind: 'user_message', content: [{ type: 'text' }, picture] } })
  threads.stop()
})

test('a server sends what it holds of a container’s thread compressed too', async () => {
  const store = new ChildLog(join(await mkdtemp(join(tmpdir(), 'streams-')), 'meshd.db'))
  const children = new ChildThreads({ store })
  const child = watcher()
  children.attach(child.channel, 'child')
  const tell = (message: ChildMessage) => child.channel.onmessage!(JSON.stringify(message))
  const meta = { id: 't', title: 'T', cwd: '/', harness: 'claude', approval: 'auto', node: 'child', createdAt: 1, updatedAt: 1, headSeq: 1, activity: 'idle', preview: '', archived: false } as ThreadMeta
  const events = Array.from({ length: 60 }, (_, n) => ({
    seq: n + 1, threadId: 't', ts: n, ...(n ? { type: 'item.completed', turnId: 'x', item: text(`r${n}`, 'word '.repeat(100)) } : { type: 'thread.created', thread: meta }),
  }) as Envelope)
  tell({ type: 'threads', node: 'child', threads: [meta] })
  for (const event of events) tell({ type: 'event', event })
  await vi.waitFor(() => expect(store.since('t', 0)).toHaveLength(60))

  const app = watcher()
  children.subscribe('t', app.channel)
  app.subscribe({ sinceSeq: 10, batches: true })
  await vi.waitFor(() => expect(app.got().at(-1)).toMatchObject({ type: 'snapshot' }))
  expect(app.sent.map((data) => typeof data)).toEqual(['object', 'string'])
  expect(app.got().slice(0, -1)).toEqual(events.slice(10))
  children.stop()
})
