import type { Envelope } from '@patisserie/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref, watchEffect } from 'vue'

import { Messages } from '../src/services/messages'
import type { Thread } from '../src/services/threads'
import { MemoryDatabase } from './memory-storage'

/** Threads `a` (open) and `b` on a server that can be reached, each with a turn kept on this device */
async function setup({ kept = ['a', 'b'] } = {}) {
  const threads = ['a', 'b'].map((id): Thread => ({
    id, name: id, description: '', status: 'idle', serverId: 's', nodeId: 's', folder: '/code', updatedAt: 0, seenAt: null, archivedAt: null,
    meta: { headSeq: 2, activity: 'idle', messageIds: true } as never,
  }))
  const storage = new MemoryDatabase()
  for (const id of kept) await storage.set(id, conversation(id))
  const channels = new Map<string, { onmessage: ((data: string) => void) | null; since?: number }>()
  const connections = {
    rpc: async () => ({ call: async () => ({}) }),
    channel: async (_node: string, label: string) => {
      const channel = { onmessage: null, closed: new Promise(() => {}), close: () => {}, send: async (data: string) => void Object.assign(channel, { since: JSON.parse(data).sinceSeq }) }
      channels.set(label.replace('events:', ''), channel)
      return channel
    },
    drop: () => {},
  }
  const service = {
    threads: ref(threads), activeThread: ref(threads[0]), get: (id: string) => threads.find((thread) => thread.id === id), deleted: ref({}),
    applyEvent: () => {}, applyActivity: () => {}, route: () => ({ node: 's' }),
  }
  const messages = new Messages({ storage, threads: service as never, servers: {} as never, connections: connections as never })
  return { messages, storage, channels, push: (id: string, message: object) => channels.get(id)!.onmessage!(JSON.stringify(message)) }
}

const conversation = (threadId: string) => [
  { type: 'turn.started', turnId: 'x', input: [], basedOn: 0, by: 'me' },
  { type: 'item.started', turnId: 'x', item: { id: 'r', kind: 'assistant_message', status: 'in_progress', text: `${threadId} ` } },
].map((event, index) => ({ ...event, seq: index + 1, threadId, ts: index }) as Envelope)

const said = (messages: Messages, id: string) => messages.activePath(id).flatMap(({ parts }) => parts.map((part) => (part.type === 'text' ? part.text : part.type)))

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
    await vi.advanceTimersByTimeAsync(10)
    expect(shown).toEqual([[], ['b ']])
  })

  it('asks a server only for what isn’t here, once what is has been read', async () => {
    const { messages, channels } = await setup({ kept: ['a'] })
    await messages.start()
    await vi.advanceTimersByTimeAsync(10)
    expect([channels.get('a')!.since, channels.get('b')!.since]).toEqual([2, 0])
  })

  it('takes a burst of a reply as one change, and leaves alone what shows another thread', async () => {
    const { messages, push } = await setup()
    await messages.start()
    await vi.advanceTimersByTimeAsync(10)
    for (const id of ['a', 'b']) push(id, { type: 'snapshot', activity: 'thinking', items: [{ id: 'r', kind: 'assistant_message', status: 'in_progress', text: `${id} ` }] })
    await vi.advanceTimersByTimeAsync(10)

    const drawn = { a: 0, b: 0 }
    for (const id of ['a', 'b'] as const) watchEffect(() => (messages.activePath(id), drawn[id]++), { flush: 'sync' })
    for (let n = 0; n < 50; n++) push('b', { type: 'item.delta', itemId: 'r', field: 'text', chunk: 'x' })
    // Whoever asks gets it as it is now; what's shown is told once
    expect(said(messages, 'b')).toEqual([`b ${'x'.repeat(50)}`])
    await vi.advanceTimersByTimeAsync(10)
    expect(drawn).toEqual({ a: 1, b: 2 })
  })

  it('knows a conversation it doesn’t have from one that’s empty', async () => {
    const { messages, push } = await setup({ kept: ['a'] })
    await messages.start()
    await vi.advanceTimersByTimeAsync(10)
    expect([messages.missing('a'), messages.missing('b')]).toEqual([false, true])
    push('b', { type: 'snapshot', activity: 'idle', items: [] })
    expect(messages.missing('b')).toBe(false)
  })
})
