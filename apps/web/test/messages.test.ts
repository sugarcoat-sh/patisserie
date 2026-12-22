import { deflateSync } from 'node:zlib'

import type { Envelope } from '@patisserie/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, watchEffect } from 'vue'

import { Messages } from '../src/services/messages'
import type { Thread } from '../src/services/threads'
import { oneServer } from './fake-servers'
import { MemoryDatabase } from './memory-storage'

type Opened = { label: string; asked?: { sinceSeq: number; batches?: true }; open: boolean; onmessage: ((data: string | Uint8Array) => void) | null; close: () => void }

/**
 * Threads on a server that can be reached, the first of them open, each two events in. `kept`: those
 * whose events are on this device. `quiet`: the server doesn't say how its threads are doing.
 * `answers`: it sends what's asked for, rather than leaving that to the test
 */
async function setup({ ids = ['a', 'b'], kept = ids, quiet = false, answers = false } = {}) {
  const threads = ref(ids.map((id, index): Thread => ({
    id, name: id, description: '', status: 'idle', serverId: 's', nodeId: 's', folder: '/code', updatedAt: Date.now() - index, seenAt: null, archivedAt: null,
    meta: { headSeq: 2, activity: 'idle', messageIds: true } as never,
  })))
  const storage = new MemoryDatabase()
  for (const id of kept) await storage.set(id, conversation(id))
  const opened: Opened[] = []
  const connections = {
    rpc: async () => ({ call: async () => ({}) }),
    channel: async (_node: string, label: string) => {
      let close!: () => void
      const closed = new Promise<void>((resolve) => (close = resolve))
      const id = label.replace('events:', '')
      const channel: Opened & Record<string, unknown> = {
        label: id, open: true, onmessage: null, closed,
        close: () => {
          channel.open = false
          close()
        },
        send: async (data: string) => {
          channel.asked = JSON.parse(data)
          if (!answers) return
          for (const event of conversation(id)) if (event.seq > channel.asked!.sinceSeq) channel.onmessage!(JSON.stringify(event))
          channel.onmessage!(JSON.stringify({ type: 'snapshot', activity: 'idle', items: [] }))
        },
      }
      opened.push(channel)
      return channel
    },
    drop: () => {},
  }
  const activeThread = ref(threads.value[0])
  const service = {
    threads, activeThread, get: (id: string) => threads.value.find((thread) => thread.id === id), deleted: ref({}), quiet: ref(new Set(quiet ? ['s'] : [])),
    applyEvent: () => {}, applyActivity: () => {}, route: () => ({ node: 's' }),
  }
  const servers = oneServer('s')
  const messages = new Messages({ storage, threads: service as never, servers: servers as never, connections: connections as never })
  const channelTo = (id: string) => opened.findLast((channel) => channel.label === id)
  return {
    messages, storage, servers, opened, channelTo,
    /** The threads followed now */
    followed: () => opened.filter(({ open }) => open).map(({ label }) => label),
    select: (id: string) => void (activeThread.value = service.get(id)),
    thread: (id: string) => service.get(id)!,
    push: (id: string, message: object) => channelTo(id)!.onmessage!(JSON.stringify(message)),
  }
}

const conversation = (threadId: string) => [
  { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' },
  { type: 'item.started', turnId: 'x', item: { id: 'r', kind: 'assistant_message', status: 'in_progress', text: `${threadId} ` } },
].map((event, index) => ({ ...event, seq: index + 1, threadId, ts: index }) as Envelope)
const reply = (threadId: string, seq: number, text: string) => (
  { type: 'item.completed', turnId: 'x', item: { id: `r${seq}`, kind: 'assistant_message', status: 'completed', text }, seq, threadId, ts: seq }
)
const idle = { type: 'snapshot', activity: 'idle', items: [] }

const said = (messages: Messages, id: string) => messages.activePath(id).flatMap(({ parts }) => parts.map((part) => (part.type === 'text' ? part.text : part.type)))
const moment = () => vi.advanceTimersByTimeAsync(10)
/** The next round of what's done every few seconds */
const round = () => vi.advanceTimersByTimeAsync(5_000)

describe('conversations', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('has the open thread’s there as the app opens, without waiting for any other', async () => {
    const { messages, storage } = await setup()
    const get = storage.get.bind(storage)
    let readOthers = () => {}
    vi.spyOn(storage, 'get').mockImplementation(async (key) => {
      if (key === 'b') await new Promise<void>((resolve) => (readOthers = resolve))
      return get(key)
    })
    await messages.start()
    expect(said(messages, 'a')).toEqual(['a '])

    // Another shows as soon as it has been read
    const shown: string[][] = []
    watchEffect(() => void shown.push(said(messages, 'b')), { flush: 'sync' })
    readOthers()
    await moment()
    expect(shown).toEqual([[], ['b ']])
  })

  it('asks a server only for what isn’t here, once what is has been read', async () => {
    const { messages, channelTo, select } = await setup({ kept: ['a'] })
    await messages.start()
    await moment()
    select('b')
    await moment()
    expect([channelTo('a')!.asked!.sinceSeq, channelTo('b')!.asked!.sinceSeq]).toEqual([2, 0])
  })

  it('takes a burst of a reply as one change, and leaves alone what shows another thread', async () => {
    const { messages, push } = await setup({ quiet: true })
    await messages.start()
    await moment()
    for (const id of ['a', 'b']) push(id, { type: 'snapshot', activity: 'thinking', items: [{ id: 'r', kind: 'assistant_message', status: 'in_progress', text: `${id} ` }] })
    await moment()

    const drawn = { a: 0, b: 0 }
    for (const id of ['a', 'b'] as const) watchEffect(() => (messages.activePath(id), drawn[id]++), { flush: 'sync' })
    for (let n = 0; n < 50; n++) push('b', { type: 'item.delta', itemId: 'r', field: 'text', chunk: 'x' })
    // Whoever asks gets it as it is now; what's shown is told once
    expect(said(messages, 'b')).toEqual([`b ${'x'.repeat(50)}`])
    await moment()
    expect(drawn).toEqual({ a: 1, b: 2 })
  })

  it('knows a conversation it doesn’t have from one that’s empty', async () => {
    const { messages, push, select } = await setup({ kept: ['a'] })
    await messages.start()
    select('b')
    await moment()
    expect([messages.missing('a'), messages.missing('b')]).toEqual([false, true])
    push('b', idle)
    expect(messages.missing('b')).toBe(false)
  })

  it('takes what it missed compressed, and what follows after it', async () => {
    const { messages, channelTo, push } = await setup()
    await messages.start()
    await moment()
    const channel = channelTo('a')!
    expect(channel.asked).toEqual({ sinceSeq: 2, batches: true })
    const packed = (...events: object[]) => channel.onmessage!(new Uint8Array(deflateSync(JSON.stringify(events))))
    packed(reply('a', 3, 'three'), reply('a', 4, 'four'))
    packed(reply('a', 5, 'five'))
    push('a', { type: 'snapshot', activity: 'thinking', items: [{ id: 'w', kind: 'assistant_message', status: 'in_progress', text: 'and' }] })
    push('a', reply('a', 6, 'six'))
    await vi.waitFor(() => expect(said(messages, 'a')).toContain('six'))
    expect(messages.snapshot('a').events.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6])
    expect(messages.snapshot('a').live.map(({ id }) => id)).toEqual(['w'])
  })

  it('asks for it as it is when what came can’t be unpacked', async () => {
    const { messages, channelTo, opened } = await setup()
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await messages.start()
    await round()
    channelTo('a')!.onmessage!(new Uint8Array([1, 2, 3]))
    await vi.waitFor(() => expect(opened).toHaveLength(2))
    expect(opened.map(({ open }) => open)).toEqual([false, true])
    expect(channelTo('a')!.asked).toEqual({ sinceSeq: 2 })
  })
})

describe('which threads are followed', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('the last few opened, and those a message is on its way to', async () => {
    const { messages, followed, select } = await setup({ ids: ['a', 'b', 'c', 'd', 'e', 'f'] })
    await messages.start()
    await moment()
    expect(followed()).toEqual(['a'])
    for (const id of ['b', 'c', 'd']) {
      select(id)
      await moment()
    }
    expect(followed()).toEqual(['a', 'b', 'c', 'd'])
    select('e')
    await moment()
    expect(followed()).toEqual(['b', 'c', 'd', 'e'])

    messages.outbox.add('f', { id: 'm', parts: [{ type: 'text', text: 'hello' }], options: {} as never, queuedAt: 0 })
    await moment()
    expect(followed()).toEqual(['b', 'c', 'd', 'e', 'f'])
    messages.outbox.remove('f', 'm')
    await moment()
    expect(followed()).toEqual(['b', 'c', 'd', 'e'])

    // Back to the first: as it was, from this device
    select('a')
    await moment()
    expect(said(messages, 'a')).toEqual(['a '])
    expect(followed()).toEqual(['c', 'd', 'e', 'a'])
  })

  it('all of them, on a server that doesn’t say how its threads are doing', async () => {
    const { messages, followed } = await setup({ ids: ['a', 'b', 'c', 'd', 'e', 'f'], quiet: true })
    await messages.start()
    await moment()
    expect(followed()).toEqual(['a', 'b', 'c', 'd', 'e', 'f'])
  })

  it('none on a server that isn’t connected, and at once when it is', async () => {
    const { messages, followed, servers, opened } = await setup()
    servers.set('offline')
    await messages.start()
    await round()
    expect(opened).toEqual([])
    servers.set('connected')
    await moment()
    expect(followed()).toEqual(['a'])
  })

  it('again at once when only its stream was closed', async () => {
    const { messages, followed, channelTo, servers, opened, push } = await setup()
    await messages.start()
    await round()
    push('a', reply('a', 3, 'three'))
    channelTo('a')!.close()
    await vi.advanceTimersByTimeAsync(200)
    expect(followed()).toEqual(['a'])
    expect(channelTo('a')!.asked!.sinceSeq).toBe(3)

    // One closed as it opens isn't tried over and over, nor one whose server has gone
    channelTo('a')!.close()
    await vi.advanceTimersByTimeAsync(200)
    expect(followed()).toEqual([])
    await round()
    expect(followed()).toEqual(['a'])
    await round()
    servers.set('offline')
    channelTo('a')!.close()
    await round()
    expect(opened).toHaveLength(3)
  })

  it('recent ones are brought here once their agent is done, one at a time, and are there without their server', async () => {
    const { messages, storage, opened, followed, thread, servers, select } = await setup({ ids: ['a', 'b', 'c', 'd', 'e'], kept: ['a', 'd'], answers: true })
    thread('c').meta!.activity = 'thinking'
    thread('e').updatedAt = Date.now() - 30 * 24 * 60 * 60_000
    await messages.start()
    await moment()
    expect(opened.map(({ label }) => label)).toEqual(['a'])
    await round()
    // `c` is still going, `d` is here, and `e` is from a while ago
    expect(opened.map(({ label }) => label)).toEqual(['a', 'b'])
    expect(followed()).toEqual(['a'])
    expect((await storage.keys('events/')).map((key) => key.split('/')[1])).toEqual(['b'])

    thread('c').meta!.activity = 'idle'
    await round()
    await round()
    expect(opened.map(({ label }) => label)).toEqual(['a', 'b', 'c'])

    servers.set('offline')
    select('b')
    await moment()
    messages.activePath('b')
    await moment()
    expect(said(messages, 'b')).toEqual(['b '])
  })

  it('one that can’t be brought here is left until it goes further, or its server is back', async () => {
    const { messages, opened, thread, servers } = await setup({ kept: ['a'] })
    await messages.start()
    await moment()
    opened[0]!.onmessage!(JSON.stringify(idle))
    const tries = () => opened.filter(({ label }) => label === 'b').length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(tries()).toBe(1)
    thread('b').meta!.headSeq = 9
    await round()
    expect(tries()).toBe(2)
    await vi.advanceTimersByTimeAsync(60_000)
    servers.set('offline')
    await moment()
    servers.set('connected')
    await moment()
    opened.findLast(({ label }) => label === 'a')!.onmessage!(JSON.stringify(idle))
    await round()
    expect(tries()).toBe(3)
  })
})
