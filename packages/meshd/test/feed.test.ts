import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

import { describe, expect, test, vi } from 'vitest'
import type { Channel, DeletedThread, ThreadMeta, ThreadsMessage, ThreadsNews } from '@patisserie/core'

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

test('an app gets only as much of a long reply as the list shows, and what’s kept has it all', async () => {
  const store = new ChildLog(join(await mkdtemp(join(tmpdir(), 'feed-')), 'meshd.db'))
  const children = new ChildThreads({ store })
  const feed = new ThreadFeed('me', { ...threads, list: () => [{ ...meta, id: 'own', preview: 'x'.repeat(10_000) }] } as unknown as Threads, children)
  const app = channel()
  feed.serve(app.channel)
  const child = channel()
  children.attach(child.channel, 'child')
  child.channel.onmessage(JSON.stringify({ type: 'threads', node: 'child', threads: [{ ...meta, preview: 'y'.repeat(10_000) }] }))
  await vi.waitFor(() => expect(app.sent).toHaveLength(2), { timeout: 5_000 })
  const later = channel()
  feed.serve(later.channel)

  const previews = [...app.sent, ...later.sent].flatMap((message) => (message.type === 'thread' ? [message.meta] : message.threads)).map(({ preview }) => preview.length)
  expect(previews).toHaveLength(4)
  expect(Math.max(...previews)).toBeLessThan(500)
  // A thread that started it reports back with all of it
  expect(children.meta('t')!.preview).toHaveLength(10_000)
  feed.stop()
})

describe('an app that was following before', () => {
  const read = (data: unknown): ThreadsNews => JSON.parse(typeof data === 'string' ? data : inflateSync(data as Uint8Array).toString())
  /** Its channel, which says how far it got */
  const follow = (feed: ThreadFeed, cursor?: string) => {
    const news: ThreadsNews[] = []
    const { channel: made } = channel()
    Object.assign(made, { send: async (data: unknown) => void news.push(read(data)) })
    feed.serveSince(made)
    made.onmessage(JSON.stringify(cursor ? { cursor } : {}))
    return { news, close: () => made.close() }
  }
  function setUp() {
    const held = new Map<string, ThreadMeta>()
    const deleted: DeletedThread[] = []
    let [changed, gone] = [(_: ThreadMeta) => {}, (_: DeletedThread) => {}]
    const own = {
      watch: (listener: typeof changed) => (changed = listener, () => {}),
      watchDeletions: (listener: typeof gone) => (gone = listener, () => {}),
      list: () => [...held.values()], deleted: () => deleted,
    } as unknown as Threads
    return {
      own,
      set: (id: string, headSeq: number) => {
        const next = { id, headSeq, preview: 'x'.repeat(200) } as ThreadMeta
        held.set(id, next)
        changed(next)
      },
      delete: (id: string) => {
        held.delete(id)
        deleted.push({ id, deletedAt: 1 })
        gone(deleted.at(-1)!)
      },
    }
  }
  const ids = ({ messages }: ThreadsNews) => messages.flatMap((message) => (message.type === 'thread' ? [message.meta.id] : [...message.threads.map(({ id }) => id), ...(message.deleted ?? []).map(({ id }) => `-${id}`)]))

  test('gets only what changed since, deletions too; everything from a server that has restarted', async () => {
    const { own, set, delete: remove } = setUp()
    const feed = new ThreadFeed('me', own)
    for (let i = 0; i < 100; i++) set(`t${i}`, 1)
    const app = follow(feed)
    await vi.waitFor(() => expect(app.news.length).toBeGreaterThan(0))
    expect(ids(app.news[0]!)).toHaveLength(100)
    set('t1', 2)
    await vi.waitFor(() => expect(app.news.length).toBeGreaterThan(1), { timeout: 5_000 })
    const { cursor } = app.news.at(-1)!
    app.close()

    set('t7', 2)
    set('new', 1)
    remove('t9')
    const back = follow(feed, cursor)
    await vi.waitFor(() => expect(back.news.length).toBeGreaterThan(0))
    expect(ids(back.news[0]!).sort()).toEqual(['-t9', 'new', 't7'])
    // And then as things change
    set('t3', 2)
    await vi.waitFor(() => expect(back.news.flatMap(ids)).toContain('t3'), { timeout: 5_000 })

    const nothing = follow(feed, back.news.at(-1)!.cursor)
    await vi.waitFor(() => expect(nothing.news.length).toBeGreaterThan(0))
    expect(nothing.news[0]!.messages).toEqual([])
    feed.stop()

    const restarted = new ThreadFeed('me', own)
    const again = follow(restarted, cursor)
    await vi.waitFor(() => expect(again.news.length).toBeGreaterThan(0))
    expect(ids(again.news[0]!)).toContain('-t9')
    expect(ids(again.news[0]!)).toHaveLength(101)
    restarted.stop()
  })

  test('a deletion said while other changes wait to go out doesn’t pass them over', async () => {
    const { own, set, delete: remove } = setUp()
    const feed = new ThreadFeed('me', own)
    set('a', 1)
    set('b', 1)
    const app = follow(feed)
    await vi.waitFor(() => expect(app.news.length).toBeGreaterThan(0))
    await new Promise((resolve) => setTimeout(resolve, 300))
    const before = app.news.length
    set('a', 2)
    remove('b')
    await vi.waitFor(() => expect(app.news.length).toBe(before + 1))
    // The connection drops right then
    const cursor = app.news.findLast((news) => news.cursor)!.cursor
    app.close()
    const back = follow(feed, cursor)
    await vi.waitFor(() => expect(back.news.length).toBeGreaterThan(0))
    expect(ids(back.news[0]!).sort()).toEqual(['-b', 'a'])
    feed.stop()
  })
})
