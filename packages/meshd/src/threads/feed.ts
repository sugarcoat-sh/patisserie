import { CHILD_THREADS_CHANNEL, type Channel, type Peers, type Pubkey, type ThreadMeta, type ThreadsMessage } from '@patisserie/core'

import { sleep } from '../platform'
import type { Threads } from './threads'

/*
 * The thread list, pushed (see THREADS_CHANNEL in core). A node streams its own threads; an
 * orchestrator also streams its children's, which each child reports up to it (reportToParent), so a
 * client keeps one channel per server and hears about every thread under it.
 */

/** A thread's summary changes with every event of a turn: send at most this often per thread */
const COALESCE_MS = 150

/** Collects thread changes and sends the latest of each, a moment later */
function coalescing(send: (message: ThreadsMessage) => void) {
  const pending = new Map<string, ThreadsMessage>()
  let timer: ReturnType<typeof setTimeout> | null = null
  return {
    push(node: Pubkey, meta: ThreadMeta) {
      pending.set(`${node}:${meta.id}`, { type: 'thread', node, meta })
      timer ??= setTimeout(() => {
        timer = null
        const batch = [...pending.values()]
        pending.clear()
        for (const message of batch) send(message)
      }, COALESCE_MS)
    },
    stop() {
      if (timer) clearTimeout(timer)
      pending.clear()
    },
  }
}

export class ThreadFeed {
  private readonly me: Pubkey
  private readonly threads: Threads
  private readonly subscribers = new Set<Channel>()
  /** Each child's threads, as it last reported them; kept when it stops, as its threads still exist */
  private readonly children = new Map<Pubkey, Map<string, ThreadMeta>>()
  /** The folder on this server each child works in, once known */
  private readonly folders = new Map<Pubkey, string>()
  private readonly folderOf: (child: Pubkey) => Promise<string | undefined>
  private readonly outgoing = coalescing((message) => this.broadcast(message))
  private readonly unwatch: () => void

  /** `folderOf`: the folder on this server a child of ours works in (its threads see it as /workspace) */
  public constructor(me: Pubkey, threads: Threads, folderOf: (child: Pubkey) => Promise<string | undefined> = async () => undefined) {
    this.me = me
    this.threads = threads
    this.folderOf = folderOf
    this.unwatch = threads.watch((meta) => this.outgoing.push(me, meta))
  }

  /** A subscriber's `threads` channel: everything now, then changes until it closes */
  public serve(channel: Channel): void {
    void channel.send(JSON.stringify({ type: 'threads', node: this.me, threads: this.threads.list() } satisfies ThreadsMessage))
    for (const [node, threads] of this.children) {
      void channel.send(JSON.stringify({ type: 'threads', node, threads: [...threads.values()], ...this.folderFor(node) } satisfies ThreadsMessage))
    }
    this.subscribers.add(channel)
    void channel.closed.then(() => this.subscribers.delete(channel))
  }

  /** A child's `child-threads` channel: what it reports is about its own threads, whatever it claims */
  public attachChild(channel: Channel, child: Pubkey): void {
    // Its folder first (asked once), so everything passed on says where it is; in the order it came
    const known = this.folders.has(child)
      ? Promise.resolve()
      : this.folderOf(child).then((folder) => void (folder && this.folders.set(child, folder)), () => {})
    channel.onmessage = (data) => void known.then(() => {
      const message = JSON.parse(String(data)) as ThreadsMessage
      if (message.type === 'threads') {
        this.children.set(child, new Map(message.threads.map((meta) => [meta.id, meta])))
        this.broadcast({ type: 'threads', node: child, threads: message.threads, ...this.folderFor(child) })
      } else if (message.type === 'thread') {
        let threads = this.children.get(child)
        if (!threads) this.children.set(child, (threads = new Map()))
        threads.set(message.meta.id, message.meta)
        this.broadcast({ type: 'thread', node: child, meta: message.meta, ...this.folderFor(child) })
      }
    })
  }

  private folderFor(child: Pubkey): { folder?: string } {
    const folder = this.folders.get(child)
    return folder ? { folder } : {}
  }

  /** What a child last reported of its threads */
  public childThreads(child: Pubkey): ThreadMeta[] {
    return [...this.children.get(child)?.values() ?? []]
  }

  public stop(): void {
    this.unwatch()
    this.outgoing.stop()
    for (const channel of this.subscribers) channel.close()
  }

  private broadcast(message: ThreadsMessage): void {
    const data = JSON.stringify(message)
    for (const channel of this.subscribers) void channel.send(data)
  }
}

const RETRY_FIRST_MS = 1_000
const RETRY_MAX_MS = 30_000

/**
 * A spawned child's half: keep a channel open to the parent and report this node's threads on it,
 * all of them each time it (re)opens, then each change. If the parent goes away, connect again
 */
export function reportToParent({ me, parent, peers, threads }: { me: Pubkey; parent: Pubkey; peers: Peers; threads: Threads }): () => void {
  let stopped = false
  let current: Channel | null = null

  void (async () => {
    let wait = RETRY_FIRST_MS
    while (!stopped) {
      try {
        const channel = await peers.open(parent, CHILD_THREADS_CHANNEL)
        if (stopped) return channel.close()
        current = channel
        const outgoing = coalescing((message) => void channel.send(JSON.stringify(message)))
        const unwatch = threads.watch((meta) => outgoing.push(me, meta))
        await channel.send(JSON.stringify({ type: 'threads', node: me, threads: threads.list() } satisfies ThreadsMessage))
        wait = RETRY_FIRST_MS
        await channel.closed
        unwatch()
        outgoing.stop()
        current = null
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
