import { briefly, CHILD_THREADS_CHANNEL, type Channel, type ChildMessage, type MeshSync, type Peers, type Pubkey, type ThreadMeta, type ThreadsMessage, type ToChild } from '@patisserie/core'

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

/** Collects thread changes and sends the latest of each, a moment later */
function coalescing(send: (message: ThreadsMessage) => void) {
  const pending = new Map<string, ThreadsMessage>()
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    push(message: Extract<ThreadsMessage, { type: 'thread' }>) {
      pending.set(`${message.node}:${message.meta.id}`, message)
      timer ??= setTimeout(() => {
        timer = null
        const batch = [...pending.values()]
        pending.clear()
        for (const message of batch) send(message)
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
  private readonly outgoing = coalescing((message) => this.broadcast(message))
  private readonly unwatch: () => void

  /** `children`: what this server holds of its children's threads, when it spawns them */
  public constructor(me: Pubkey, threads: Threads, children?: ChildThreads) {
    this.me = me
    this.threads = threads
    this.children = children
    const unwatchOwn = threads.watch((meta) => this.outgoing.push({ type: 'thread', node: me, meta }))
    const unwatchDeletions = threads.watchDeletions((deleted) => this.deleted({ type: 'threads', node: me, threads: [], deleted: [deleted] }))
    const unwatchChildren = children?.watch((message) => (message.type === 'thread' ? this.outgoing.push(message) : this.deleted(message)))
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

  /** What's known of a child's threads */
  public childThreads(child: Pubkey): ThreadMeta[] {
    return this.children?.threadsOf(child) ?? []
  }

  public stop(): void {
    this.unwatch()
    this.outgoing.stop()
    for (const channel of this.subscribers) channel.close()
  }

  /** Threads deleted: said straight away, and nothing about them waiting to go out goes after */
  private deleted(message: Extract<ThreadsMessage, { type: 'threads' }>): void {
    for (const { id } of message.deleted ?? []) this.outgoing.drop(message.node, id)
    this.broadcast(message)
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
        const outgoing = coalescing(send)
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
