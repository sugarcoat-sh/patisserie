import { describe, expect, test } from 'vitest'
import { computed, ref } from 'vue'
import type { ThreadMeta, ThreadsMessage } from '@patisserie/core'

import { Threads, type ThreadsDeps } from '../src/services/threads'

const meta = (id: string, updatedAt: number): ThreadMeta => ({
  id, title: id, cwd: '/work', updatedAt, headSeq: 1, activity: 'idle', preview: '',
}) as unknown as ThreadMeta

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

/** A connected server whose `threads` channel the test pushes messages down */
function setUp() {
  let close!: () => void
  const channel = {
    onmessage: null as ((data: string) => void) | null,
    closed: new Promise<void>((resolve) => (close = resolve)),
  }
  const opened: string[] = []
  const server = { id: 'server', name: 'Server', state: 'connected', capabilities: ['spawn'], info: null }
  const servers = ref([server])
  const deps = {
    storage: { get: async () => undefined, set: async () => {} },
    servers: { servers: computed(() => servers.value), workspaces: computed(() => servers.value), get: (id: string) => servers.value.find((entry) => entry.id === id) },
    connections: {
      channel: async (node: string, label: string) => {
        opened.push(`${node}/${label}`)
        return channel
      },
      rpc: async () => { throw new Error('no RPC expected') },
    },
  } as unknown as ThreadsDeps
  const push = (message: ThreadsMessage) => channel.onmessage!(JSON.stringify(message))
  return { deps, push, opened, close }
}

describe('Threads following a server', () => {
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

