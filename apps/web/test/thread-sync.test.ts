import { deflateSync } from 'node:zlib'

import { describe, expect, test, vi } from 'vitest'
import { computed, ref } from 'vue'
import { RpcError, type ThreadMeta, type ThreadsMessage } from '@patisserie/core'

import { Threads, type ThreadsDeps } from '../src/services/threads'

const meta = (id: string, updatedAt: number): ThreadMeta => ({
  id, title: id, cwd: '/work', updatedAt, headSeq: 1, activity: 'idle', preview: '',
}) as unknown as ThreadMeta

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A connected server whose `threads` channel the test pushes messages down */
function setUp(rpc: (method: string, params: unknown) => Promise<unknown> = async () => { throw new Error('no RPC expected') }, data = new Map<string, unknown>()) {
  let close!: () => void
  const channel = {
    onmessage: null as ((data: string) => void) | null,
    closed: new Promise<void>((resolve) => (close = resolve)),
  }
  const opened: string[] = []
  const server = { id: 'server', name: 'Server', state: 'connected', capabilities: ['spawn'], info: null }
  const servers = ref([server])
  const deps = {
    storage: { get: async (key: string) => data.get(key), set: async (key: string, value: unknown) => void data.set(key, structuredClone(JSON.parse(JSON.stringify(value)))) },
    servers: { servers: computed(() => servers.value), workspaces: computed(() => servers.value), get: (id: string) => servers.value.find((entry) => entry.id === id) },
    connections: {
      channel: async (node: string, label: string) => {
        opened.push(`${node}/${label}`)
        return channel
      },
      rpc: async () => ({ call: rpc }),
    },
  } as unknown as ThreadsDeps
  const push = (message: ThreadsMessage) => channel.onmessage!(JSON.stringify(message))
  return { deps, push, opened, close }
}

describe('Threads following a server', () => {
  test('only another user message moves a running thread ahead of a newer one', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'server', threads: [
      { ...meta('a', 100), lastUserMessageAt: 100 },
      { ...meta('b', 200), lastUserMessageAt: 200 },
    ] })
    const ids = () => threads.sortedThreads.value.map((thread) => thread.id)
    const turn = { threadId: 'a', turnId: 'turn', type: 'item.completed' } as const
    threads.applyEvent('a', { ...turn, seq: 2, ts: 300,
      item: { id: 'reply', kind: 'assistant_message', status: 'completed', text: 'Working' } })
    expect(threads.get('a')?.updatedAt).toBe(300)
    expect(ids()).toEqual(['b', 'a'])
    threads.applyEvent('a', { ...turn, seq: 3, ts: 400,
      item: { id: 'steer', kind: 'user_message', status: 'completed', content: [] } })
    expect(ids()).toEqual(['a', 'b'])
  })

  test('takes the full list, then threads as they change, from the server and its containers', async () => {
    const { deps, push, opened } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    expect(opened).toEqual(['server/threads'])

    push({ type: 'threads', node: 'server', threads: [meta('first', 100)] })
    push({ type: 'threads', node: 'child', threads: [meta('in-container', 100)] })
    push({ type: 'thread', node: 'server', meta: meta('started-elsewhere', 200) })

    const ids = threads.threads.value.map((thread) => thread.id).sort()
    expect(ids).toEqual(['first', 'in-container', 'started-elsewhere'])
    const inContainer = threads.get('in-container')!
    expect([inContainer.serverId, inContainer.nodeId]).toEqual(['server', 'child'])
  })

  test('a draft reloaded while its container started is found in the container, where the server says it is', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    // Sent to the server, which put it in a container; the app reloaded before hearing which
    const draft = threads.newDraft({ serverId: 'server' })
    expect(draft.nodeId).toBe('server')

    push({ type: 'thread', node: 'child', meta: meta(draft.id, 300) })
    const found = threads.get(draft.id)!
    expect([found.serverId, found.nodeId]).toEqual(['server', 'child'])
    expect(found.meta).not.toBeNull()
  })

  test('a thread in a container is in the server’s folder, not the /workspace it sees, so new threads start there', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    const inContainer = { ...meta('boxed', 100), cwd: '/workspace' }
    push({ type: 'threads', node: 'child', threads: [inContainer], folder: '/code/app' })
    expect(threads.get('boxed')!.folder).toBe('/code/app')
    // Later news of it, which says nothing of the folder, keeps it
    push({ type: 'thread', node: 'child', meta: { ...inContainer, updatedAt: 200 } })
    expect(threads.get('boxed')!.folder).toBe('/code/app')
    // A thread on the server itself is where it works
    push({ type: 'thread', node: 'server', meta: { ...meta('plain', 300), cwd: '/code/other' } })
    expect(threads.get('plain')!.folder).toBe('/code/other')
  })
})

describe('reaching a thread', () => {
  test('a thread in a container is reached through its server, which answers for it; through it to the container only on a server from before that', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'server', threads: [meta('here', 100)] })
    push({ type: 'threads', node: 'child', threads: [meta('boxed', 100)] })
    const server = deps.servers.get('server') as unknown as { info: { capabilities: string[] } | null }

    // Before the server has said what it can, and once it has
    expect(threads.route(threads.get('boxed')!)).toEqual({ node: 'server' })
    server.info = { capabilities: ['spawn', 'children'] }
    expect(threads.route(threads.get('boxed')!)).toEqual({ node: 'server' })
    expect(threads.route(threads.get('here')!)).toEqual({ node: 'server' })

    server.info = { capabilities: ['spawn'] }
    expect(threads.route(threads.get('boxed')!)).toEqual({ node: 'child', via: 'server' })
    expect(threads.route(threads.get('here')!)).toEqual({ node: 'server' })
  })

  test('archiving a thread in a container asks its server, which keeps it whether or not the container is up', async () => {
    const reached: string[] = []
    const { deps, push } = setUp()
    deps.connections.rpc = (async (node: string) => {
      reached.push(node)
      return { call: async (_method: string, params: { threadId: string }) => ({ ...meta(params.threadId, 200), headSeq: 2, archived: true }) }
    }) as never
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'child', threads: [meta('boxed', 100)] })
    threads.archive('boxed')
    await tick()
    await tick()
    expect(reached).toEqual(['server'])
    expect(threads.get('boxed')!.archiving).toBeUndefined()
    expect(threads.get('boxed')!.archivedAt).not.toBeNull()
  })

  test('a device that wasn’t there when a thread was archived on another learns it from the server', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'child', threads: [meta('boxed', 100)] })
    expect(threads.sortedThreads.value.map((thread) => thread.id)).toEqual(['boxed'])
    // What it's sent next time it follows the server: archived, at the same point in the thread
    push({ type: 'threads', node: 'child', threads: [{ ...meta('boxed', 100), archived: true }] })
    expect(threads.archivedThreads.value.map((thread) => thread.id)).toEqual(['boxed'])
  })
})

describe('archiving', () => {
  test('stays archived while the node hasn’t taken it yet, whatever older news of the thread says', async () => {
    let answer!: (meta: ThreadMeta) => void
    const calls: unknown[] = []
    const { deps, push } = setUp((method, params) => {
      calls.push([method, params])
      return new Promise((resolve) => (answer = resolve))
    })
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'thread', node: 'server', meta: meta('t', 100) })

    threads.archive('t')
    await tick()
    expect(calls).toEqual([['thread.update', { threadId: 't', archived: true }]])
    // News from before the node took it (activity on the thread, a list sent a moment ago) says it's live
    push({ type: 'thread', node: 'server', meta: { ...meta('t', 110), activity: 'idle' } })
    expect(threads.get('t')!.archivedAt).not.toBeNull()
    expect(threads.archivedThreads.value.map((thread) => thread.id)).toEqual(['t'])

    // The node took it
    answer({ ...meta('t', 120), headSeq: 2, archived: true } as ThreadMeta)
    await tick()
    expect(threads.get('t')!.archiving).toBeUndefined()
    // And news older than that changes nothing
    push({ type: 'thread', node: 'server', meta: meta('t', 115) })
    expect(threads.get('t')!.archivedAt).not.toBeNull()
  })

  test('a node out of reach is asked again until it takes it', async () => {
    vi.useFakeTimers()
    try {
      let attempts = 0
      const { deps, push } = setUp(async () => {
        if (++attempts < 3) throw new Error('Connection closed')
        return { ...meta('t', 200), headSeq: 2, archived: true }
      })
      const threads = await Threads.from(deps)
      await vi.advanceTimersByTimeAsync(0)
      push({ type: 'thread', node: 'server', meta: meta('t', 100) })
      threads.archive('t')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(attempts).toBe(3)
      expect(threads.get('t')!.archiving).toBeUndefined()
      expect(threads.get('t')!.archivedAt).not.toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  test('a container its server can’t wake just now is out of reach: asked again, not given up on', async () => {
    vi.useFakeTimers()
    try {
      let attempts = 0
      const { deps, push } = setUp(async () => {
        if (++attempts < 3) throw new RpcError(RpcError.UNREACHABLE, 'Couldn’t reach the thread’s container')
        return { ...meta('t', 200), headSeq: 2, archived: true }
      })
      const threads = await Threads.from(deps)
      await vi.advanceTimersByTimeAsync(0)
      push({ type: 'thread', node: 'child', meta: meta('t', 100) })
      threads.archive('t')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(attempts).toBe(3)
      expect(threads.get('t')!.archiving).toBeUndefined()
      expect(threads.get('t')!.meta!.archived).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a node that can’t (it doesn’t know the thread) isn’t asked again, and the thread stays archived here', async () => {
    let attempts = 0
    const { deps, push } = setUp(async () => {
      attempts++
      throw new RpcError(-32004, 'No such thread')
    })
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'thread', node: 'server', meta: meta('t', 100) })
    threads.archive('t')
    await tick()
    await tick()
    expect(attempts).toBe(1)
    expect(threads.get('t')!.archivedAt).not.toBeNull()
  })
})

describe('deleting', () => {
  test('asks the server, which deletes it for every device; what’s said of it afterwards doesn’t bring it back, after a reload either', async () => {
    const calls: unknown[] = []
    const data = new Map<string, unknown>()
    const { deps, push } = setUp(async (method, params) => void calls.push([method, params]), data)
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'child', threads: [meta('boxed', 100)] })

    threads.remove('boxed')
    await tick()
    await tick()
    expect(calls).toEqual([['thread.delete', { threadId: 'boxed' }]])
    expect(threads.get('boxed')).toBeUndefined()
    expect(threads.deleted.value.boxed).toMatchObject({ serverId: 'server', nodeId: 'child' })
    expect(threads.deleted.value.boxed!.pending).toBeUndefined()

    // News of it from before the server took it
    push({ type: 'thread', node: 'child', meta: meta('boxed', 200) })
    expect(threads.get('boxed')).toBeUndefined()

    // Reloaded, with an old cache of it
    const reloaded = await Threads.from(setUp(undefined, data).deps)
    expect(reloaded.get('boxed')).toBeUndefined()
    expect(reloaded.deleted.value.boxed).toBeDefined()
  })

  test('a device that wasn’t there when a thread was deleted drops it when the server says so', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'server', threads: [meta('mine', 100), meta('other', 100)] })
    threads.select('mine')

    push({ type: 'threads', node: 'server', threads: [meta('other', 100)], deleted: [{ id: 'mine', deletedAt: 150 }] })
    expect(threads.get('mine')).toBeUndefined()
    expect(threads.deleted.value.mine).toEqual({ serverId: 'server', nodeId: 'server', deletedAt: 150 })
    // The open thread moves on
    expect(threads.activeThreadId.value).toBe('other')
  })

  test('a server out of reach is asked again until it takes it, after a reload too', async () => {
    vi.useFakeTimers()
    try {
      let up = false
      const calls: string[] = []
      const data = new Map<string, unknown>()
      const rpc = async (method: string) => {
        if (!up) throw new Error('Connection closed')
        calls.push(method)
      }
      const { deps, push } = setUp(rpc, data)
      const threads = await Threads.from(deps)
      await vi.advanceTimersByTimeAsync(0)
      push({ type: 'threads', node: 'server', threads: [meta('t', 100)] })
      threads.remove('t')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(threads.deleted.value.t!.pending).toBe(true)

      up = true
      const reloaded = await Threads.from(setUp(rpc, data).deps)
      await vi.advanceTimersByTimeAsync(0)
      expect(calls).toEqual(['thread.delete'])
      expect(reloaded.deleted.value.t!.pending).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  test('a container its server can’t wake just now is asked again, not given up on', async () => {
    vi.useFakeTimers()
    try {
      let attempts = 0
      const { deps, push } = setUp(async () => {
        if (++attempts < 3) throw new RpcError(RpcError.UNREACHABLE, 'Couldn’t reach the thread’s container')
      })
      const threads = await Threads.from(deps)
      await vi.advanceTimersByTimeAsync(0)
      push({ type: 'threads', node: 'child', threads: [meta('t', 100)] })
      threads.remove('t')
      await vi.advanceTimersByTimeAsync(10_000)
      expect(attempts).toBe(3)
      expect(threads.deleted.value.t!.pending).toBeUndefined()
    } finally {
      vi.useRealTimers()
    }
  })

  test('a server from before deleting threads still has a thread’s container removed', async () => {
    const calls: unknown[] = []
    const { deps, push } = setUp(async (method, params) => {
      calls.push([method, params])
      if (method === 'thread.delete') throw new RpcError(-32601, 'Unknown method thread.delete')
    })
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'child', threads: [meta('boxed', 100)] })
    threads.remove('boxed')
    for (let i = 0; i < 4; i++) await tick()
    expect(calls).toEqual([['thread.delete', { threadId: 'boxed' }], ['spawn.stop', { node: 'child' }]])
    expect(threads.deleted.value.boxed!.pending).toBeUndefined()
  })

  test('a draft only ever existed here: nothing to tell anyone', async () => {
    const { deps } = setUp()
    const threads = await Threads.from(deps)
    const draft = threads.newDraft({ serverId: 'server' })
    threads.remove(draft.id)
    expect(threads.get(draft.id)).toBeUndefined()
    expect(threads.deleted.value[draft.id]).toBeUndefined()
  })
})

describe('Threads started by a thread', () => {
  const family = () => {
    const parent = { ...meta('parent', 100), children: [{ node: 'child', threadId: 'sub', title: 'sub', createdAt: 100 }] } as ThreadMeta
    const sub = { ...meta('sub', 200), parent: { node: 'child', threadId: 'parent', notify: true }, children: [{ node: 'child', threadId: 'subsub', title: 'subsub', createdAt: 200 }] } as ThreadMeta
    const subsub = { ...meta('subsub', 300), parent: { node: 'child', threadId: 'sub', notify: true } } as ThreadMeta
    return { parent, sub, subsub }
  }

  test('aren’t listed while their parent is, and one whose parent is gone is', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    const { parent, sub, subsub } = family()
    push({ type: 'threads', node: 'child', threads: [parent, sub, subsub, { ...meta('orphan', 400), parent: { node: 'child', threadId: 'deleted', notify: true } } as ThreadMeta] })

    expect(threads.sortedThreads.value.map((thread) => thread.id)).toEqual(['orphan', 'parent'])
    // Still there to open from the parent's card
    expect(threads.get('sub')).toBeDefined()
  })

  test('a sub-thread waiting for the user shows on the threads above it', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    const { parent, sub, subsub } = family()
    push({ type: 'threads', node: 'child', threads: [parent, sub, { ...subsub, activity: 'awaiting_approval' }] })

    expect([...threads.waitingBelow.value].sort()).toEqual(['parent', 'sub'])
  })

  test('a sub-thread still running shows on the threads above it, after one waiting for the user', async () => {
    const { deps, push } = setUp()
    const threads = await Threads.from(deps)
    await tick()
    const { parent, sub, subsub } = family()
    // Its turn is over, but a monitor it left running will wake it
    const monitoring = { ...subsub, lastTurn: 'completed', background: [{ id: 'm', kind: 'monitor', description: 'Watch CI' }] } as ThreadMeta
    push({ type: 'threads', node: 'child', threads: [{ ...parent, lastTurn: 'completed' }, { ...sub, lastTurn: 'completed' }, monitoring] })

    expect(threads.get('subsub')?.status).toBe('running')
    expect([...threads.runningBelow.value].sort()).toEqual(['parent', 'sub'])
    expect(threads.below('parent')).toBe('running')

    push({ type: 'thread', node: 'child', meta: { ...sub, headSeq: 2, activity: 'awaiting_approval' } })
    expect(threads.below('parent')).toBe('attention')
    expect(threads.below('subsub')).toBeUndefined()
  })

  test('are archived, unarchived and deleted with their parent', async () => {
    const calls: [string, unknown][] = []
    const { parent, sub, subsub } = family()
    const metas = new Map([parent, sub, subsub].map((entry) => [entry.id, entry]))
    const { deps, push } = setUp(async (method, params) => {
      calls.push([method, params])
      const { threadId, archived } = params as { threadId: string; archived?: boolean }
      return method === 'thread.update' ? { ...metas.get(threadId)!, headSeq: 2, archived } : undefined
    })
    const threads = await Threads.from(deps)
    await tick()
    push({ type: 'threads', node: 'child', threads: [parent, sub, subsub, meta('unrelated', 50)] })

    threads.archive('parent')
    expect(['parent', 'sub', 'subsub'].map((id) => threads.get(id)!.archivedAt !== null)).toEqual([true, true, true])
    expect(threads.archivedThreads.value.map((thread) => thread.id)).toEqual(['parent'])
    await vi.waitFor(() => expect(calls.filter(([method]) => method === 'thread.update')).toHaveLength(3))

    threads.unarchive('parent')
    expect(['parent', 'sub', 'subsub'].map((id) => threads.get(id)!.archivedAt)).toEqual([null, null, null])

    threads.remove('parent')
    expect(threads.threads.value.map((thread) => thread.id)).toEqual(['unrelated'])
    await vi.waitFor(() => expect(calls.filter(([method]) => method === 'thread.delete').map(([, params]) => params)).toEqual(
      [{ threadId: 'parent' }, { threadId: 'sub' }, { threadId: 'subsub' }],
    ))
  })
})

describe('a server that can say what has changed since', () => {
  /** Its channels by label, each opened anew */
  function connect(capabilities: string[] | null, data = new Map<string, unknown>()) {
    const { deps } = setUp(async () => [], data)
    const open: { label: string; sent: string[]; push: (data: unknown) => void; close: () => void }[] = []
    const server = deps.servers.get('server')!
    Object.assign(server, { info: capabilities && { capabilities } })
    deps.connections.channel = (async (_: string, label: string) => {
      let close!: () => void
      const channel = { onmessage: null as ((data: unknown) => void) | null, sent: [] as string[], closed: new Promise<void>((resolve) => (close = resolve)), send: async (text: string) => void channel.sent.push(text), close: () => close() }
      open.push({ label, sent: channel.sent, push: (data) => channel.onmessage!(data), close })
      return channel
    }) as never
    return { deps, open, server, data }
  }
  const news = (cursor: string, ...ids: string[]) => JSON.stringify({ messages: [{ type: 'threads', node: 'server', threads: ids.map((id) => meta(id, 100)) }], cursor })

  test('is told how far this got, and the first of it can come compressed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    try {
      const { deps, open } = connect(['threads-since'])
      const threads = await Threads.from(deps)
      await vi.waitFor(() => expect(open.map(({ label, sent }) => [label, ...sent])).toEqual([['threads-since', '{}']]))
      open[0]!.push(new Uint8Array(deflateSync(news('run:5', 'a', 'b'))))
      // Straight behind it, and not before it
      open[0]!.push(news('run:6', 'c'))
      await vi.waitFor(() => expect(threads.threads.value.map(({ id }) => id)).toEqual(['a', 'b', 'c']))
      open[0]!.close()
      await vi.waitFor(async () => {
        await vi.advanceTimersByTimeAsync(2_000)
        expect(open).toHaveLength(2)
      })
      expect(open[1]!.sent).toEqual(['{"cursor":"run:6"}'])
      expect(threads.quiet.value.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  test('is asked so from the start the next time the app opens; one that no longer can is asked for them all', async () => {
    const first = connect(['threads-since'])
    await Threads.from(first.deps)
    const { deps, open } = connect(null, first.data)
    const threads = await Threads.from(deps)
    await vi.waitFor(() => expect(open.map(({ label }) => label)).toEqual(['threads-since']))
    // An older version doesn't know the channel
    open[0]!.close()
    await vi.waitFor(() => expect(open.map(({ label }) => label)).toEqual(['threads-since', 'threads']))
    open[1]!.push(JSON.stringify({ type: 'threads', node: 'server', threads: [meta('a', 100)] }))
    expect(threads.get('a')).toBeDefined()
  })
})
