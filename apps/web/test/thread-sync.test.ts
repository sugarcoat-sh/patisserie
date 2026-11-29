import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { computed, ref } from 'vue'
import type { ThreadMeta } from '@agint/core'

import { Threads, type ThreadsDeps } from '../src/services/threads'

const meta = (id: string, updatedAt: number): ThreadMeta => ({
  id, title: id, cwd: '/work', updatedAt, headSeq: 1, activity: 'idle', preview: '',
}) as unknown as ThreadMeta

/** A server hosting `hosted`, answering thread.list like meshd (updatedAt > updatedSince) */
function setUp() {
  const hosted: ThreadMeta[] = [meta('first', 100)]
  const asked: ({ updatedSince?: number })[] = []
  const rpc = {
    call: async (method: string, params: { updatedSince?: number }) => {
      if (method !== 'thread.list') throw new Error(method)
      asked.push(params)
      return hosted.filter((entry) => entry.updatedAt > (params.updatedSince ?? 0))
    },
  }
  const server = { id: 'server', name: 'Server', state: 'connected', capabilities: [], info: null }
  const deps = {
    storage: { get: async () => undefined, set: async () => {} },
    servers: { servers: computed(() => ref([server]).value) },
    connections: { rpc: async () => rpc },
  } as unknown as ThreadsDeps
  return { hosted, asked, deps }
}

describe('Threads keeping up with a connected server', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  test('picks up a thread started elsewhere without reconnecting, asking only for changes', async () => {
    const { hosted, asked, deps } = setUp()
    const threads = await Threads.from(deps)
    await vi.advanceTimersByTimeAsync(0)
    expect(threads.threads.value.map((thread) => thread.id)).toEqual(['first'])
    expect(asked[0]).toEqual({})

    hosted.push(meta('second', 200))
    await vi.advanceTimersByTimeAsync(10_000)
    expect(threads.threads.value.map((thread) => thread.id).sort()).toEqual(['first', 'second'])
    expect(asked.at(-1)).toEqual({ updatedSince: 100 })
  })
})
