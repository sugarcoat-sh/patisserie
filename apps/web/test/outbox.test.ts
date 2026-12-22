import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { RpcError } from '@patisserie/core'

import { Composer } from '../src/services/composer'
import { Messages } from '../src/services/messages'
import type { Thread } from '../src/services/threads'
import { oneServer } from './fake-servers'
import { MemoryDatabase } from './memory-storage'

const options = { model: 'm', harness: 'codex', effort: 'medium', approval: 'auto' } as never
const text = (value: string) => [{ type: 'text' as const, text: value }]

/** Every message of the thread's still on its way: what it says, and whether it's waiting for the server */
const onTheirWay = (messages: Messages) => messages.activePath('t1').map((message) => [message.parts.map((part) => (part.type === 'text' ? part.text : part.type)).join(), message.queued ?? false])

/**
 * A thread already on its node (in a container, with `inContainer`), a server that can be switched
 * off, a container that can be too, and what reached it. `answers: false`: the connection drops after
 * a message has arrived and before its answer has. `ids`: the node keeps messages' ids, and takes each once
 */
function setup(storage = new MemoryDatabase(), { inContainer = false, ids = true } = {}) {
  const thread: Thread = {
    id: 't1', name: 'Thread', description: '', status: 'idle' as never, serverId: 's1', nodeId: inContainer ? 'c1' : 's1', folder: '/code',
    updatedAt: 0, seenAt: null, archivedAt: null, meta: { headSeq: 0, activity: 'idle', ...(ids ? { messageIds: true } : {}) } as never,
  }
  const requests: { turnId: string; mode: string; input: { text: string }[] }[] = []
  /** What the agent got */
  const sent: string[] = []
  const server = { up: false, container: true, answers: true, refuses: undefined as object | undefined }
  const reached: string[] = []
  const channels: { onmessage: ((data: string) => void) | null }[] = []
  const taken = new Set<string>()
  const connections = {
    rpc: vi.fn(async (node: string) => {
      reached.push(node)
      if (!server.up) throw new Error('No route')
      return {
        call: async (_method: string, params: (typeof requests)[number]) => {
          // The server is up, but the thread's container can't be reached: nothing was sent
          if (!server.container) throw new RpcError(RpcError.UNREACHABLE, 'Couldn’t reach the thread’s container')
          requests.push(params)
          if (server.refuses) return server.refuses
          if (!ids || !taken.has(params.turnId)) sent.push(params.input[0]!.text)
          taken.add(params.turnId)
          if (!server.answers) throw new Error('Connection closed')
          return { ok: true }
        },
      }
    }),
    channel: vi.fn(async () => {
      if (!server.up) throw new Error('No route')
      // Asked for what came after the last event here, the node says how the thread is
      const channel = { onmessage: null, closed: new Promise<void>(() => {}), send: async () => caughtUp(), close: () => {} }
      channels.push(channel)
      return channel
    }),
    drop: vi.fn(),
  }
  const threads = {
    threads: ref([thread]), activeThread: ref(thread), get: (id: string) => (id === thread.id ? thread : undefined), applyEvent: vi.fn(), created: vi.fn(),
    applyActivity: (_id: string, activity: string) => void Object.assign(thread.meta!, { activity }),
    route: (of: Thread) => ({ node: of.serverId }), deleted: ref({}), quiet: ref(new Set()),
  }
  const servers = oneServer('s1')
  const messages = new Messages({ storage, threads: threads as never, servers: servers as never, connections: connections as never })
  let seq = 0
  /** Down the thread's stream: an event, or a snapshot of what's under way */
  const stream = (message: object) => channels.at(-1)?.onmessage?.(JSON.stringify('activity' in message ? { type: 'snapshot', items: [], ...message } : { seq: ++seq, threadId: 't1', ts: seq, turnId: 'x', ...message }))
  const caughtUp = (activity = thread.meta!.activity as string) => stream({ activity })
  return {
    thread, requests, messages, sent, server, servers, storage, reached, threads, stream, caughtUp,
    /** The node puts a message in the thread */
    echo: (index = requests.length - 1) => stream({ type: 'item.completed', item: { id: ids ? requests[index]!.turnId : crypto.randomUUID(), kind: 'user_message', status: 'completed', content: requests[index]!.input } }),
  }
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
  /** The next round of sending what waits */
  const round = () => vi.advanceTimersByTimeAsync(5_000)

  it('keeps what can’t reach the server, in order, and sends it once it can', async () => {
    const { messages, sent, server, requests, echo } = setup()
    await messages.start()

    await messages.send('t1', text('first'), options)
    await messages.send('t1', text('second'), options)
    expect(sent).toEqual([])
    expect(onTheirWay(messages)).toEqual([['first', true], ['second', true]])
    expect(messages.failures.value.t1).toBeUndefined()

    server.up = true
    await round()
    expect(sent).toEqual(['first', 'second'])
    // The first starts a turn, and the second joins it, though the thread doesn't show it running yet
    expect(requests.map(({ mode }) => mode)).toEqual(['queue', 'steer'])
    // On their way until the thread has them
    expect(onTheirWay(messages)).toEqual([['first', false], ['second', false]])
    echo(0)
    expect(messages.outbox.of('t1').map(({ id }) => id)).toEqual([requests[1]!.turnId])
    echo(1)
    expect(messages.outbox.of('t1')).toEqual([])
    expect(onTheirWay(messages)).toEqual([['first', false], ['second', false]])
  })

  it('sends a message again when the connection drops before its answer, and it’s in the thread once', async () => {
    const { messages, sent, server, requests, echo } = setup()
    server.up = true
    server.answers = false
    await messages.start()
    await messages.send('t1', text('deploy it'), options)
    expect(sent).toEqual(['deploy it'])
    expect(messages.unsent.value.t1).toBeUndefined()

    server.answers = true
    await round()
    expect(requests.map(({ turnId }) => turnId)).toEqual([requests[0]!.turnId, requests[0]!.turnId])
    expect(sent).toEqual(['deploy it'])
    echo()
    expect(onTheirWay(messages)).toEqual([['deploy it', false]])
    expect(messages.outbox.of('t1')).toEqual([])
  })

  it('from a node that would take it twice, waits to see if it arrived, and otherwise asks the user', async () => {
    for (const arrived of [true, false]) {
      const { messages, server, requests, echo } = setup(undefined, { ids: false })
      server.up = true
      server.answers = false
      await messages.start()
      await messages.send('t1', text('deploy it'), options)
      if (arrived) echo()
      await round()
      expect(requests).toHaveLength(1)
      expect(messages.outbox.of('t1')).toHaveLength(arrived ? 0 : 1)
      expect(messages.unsent.value.t1?.reason).toBe(arrived ? undefined : 'failed')
      if (arrived) continue
      expect(messages.failures.value.t1).toMatch(/may not have arrived/)
      server.answers = true
      await messages.resend('t1')
      expect(requests).toHaveLength(2)
    }
  })

  it('one at a time to a node that doesn’t keep ids, so it can tell when each is back', async () => {
    const { messages, sent, server, echo } = setup(undefined, { ids: false })
    server.up = true
    await messages.start()
    await messages.send('t1', text('first'), options)
    await messages.send('t1', text('second'), options)
    expect(sent).toEqual(['first'])
    expect(onTheirWay(messages)).toEqual([['first', false], ['second', false]])
    echo()
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual(['first', 'second'])
  })

  it('sends again what the node took and then lost', async () => {
    const { messages, server, requests, caughtUp } = setup()
    server.up = true
    await messages.start()
    caughtUp('thinking')
    await messages.send('t1', text('waiting its turn'), options)
    expect(requests).toHaveLength(1)
    // Back on a node that has nothing under way, and not this in the thread
    caughtUp('idle')
    await vi.advanceTimersByTimeAsync(0)
    expect(requests.map(({ turnId }) => turnId)).toEqual([requests[0]!.turnId, requests[0]!.turnId])
  })

  it('says so when an older node took a message for the next turn, and forgot it', async () => {
    const { messages, server, sent, stream, caughtUp } = setup(undefined, { ids: false })
    server.up = true
    await messages.start()
    caughtUp('thinking')
    await messages.send('t1', text('then the docs'), options)
    // Stopped, or restarted: the turn ends, and the next one never comes
    stream({ type: 'turn.completed', status: 'interrupted' })
    caughtUp('idle')
    expect(messages.outbox.of('t1')).toHaveLength(1)
    expect(messages.unsent.value.t1).toBeUndefined()
    await vi.advanceTimersByTimeAsync(6_000)
    expect(messages.unsent.value.t1).toMatchObject({ reason: 'failed', parts: text('then the docs') })
    expect(messages.failures.value.t1).toMatch(/never got it/)
    await messages.resend('t1')
    expect(sent).toEqual(['then the docs', 'then the docs'])
  })

  it('what the thread turned down waits for the user, across a reload, and holds up what’s behind it', async () => {
    const storage = new MemoryDatabase()
    const first = setup(storage)
    first.server.up = true
    first.server.refuses = { error: 'stale', headSeq: 9 }
    await first.messages.start()
    await first.messages.send('t1', text('then the docs'), options)
    expect(first.messages.unsent.value.t1).toMatchObject({ reason: 'stale', parts: text('then the docs') })
    expect(onTheirWay(first.messages)).toEqual([])

    const second = setup(storage)
    second.server.up = true
    await second.messages.start()
    await round()
    expect(second.sent).toEqual([])
    expect(second.messages.unsent.value.t1?.reason).toBe('stale')
    await second.messages.resend('t1')
    expect(second.sent).toEqual(['then the docs'])
    expect(second.messages.unsent.value.t1).toBeUndefined()
  })

  it('keeps messages in the order they were sent, though one takes longer to read', async () => {
    const { messages, sent, server } = setup()
    server.up = true
    await messages.start()
    let read = () => {}
    vi.stubGlobal('fetch', () => new Promise((resolve) => (read = () => resolve({ blob: async () => new Blob(['png']) }))))
    vi.stubGlobal('FileReader', class { onload = () => {}; result = 'data:image/png;base64,cG5n'; readAsDataURL() { this.onload() } })
    const image = messages.send('t1', [...text('look'), { type: 'media', url: 'blob:x', mimeType: 'image/png' }], options)
    const after = messages.send('t1', text('at that'), options)
    await vi.advanceTimersByTimeAsync(0)
    expect(sent).toEqual([])
    read()
    await Promise.all([image, after])
    expect(sent).toEqual(['look', 'at that'])
  })

  it('leaves alone what another window has sent, or taken back', async () => {
    const storage = new MemoryDatabase()
    const first = setup(storage)
    await first.messages.start()
    await first.messages.send('t1', text('kept'), options)
    const second = setup(storage)
    await second.messages.start()

    first.messages.unqueue('t1', first.messages.outbox.of('t1')[0]!.id)
    second.server.up = true
    await round()
    expect(second.sent).toEqual([])
    expect(second.messages.outbox.of('t1')).toEqual([])
  })

  it('takes up the outbox of an earlier version of the app', async () => {
    const storage = new MemoryDatabase()
    await storage.set('outbox', { t1: [{ id: 'old', parts: text('from before'), input: text('from before'), options, queuedAt: 1 }] })
    const { messages, server, sent } = setup(storage)
    await messages.start()
    expect(onTheirWay(messages)).toEqual([['from before', true]])
    server.up = true
    await round()
    expect(sent).toEqual(['from before'])
    expect(await storage.has('outbox')).toBe(false)
  })

  it('queues straight away when the device is offline, and sends when it comes back', async () => {
    const { messages, sent, server } = setup()
    server.up = true
    await messages.start()
    vi.stubGlobal('navigator', { onLine: false })

    await messages.send('t1', text('hello'), options)
    expect(onTheirWay(messages)).toEqual([['hello', true]])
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
    expect(onTheirWay(messages)).toEqual([['later', true]])
    expect(messages.unsent.value.t1).toBeUndefined()
    // Only ever the server, never the container
    expect(new Set(reached)).toEqual(new Set(['s1']))

    server.container = true
    await vi.advanceTimersByTimeAsync(5_000)
    expect(sent).toEqual(['later'])
  })

  it('delivers the model chosen while offline only to an owner that supports switching', async () => {
    const { messages, thread, threads, requests, server, storage, echo } = setup()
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
    await round()
    expect(requests[0]).toMatchObject({ selection, mode: 'queue' })
    echo()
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
    const storage = new MemoryDatabase()
    await storage.set('t1', [{ seq: 1, threadId: 't1', ts: 1, type: 'turn.started' }])
    const { messages, threads } = setup(storage)
    await messages.start()
    await messages.send('t1', text('never mind'), options)
    expect(messages.outbox.of('t1')).toHaveLength(1)

    threads.deleted.value = { t1: { serverId: 's1', nodeId: 's1', deletedAt: 1 } }
    await vi.advanceTimersByTimeAsync(0)
    expect(messages.outbox.of('t1')).toEqual([])
    expect([...storage.data.keys()]).toEqual([])
    expect(messages.activePath('t1')).toEqual([])
  })

  it('outlasts a reload', async () => {
    const storage = new MemoryDatabase()
    const first = setup(storage)
    await first.messages.start()
    await first.messages.send('t1', text('kept'), options)

    const second = setup(storage)
    await second.messages.start()
    expect(onTheirWay(second.messages)).toEqual([['kept', true]])
  })

  it('can be taken back out', async () => {
    const { messages } = setup()
    await messages.start()
    await messages.send('t1', text('oops'), options)
    const [message] = messages.activePath('t1')
    expect(messages.unqueue('t1', message!.id)).toEqual(text('oops'))
    expect(messages.activePath('t1')).toEqual([])
  })
})

describe('a new thread’s first message', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { onLine: true })
    vi.stubGlobal('window', new EventTarget())
  })
  afterEach(() => vi.unstubAllGlobals())

  it('still shows after a reload while its environment is set up, until the thread has it', async () => {
    const storage = new MemoryDatabase()
    const thread: Thread = {
      id: 'new', name: 'New thread', description: '', status: 'idle' as never, serverId: 's1', nodeId: 's1', folder: '/code',
      updatedAt: 0, seenAt: null, archivedAt: null, meta: null,
    }
    const threads = {
      threads: ref([thread]), activeThread: ref(thread), get: (id: string) => (id === thread.id ? thread : undefined), applyEvent: vi.fn(), applyActivity: vi.fn(),
      route: (of: Thread) => ({ node: of.serverId }), deleted: ref({}), quiet: ref(new Set()),
      // The container is starting: the thread is on its way to existing
      created: vi.fn(() => (thread.meta = { headSeq: 0, activity: 'starting' } as never)),
    }
    const connections = {
      rpc: vi.fn(async () => ({ call: async () => ({ node: 'child', threadId: 'new', state: 'starting' }) })),
      // Its container never answers
      channel: vi.fn(async () => { throw new Error('No route') }),
      drop: vi.fn(),
    }
    const servers = oneServer('s1', { capabilities: ['spawn'] })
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

  it('starts the thread once, though the answer is lost and the server lists the thread as the app comes back', async () => {
    vi.useFakeTimers()
    const thread: Thread = {
      id: 'new', name: 'New thread', description: '', status: 'idle' as never, serverId: 's1', nodeId: 's1', folder: '/code',
      updatedAt: 0, seenAt: null, archivedAt: null, meta: null,
    }
    const threads = {
      threads: ref([thread]), activeThread: ref(thread), get: (id: string) => (id === thread.id ? thread : undefined), applyEvent: vi.fn(), applyActivity: vi.fn(), created: vi.fn(),
      route: (of: Thread) => ({ node: of.serverId }), deleted: ref({}), quiet: ref(new Set()),
    }
    const calls: string[] = []
    const connections = {
      rpc: vi.fn(async () => ({ call: async (method: string) => { calls.push(method); throw new Error('Connection closed') } })),
      channel: vi.fn(async () => { throw new Error('No route') }),
      drop: vi.fn(),
    }
    const servers = oneServer('s1', { capabilities: ['spawn'], info: { capabilities: ['spawn', 'resend'] } as never })
    const storage = new MemoryDatabase()
    const messages = new Messages({ storage, threads: threads as never, servers: servers as never, connections: connections as never })
    await messages.start()
    await messages.send('new', text('build me a thing'), options)
    // Back on the server, its thread list comes in while the message is looked up to go again
    vi.spyOn(storage, 'has').mockImplementation(async () => {
      thread.meta = { headSeq: 4, activity: 'thinking', messageIds: true } as never
      return true
    })
    await vi.advanceTimersByTimeAsync(20_000)
    expect(thread.meta).not.toBeNull()
    // Never as a message to the thread, which would be a second one
    expect(calls).not.toContain('turn.send')
    expect(messages.unsent.value).toEqual({})
    vi.useRealTimers()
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
      const storage = new MemoryDatabase()
      await storage.set('t1', events.map((event, index) => ({ ...event, seq: index + 1, threadId: 't1', ts: index })))
      const { messages } = setup(storage)
      await messages.start()
      return messages.activePath('t1').flatMap((message) => message.parts)[0]
    }
    expect(await reloaded(asked)).toMatchObject({ state: 'awaiting-approval', approvalId: 'a1' })
    expect(await reloaded([...asked, { type: 'approval.resolved', approvalId: 'a1', decision: 'allow', by: 'me' }])).toMatchObject({ state: 'running' })
  })
})
