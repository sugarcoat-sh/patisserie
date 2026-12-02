import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test, vi } from 'vitest'
import type { Channel, ThreadMeta, ThreadsMessage } from '@patisserie/core'

import { ChildLog, ChildThreads } from '../src/threads/children'
import { ThreadFeed } from '../src/threads/feed'
import type { Threads } from '../src/threads/threads'

const channel = () => {
  const sent: ThreadsMessage[] = []
  let close!: () => void
  const made = {
    label: 'x', onmessage: null as ((data: string) => void) | null,
    closed: new Promise<void>((resolve) => (close = resolve)),
    send: async (data: string) => void sent.push(JSON.parse(data)),
    close: () => close(),
  }
  return { channel: made as unknown as Channel & { onmessage: (data: string) => void }, sent }
}

const meta = { id: 't', cwd: '/workspace', headSeq: 1 } as ThreadMeta
const threads = { watch: () => () => {}, watchDeletions: () => () => {}, list: () => [], deleted: () => [] } as unknown as Threads

test('a child’s threads are passed on with the server folder the child works in', async () => {
  const store = new ChildLog(join(await mkdtemp(join(tmpdir(), 'feed-')), 'meshd.db'))
  const children = new ChildThreads({ store, folderOf: async (child) => (child === 'child' ? '/code/app' : undefined) })
  const feed = new ThreadFeed('me', threads, children)
  const app = channel()
  feed.serve(app.channel)
  const child = channel()
  children.attach(child.channel, 'child')
  child.channel.onmessage(JSON.stringify({ type: 'threads', node: 'child', threads: [meta] }))
  // Changes go out a moment later, the latest of each (waited for: a loaded machine takes longer)
  await vi.waitFor(() => expect(app.sent.slice(1)).toEqual([{ type: 'thread', node: 'child', meta, folder: '/code/app' }]), { timeout: 5_000 })

  // And to an app that subscribes later
  const later = channel()
  feed.serve(later.channel)
  expect(later.sent[1]).toEqual({ type: 'threads', node: 'child', threads: [meta], folder: '/code/app' })
  feed.stop()
})
