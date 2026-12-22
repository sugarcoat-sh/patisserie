import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { RpcError } from '@patisserie/core'

import { Composer } from '../src/services/composer'
import { Messages } from '../src/services/messages'
import type { Thread } from '../src/services/threads'
import { BaseStorage } from '../src/utils/base-storage'

class MemoryStorage extends BaseStorage {
  public data = new Map<string, unknown>()
  public async get(key: string) { return this.data.get(key) ?? null }
  public async set(key: string, value: unknown) { this.data.set(key, value) }
  public async delete(key: string) { this.data.delete(key) }
  public async clear() { this.data.clear() }
  public async has(key: string) { return this.data.has(key) }
}

const options = { model: 'm', harness: 'codex', effort: 'medium', approval: 'auto' } as never
const text = (value: string) => [{ type: 'text' as const, text: value }]

/**
 * A thread already on its node (in a container, with `inContainer`), a server that can be switched
 * off, a container that can be too, and what reached it
 */
function setup(storage = new MemoryStorage(), { inContainer = false } = {}) {
  const thread: Thread = {
    id: 't1', name: 'Thread', description: '', status: 'idle' as never, serverId: 's1', nodeId: inContainer ? 'c1' : 's1', folder: '/code',
    updatedAt: 0, seenAt: null, archivedAt: null, meta: { headSeq: 0, activity: 'idle' } as never,
  }
  const requests: unknown[] = []
  const sent: string[] = []
  const server = { up: false, container: true }
  const reached: string[] = []
  const connections = {
    rpc: vi.fn(async (node: string) => {
      reached.push(node)
      if (!server.up) throw new Error('No route')
      return {
        call: async (_method: string, params: { input: { text: string }[] }) => {
          // The server is up, but the thread's container can't be reached: nothing was sent
          if (!server.container) throw new RpcError(RpcError.UNREACHABLE, 'Couldn’t reach the thread’s container')
          requests.push(params)
          sent.push(params.input[0]!.text)
          return { ok: true }
        },
      }
    }),
    channel: vi.fn(async () => { throw new Error('No route') }),
    drop: vi.fn(),
  }
  const threads = {
    threads: ref([thread]), get: (id: string) => (id === thread.id ? thread : undefined), applyEvent: vi.fn(), applyActivity: vi.fn(), created: vi.fn(),
    route: (of: Thread) => ({ node: of.serverId }), deleted: ref({}),
  }
  const messages = new Messages({ storage, threads: threads as never, servers: {} as never, connections: connections as never })
  return { thread, requests, messages, sent, server, storage, reached, threads }
}

describe('the outbox', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('keeps what can’t reach the server, in order, and sends it once it can', async () => {
    const { messages, sent, server } = setup()
    await messages.start()

    await messages.send('t1', text('first'), options)
    await messages.send('t1', text('second'), options)
    expect(sent).toEqual([])
    expect(messages.queued.value.t1?.map((entry) => entry.parts)).toEqual([text('first'), text('second')])
    expect(messages.activePath('t1').map((message) => [message.parts, message.queued])).toEqual([[text('first'), true], [text('second'), true]])
    expect(messages.failures.value.t1).toBeUndefined()

    server.up = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual(['first'])
    // The next waits until the first is back from the node
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual(['first'])
    delete messages.pending.value.t1
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual(['first', 'second'])
    expect(messages.queued.value.t1).toBeUndefined()
  })

  it('queues straight away when the device is offline, and sends when it comes back', async () => {
    const { messages, sent, server } = setup()
    server.up = true
    await messages.start()
    vi.stubGlobal('navigator', { onLine: false })

    await messages.send('t1', text('hello'), options)
    expect(messages.queued.value.t1).toHaveLength(1)
    expect(sent).toEqual([])

    vi.stubGlobal('navigator', { onLine: true })
    window.dispatchEvent(new Event('online'))
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual(['hello'])
  })

  it('keeps what the server couldn’t pass on to the thread’s container, and sends it once it can', async () => {
    const { messages, sent, server, reached } = setup(undefined, { inContainer: true })
    server.up = true
    server.container = false
    await messages.start()

    await messages.send('t1', text('later'), options)
    expect(sent).toEqual([])
    expect(messages.queued.value.t1).toHaveLength(1)
    expect(messages.unsent.value.t1).toBeUndefined()
    // Only ever the server, never the container
    expect(new Set(reached)).toEqual(new Set(['s1']))

    server.container = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual(['later'])
  })

  it('delivers the model chosen while offline only to an owner that supports switching', async () => {
    const { messages, thread, threads, requests, server, storage } = setup()
    Object.assign(thread.meta!, { modelRevision: 1, harness: 'codex', model: 'original', effort: 'low' })
    const models = ['original', 'second'].map((id) => ({ id, label: id, efforts: [{ id: 'high' }], defaultEffort: 'high' }))
    const servers = { get: () => ({ info: { harnesses: ['claude', 'codex'].map((id) => ({ id, installed: true, authed: true, models })) } }) }
    const composer = new Composer({ threads: threads as never, servers: servers as never, storage })
    expect(composer.options('t1')).toMatchObject({ model: 'original', effort: 'low' })
    expect(composer.models('t1').map((model) => model.harness)).toEqual(['codex', 'codex'])
    thread.meta!.switchableHarnesses = ['codex', 'claude']
    await messages.start()
    const selection = { model: 'second', effort: 'high', harness: 'claude' }
    composer.setOption('t1', 'model', 'second', 'claude')
    expect(composer.model('t1')).toMatchObject({ id: 'second', harness: 'claude' })
    const chosen = composer.options('t1')
    await messages.send('t1', text('later'), chosen)
    server.up = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(requests[0]).toMatchObject({ selection, mode: 'queue' })
    delete thread.meta!.switchableHarnesses
    await messages.send('t1', text('older owner'), chosen)
    expect(requests).toHaveLength(1)
    expect(messages.failures.value.t1).toContain('cannot switch')
    delete thread.meta!.modelRevision
    await messages.send('t1', text('same harness'), { ...chosen, harness: 'codex' })
    expect(requests[1]).toBeDefined()
    expect(requests[1]).not.toHaveProperty('selection')
  })

  it('drops a thread’s waiting messages and cached history when it’s deleted', async () => {
    const storage = new MemoryStorage()
    await storage.set('t1', [{ seq: 1, threadId: 't1', ts: 1, type: 'turn.started' }])
    const { messages, threads } = setup(storage)
    await messages.start()
    await messages.send('t1', text('never mind'), options)
    expect(messages.queued.value.t1).toHaveLength(1)

    threads.deleted.value = { t1: { serverId: 's1', nodeId: 's1', deletedAt: 1 } }
    await vi.advanceTimersByTimeAsync(0)
    expect(messages.queued.value.t1).toBeUndefined()
    expect(storage.data.has('t1')).toBe(false)
    expect(messages.activePath('t1')).toEqual([])
  })

  it('outlasts a reload', async () => {
    const storage = new MemoryStorage()
    const first = setup(storage)
    await first.messages.start()
    await first.messages.send('t1', text('kept'), options)

    const second = setup(storage)
    await second.messages.start()
    expect(second.messages.queued.value.t1?.[0]?.parts).toEqual(text('kept'))
  })

  it('can be taken back out', async () => {
    const { messages } = setup()
    await messages.start()
    await messages.send('t1', text('oops'), options)
    const id = messages.queued.value.t1![0]!.id
    expect(messages.unqueue('t1', id)).toEqual(text('oops'))
    expect(messages.queued.value.t1).toBeUndefined()
  })
})

describe('a new thread’s first message', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => vi.unstubAllGlobals())

  it('still shows after a reload while its environment is set up, until the thread has it', async () => {
    const storage = new MemoryStorage()
    const thread: Thread = {
      id: 'new', name: 'New thread', description: '', status: 'idle' as never, serverId: 's1', nodeId: 's1', folder: '/code',
      updatedAt: 0, seenAt: null, archivedAt: null, meta: null,
    }
    const threads = {
      threads: ref([thread]), get: (id: string) => (id === thread.id ? thread : undefined), applyEvent: vi.fn(), applyActivity: vi.fn(),
      route: (of: Thread) => ({ node: of.serverId }), deleted: ref({}),
      // The container is starting: the thread is on its way to existing
      created: vi.fn(() => (thread.meta = { headSeq: 0, activity: 'starting' } as never)),
    }
    const connections = {
      rpc: vi.fn(async () => ({ call: async () => ({ node: 'child', threadId: 'new', state: 'starting' }) })),
      // Its container never answers
      channel: vi.fn(async () => { throw new Error('No route') }),
      drop: vi.fn(),
    }
    const servers = { get: () => ({ id: 's1', capabilities: ['spawn'] }) }
    const deps = { storage, threads: threads as never, servers: servers as never, connections: connections as never }

    const before = new Messages(deps)
    await before.start()
    await before.send('new', text('build me a thing'), options)
    await Promise.resolve()

    // Reloaded
    const after = new Messages(deps)
    await after.start()
    expect(after.activePath('new').map((message) => message.parts)).toEqual([text('build me a thing')])
    expect(after.progress('new')?.stage).toBe('setup')
  })
})

describe('an approval the agent waits on', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => vi.unstubAllGlobals())

  it('can still be answered after a reload, until it’s resolved', async () => {
    const command = { id: 'c1', kind: 'command', status: 'in_progress', command: 'rm -rf dist' }
    const asked = [
      { type: 'turn.started', turnId: 'x', by: 'me' }, { type: 'item.started', turnId: 'x', item: command },
      { type: 'approval.requested', turnId: 'x', approvalId: 'a1', itemId: 'c1', request: { kind: 'command', command: 'rm -rf dist' } },
    ]
    const reloaded = async (events: object[]) => {
      const storage = new MemoryStorage()
      await storage.set('t1', events.map((event, index) => ({ ...event, seq: index + 1, threadId: 't1', ts: index })))
      const { messages } = setup(storage)
      await messages.start()
      return messages.activePath('t1').flatMap((message) => message.parts)[0]
    }
    expect(await reloaded(asked)).toMatchObject({ state: 'awaiting-approval', approvalId: 'a1' })
    expect(await reloaded([...asked, { type: 'approval.resolved', approvalId: 'a1', decision: 'allow', by: 'me' }])).toMatchObject({ state: 'running' })
  })
})
