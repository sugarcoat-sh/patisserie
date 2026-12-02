import { expect, test } from 'vitest'
import type { Channel, ThreadMeta, ThreadsMessage } from '@patisserie/core'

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

const meta = { id: 't', cwd: '/workspace' } as ThreadMeta
const threads = { watch: () => () => {}, list: () => [] } as unknown as Threads

test('a child’s threads are passed on with the server folder the child works in', async () => {
  const feed = new ThreadFeed('me', threads, async (child) => (child === 'child' ? '/code/app' : undefined))
  const app = channel()
  feed.serve(app.channel)
  const child = channel()
  feed.attachChild(child.channel, 'child')
  child.channel.onmessage(JSON.stringify({ type: 'threads', node: 'child', threads: [meta] }))
  child.channel.onmessage(JSON.stringify({ type: 'thread', node: 'child', meta }))
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(app.sent.slice(1)).toEqual([
    { type: 'threads', node: 'child', threads: [meta], folder: '/code/app' },
    { type: 'thread', node: 'child', meta, folder: '/code/app' },
  ])

  // And to an app that subscribes later
  const later = channel()
  feed.serve(later.channel)
  expect(later.sent[1]).toEqual({ type: 'threads', node: 'child', threads: [meta], folder: '/code/app' })
  feed.stop()
})
