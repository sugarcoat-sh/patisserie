import { deflate } from 'node:zlib'
import { promisify } from 'node:util'

import { briefly, CHILD_THREADS_CHANNEL, type Channel, type ChildMessage, type MeshSync, type Peers, type Pubkey, type ThreadMeta, type ThreadsMessage, type ThreadsNews, type ThreadsSince, type ToChild } from '@patisserie/core'

import { sleep } from '../platform'
import type { ChildThreads } from './children'
import type { Threads } from './threads'

/*
 * The thread list, pushed (see THREADS_CHANNEL in core). A node streams its own threads; an
 * orchestrator also streams its children's, as it holds them (ChildThreads: every child reports its
 * threads up to it, see reportToParent), so a client keeps one channel per server and hears about
 * every thread under it, whether or not the container it runs in is up.
 */

/** A thread's summary changes with every event of a turn: send at most this often per thread */
const COALESCE_MS = 150

/** News smaller than this goes as it is: packing it saves nothing worth the wait */
const PACK_FROM = 4 * 1024
const pack = promisify(deflate)

/** Collects thread changes and sends the latest of each, a moment later */
function coalescing(send: (messages: ThreadsMessage[]) => void) {
  const pending = new Map<string, ThreadsMessage>()
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    push(message: Extract<ThreadsMessage, { type: 'thread' }>) {
      pending.set(`${message.node}:${message.meta.id}`, message)
      timer ??= setTimeout(() => {
        timer = null
        const batch = [...pending.values()]
        pending.clear()
        if (batch.length) send(batch)
      }, COALESCE_MS)
    },
    /** A thread deleted: what was waiting to go out about it doesn't */
    drop(node: Pubkey, threadId: string) {
      pending.delete(`${node}:${threadId}`)
    },
    stop() {
      if (timer) clearTimeout(timer)
      pending.clear()
    },
  }
}

/** What's said of threads, as an app needs it (a parent hears of its children's in full) */
const brief = (message: ThreadsMessage): ThreadsMessage =>
  (message.type === 'thread' ? { ...message, meta: briefly(message.meta) } : { ...message, threads: message.threads.map(briefly) })

export class ThreadFeed {
  private readonly me: Pubkey
  private readonly threads: Threads
  private readonly children?: ChildThreads
  private readonly subscribers = new Set<Channel>()
  /** Those that say how far they got (`serveSince`). `held`: news for one that's still being sent what came before */
  private readonly following = new Set<{ channel: Channel; held: ThreadsNews[] | null }>()
  private readonly outgoing = coalescing((messages) => this.changes(messages))
  /** Every change to a thread has a number, higher each time, good for as long as this runs (`run`) */
  private readonly run = crypto.randomUUID().slice(0, 8)
  private latest = 0
  /** Each thread's latest change, by node and id */
  private readonly changedAt = new Map<string, number>()
  private readonly deletions: { at: number; message: Extract<ThreadsMessage, { type: 'threads' }> }[] = []
  private readonly unwatch: () => void

  /** `children`: what this server holds of its children's threads, when it spawns them */
  public constructor(me: Pubkey, threads: Threads, children?: ChildThreads) {
    this.me = me
    this.threads = threads
    this.children = children
    const unwatchOwn = threads.watch((meta) => this.changed({ type: 'thread', node: me, meta }))
    const unwatchDeletions = threads.watchDeletions((deleted) => this.deleted({ type: 'threads', node: me, threads: [], deleted: [deleted] }))
    const unwatchChildren = children?.watch((message) => (message.type === 'thread' ? this.changed(message) : this.deleted(message)))
    this.unwatch = () => {
      unwatchOwn()
      unwatchDeletions()
      unwatchChildren?.()
    }
  }

  /** A subscriber's `threads` channel: everything now, then changes until it closes */
  public serve(channel: Channel): void {
    const deleted = this.threads.deleted()
    void channel.send(JSON.stringify({ type: 'threads', node: this.me, threads: this.threads.list().map(briefly), ...(deleted.length ? { deleted } : {}) } satisfies ThreadsMessage)).catch(() => {})
    for (const message of this.children?.list() ?? []) void channel.send(JSON.stringify(brief(message))).catch(() => {})
    this.subscribers.add(channel)
    void channel.closed.then(() => this.subscribers.delete(channel))
  }

  /** The same for one that says how far it got before (see THREADS_SINCE_CHANNEL): only what has changed since */
  public serveSince(channel: Channel): void {
    channel.onmessage = (data) => {
      channel.onmessage = null
      const { cursor } = JSON.parse(String(data)) as ThreadsSince
      const follower = { channel, held: [] as ThreadsNews[] | null }
      // Read and joined in one step, so no change slips between them; what comes while it's packed goes after it
      const news = JSON.stringify(this.since(cursor))
      this.following.add(follower)
      void channel.closed.then(() => this.following.delete(follower))
      void (async () => {
        await channel.send(news.length < PACK_FROM ? news : await pack(news))
        const held = follower.held ?? []
        follower.held = null
        for (const message of held) void channel.send(JSON.stringify(message)).catch(() => {})
      })().catch(() => channel.close())
    }
  }

  /** What has changed since `cursor`: everything, when it isn't from this run */
  private since(cursor: string | undefined): ThreadsNews {
    const [run, at] = (cursor ?? '').split(':')
    const from = run === this.run ? Number(at) : NaN
    const now = this.cursor()
    const all: ThreadsMessage[] = [{ type: 'threads', node: this.me, threads: this.threads.list(), deleted: this.threads.deleted() }, ...this.children?.list() ?? []]
    if (!(from <= this.latest)) return { messages: all.map(brief), cursor: now }
    const messages = all.flatMap((message) => {
      if (message.type !== 'threads') return []
      const threads = message.threads.filter(({ id }) => (this.changedAt.get(`${message.node}:${id}`) ?? 0) > from)
      const { deleted: _, ...rest } = message
      return threads.length ? [brief({ ...rest, threads })] : []
    })
    return { messages: [...messages, ...this.deletions.filter(({ at }) => at > from).map(({ message }) => message)], cursor: now }
  }

  private cursor(): string {
    return `${this.run}:${this.latest}`
  }

  private changed(message: Extract<ThreadsMessage, { type: 'thread' }>): void {
    this.changedAt.set(`${message.node}:${message.meta.id}`, ++this.latest)
    this.outgoing.push(message)
  }

  /** What's known of a child's threads */
  public childThreads(child: Pubkey): ThreadMeta[] {
    return this.children?.threadsOf(child) ?? []
  }

  public stop(): void {
    this.unwatch()
    this.outgoing.stop()
    for (const channel of this.subscribers) channel.close()
    for (const { channel } of this.following) channel.close()
  }

  /** Threads deleted: said straight away, and nothing about them waiting to go out goes after */
  private deleted(message: Extract<ThreadsMessage, { type: 'threads' }>): void {
    for (const { id } of message.deleted ?? []) {
      this.outgoing.drop(message.node, id)
      this.changedAt.delete(`${message.node}:${id}`)
    }
    this.deletions.push({ at: ++this.latest, message })
    this.broadcast(message)
    // No cursor: other threads' changes may still be waiting to go out
    this.tell({ messages: [message] })
  }

  /** The latest of every change there was, so whoever gets them is up to date */
  private changes(messages: ThreadsMessage[]): void {
    for (const message of messages) this.broadcast(message)
    if (this.following.size) this.tell({ messages: messages.map(brief), cursor: this.cursor() })
  }

  private tell(news: ThreadsNews): void {
    if (!this.following.size) return
    const data = JSON.stringify(news)
    for (const { channel, held } of this.following) {
      if (held) held.push(news)
      else void channel.send(data).catch(() => {})
    }
  }

  private broadcast(message: ThreadsMessage): void {
    if (!this.subscribers.size) return
    const data = JSON.stringify(brief(message))
    for (const channel of this.subscribers) void channel.send(data).catch(() => {})
  }
}

const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000

/**
 * A spawned child's half: keep a channel open to the parent and report this node's threads on it,
 * all of them each time it (re)opens, then each change. A parent that keeps them asks for their
 * events too (`sync`): what it's missing, then everything as it happens. If the parent goes away,
 * connect again
 */
export function reportToParent({ me, parent, peers, threads, mesh }: { mesh?: MeshSync; me: Pubkey; parent: Pubkey; peers: Peers; threads: Threads }): () => void {
  let stopped = false
  let current: Channel | null = null

  void (async () => {
    let wait = RETRY_FIRST_MS
    while (!stopped) {
      try {
        const channel = await peers.open(parent, CHILD_THREADS_CHANNEL)
        if (stopped) return channel.close()
        current = channel
        const send = (message: ChildMessage) => void channel.send(JSON.stringify(message)).catch(() => {})
        const outgoing = coalescing((messages) => messages.forEach(send))
        const unwatch = threads.watch((meta) => outgoing.push({ type: 'thread', node: me, meta }))
        let unfollow = () => {}
        try {
          await channel.send(JSON.stringify({ type: 'threads', node: me, threads: threads.list(), ...(mesh ? { mesh: true } : {}) } satisfies ChildMessage))
          // After the list, so the parent knows every thread before it hears their events
          channel.onmessage = (data) => {
            const message = JSON.parse(String(data)) as ToChild
            if (message.type === 'mesh') return mesh?.fromParent(message.events)
            if (message.type !== 'sync') return
            unfollow()
            unfollow = threads.follow(message.heads, send)
            send({ type: 'synced' })
          }
          wait = RETRY_FIRST_MS
          await channel.closed
        } finally {
          mesh?.waitForParent()
          unwatch()
          unfollow()
          outgoing.stop()
          current = null
        }
      } catch {
        // Not reachable yet (it may be starting, or restarting): try again in a while
      }
      if (!stopped) await sleep(wait)
      wait = Math.min(wait * 2, RETRY_MAX_MS)
    }
  })()

  return () => {
    stopped = true
    current?.close()
  }
}
