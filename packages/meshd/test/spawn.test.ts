import { expect, test, vi } from 'vitest'
import type { MeshSync, NewThread } from '@patisserie/core'

import { Spawner, type ContainerRuntime, type SpawnerDeps } from '../src/spawn'

/*
 * `spawn.thread` asked for again, as the app's connection dropped before it was told: the thread has one
 * container, whether that's still starting or long up
 */

const request: NewThread = { threadId: 'abcdef12-0000', cwd: '/code/app', harness: 'claude', approval: 'auto', input: [{ type: 'text', text: 'hi' }] }

function server() {
  /** The containers started, each waiting to be let go */
  const runs: { node: string; done: () => void; fail: (error: Error) => void }[] = []
  const threads = new Map<string, string>()
  const deleted = new Set<string>()
  const runtime: ContainerRuntime = {
    run: ({ node }) => new Promise((done, fail) => runs.push({ node, done, fail })),
    stop: async () => {},
    list: async () => runs.map(({ node }) => ({ node, threadId: request.threadId, state: 'running' as const, folder: '/code/app' })),
  }
  const mesh = {
    view: { spawners: new Map([['me', { type: 'delegation', subject: 'me', role: 'spawner' }]]), nodes: new Map([['me', {}]]), targetsOf: () => [] },
    publish: async () => {},
    meshKeys: [],
  } as unknown as MeshSync
  const spawner = new Spawner({
    me: { pubkey: 'me', secret: new Uint8Array(32) }, config: { account: 'npub', relays: [], stun: [], tags: [], ssh: false }, mesh,
    credentials: { env: {}, secrets: [], files: [] }, runtime, harnesses: ['claude'],
    onspawned: (node: string, { threadId }: NewThread) => void threads.set(threadId, node),
    nodeOf: (threadId: string) => threads.get(threadId),
    wasDeleted: (threadId: string) => deleted.has(threadId),
  } as unknown as SpawnerDeps)
  return { spawner, runs, deleted }
}

test('a new thread asked for again gets the container it has, starting or started', async () => {
  const { spawner, runs } = server()
  const [first, again] = [spawner.startThread(request), spawner.startThread(request)]
  await vi.waitFor(() => expect(runs).toHaveLength(1))
  runs[0]!.done()
  expect((await again).node).toBe((await first).node)

  expect(await spawner.startThread(request)).toMatchObject({ node: (await first).node, threadId: request.threadId, folder: '/code/app' })
  expect(runs).toHaveLength(1)
})

test('one whose container couldn’t start can be asked for again, and one deleted since can’t', async () => {
  const { spawner, runs, deleted } = server()
  const failing = spawner.startThread(request)
  await vi.waitFor(() => expect(runs).toHaveLength(1))
  runs[0]!.fail(new Error('no space left on device'))
  await expect(failing).rejects.toThrow('no space left')

  const second = spawner.startThread(request)
  await vi.waitFor(() => expect(runs).toHaveLength(2))
  runs[1]!.done()
  await second

  deleted.add(request.threadId)
  await expect(spawner.startThread(request)).rejects.toThrow('deleted')
})
