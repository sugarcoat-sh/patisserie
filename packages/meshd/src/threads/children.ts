import { createRequire } from 'node:module'
import type { DatabaseSync, StatementSync } from 'node:sqlite'

import {
  summarize,
  type Channel, type ChildMessage, type Envelope, type Item, type NewThread, type Pubkey, type StreamMessage, type Subscribe,
  type ThreadMeta, type ThreadsMessage, type ToChild,
} from '@patisserie/core'

import { applyDelta, titleFrom } from './threads'

/*
 * What a server holds of its children's threads (one container each, usually), so it can answer for
 * them: a client asks the server for a thread's place in the list, its history and its live stream,
 * and never the child, which may be asleep, starting, or just out of reach.
 *
 * A thread is here from the moment its container is spawned. Its child then keeps it current over the
 * `child-threads` channel: every summary, and every event (see `ChildMessage` in core), kept on disk,
 * so it outlasts the child going to sleep and this server restarting. An archive (or unarchive) is
 * kept here too, and stands until the child has taken it: the child hears of it when it's next up.
 */

/** One child thread as held here */
type Held = {
  node: Pubkey
  meta: ThreadMeta
  /** The last event kept */
  head: number
  /** Archived (true) or unarchived (false) by a user, until the child takes it */
  archived?: boolean
  /** Who: the child is told on their behalf */
  archivedBy?: Pubkey
  /** Items still streaming, while the child says so */
  inProgress: Map<string, Item>
  subscribers: Set<Channel>
}

/** Children as held here */
type Child = { folder?: string; mirrored: boolean }

/** Durable: child threads, their events, and what's known of each child. Beside the node's own threads */
export class ChildLog {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  public constructor(path: string) {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS child_nodes (
        node TEXT PRIMARY KEY,
        folder TEXT,
        mirrored INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS child_threads (
        id TEXT PRIMARY KEY,
        node TEXT NOT NULL,
        meta TEXT NOT NULL,
        archived INTEGER,
        archived_by TEXT
      );
      CREATE TABLE IF NOT EXISTS child_events (
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (thread_id, seq)
      );
    `)
  }

  public nodes(): (Child & { node: Pubkey })[] {
    return this.rows<{ node: string; folder: string | null; mirrored: number }>('SELECT node, folder, mirrored FROM child_nodes')
      .map(({ node, folder, mirrored }) => ({ node, mirrored: mirrored === 1, ...(folder ? { folder } : {}) }))
  }

  public saveNode(node: Pubkey, { folder, mirrored }: Child): void {
    this.query('INSERT INTO child_nodes (node, folder, mirrored) VALUES (?, ?, ?) ON CONFLICT (node) DO UPDATE SET folder = excluded.folder, mirrored = excluded.mirrored')
      .run(node, folder ?? null, mirrored ? 1 : 0)
  }

  public threads(): Omit<Held, 'inProgress' | 'subscribers'>[] {
    const heads = new Map(this.rows<{ thread_id: string; head: number }>('SELECT thread_id, MAX(seq) AS head FROM child_events GROUP BY thread_id')
      .map(({ thread_id, head }) => [thread_id, head]))
    return this.rows<{ id: string; node: string; meta: string; archived: number | null; archived_by: string | null }>('SELECT id, node, meta, archived, archived_by FROM child_threads')
      .map(({ id, node, meta, archived, archived_by }) => ({
        node,
        meta: JSON.parse(meta) as ThreadMeta,
        head: heads.get(id) ?? 0,
        ...(archived === null ? {} : { archived: archived === 1 }),
        ...(archived_by ? { archivedBy: archived_by } : {}),
      }))
  }

  public saveThread({ node, meta, archived, archivedBy }: Pick<Held, 'node' | 'meta' | 'archived' | 'archivedBy'>): void {
    this.query(`INSERT INTO child_threads (id, node, meta, archived, archived_by) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET node = excluded.node, meta = excluded.meta, archived = excluded.archived, archived_by = excluded.archived_by`)
      .run(meta.id, node, JSON.stringify(meta), archived === undefined ? null : archived ? 1 : 0, archivedBy ?? null)
  }

  public append(event: Envelope): void {
    this.query('INSERT OR IGNORE INTO child_events (thread_id, seq, body) VALUES (?, ?, ?)').run(event.threadId, event.seq, JSON.stringify(event))
  }

  public since(threadId: string, seq: number): Envelope[] {
    return this.rows<{ body: string }>('SELECT body FROM child_events WHERE thread_id = ? AND seq > ? ORDER BY seq', threadId, seq)
      .map(({ body }) => JSON.parse(body) as Envelope)
  }

  /** A child gone for good, with everything of its threads */
  public forget(node: Pubkey, threadIds: string[]): void {
    for (const threadId of threadIds) this.query('DELETE FROM child_events WHERE thread_id = ?').run(threadId)
    this.query('DELETE FROM child_threads WHERE node = ?').run(node)
    this.query('DELETE FROM child_nodes WHERE node = ?').run(node)
  }

  private query(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)))
    return statement
  }

  private rows<T>(sql: string, ...params: (string | number)[]): T[] {
    return this.query(sql).all(...params) as T[]
  }
}

export type ChildThreadsDeps = {
  store: ChildLog
  /** The folder on this server a child works in (its threads see it as /workspace), when not told at spawn */
  folderOf?: (child: Pubkey) => Promise<string | undefined>
  /**
   * Tell a child, on `by`'s behalf, that a thread of its is archived (or not); its summary after.
   * Only while the child is connected: one that's asleep hears when it's next up
   */
  archive?: (child: Pubkey, by: Pubkey, threadId: string, archived: boolean) => Promise<ThreadMeta>
  warn?: (message: string) => void
}

export class ChildThreads {
  private readonly deps: ChildThreadsDeps
  private readonly threads = new Map<string, Held>()
  private readonly children = new Map<Pubkey, Child>()
  /** Each child's `child-threads` channel, while it's open */
  private readonly attached = new Map<Pubkey, Channel>()
  /** Archives on their way to a child */
  private readonly delivering = new Set<string>()
  private readonly watchers = new Set<(message: ThreadsMessage) => void>()

  public constructor(deps: ChildThreadsDeps) {
    this.deps = deps
    for (const { node, ...child } of deps.store.nodes()) this.children.set(node, child)
    for (const held of deps.store.threads()) this.threads.set(held.meta.id, { ...held, inProgress: new Map(), subscribers: new Set() })
  }

  /** Every child's threads, one message per child: what a client following the list starts with */
  public list(): ThreadsMessage[] {
    const byNode = new Map<Pubkey, ThreadMeta[]>()
    for (const held of this.threads.values()) byNode.set(held.node, [...byNode.get(held.node) ?? [], this.view(held)])
    return [...byNode].map(([node, threads]) => ({ type: 'threads', node, threads, ...this.folderOf(node) }))
  }

  /** Called with every change to a child thread, as the message a client following the list gets; returns a stop */
  public watch(listener: (message: ThreadsMessage) => void): () => void {
    this.watchers.add(listener)
    return () => void this.watchers.delete(listener)
  }

  /** The child a thread runs on, if it's one of ours */
  public nodeOf(threadId: string): Pubkey | undefined {
    return this.threads.get(threadId)?.node
  }

  /** A thread's summary, as clients see it (with any archive the child hasn't taken yet) */
  public meta(threadId: string): ThreadMeta | undefined {
    const held = this.threads.get(threadId)
    return held && this.view(held)
  }

  /** A child's threads, as clients see them */
  public threadsOf(node: Pubkey): ThreadMeta[] {
    return [...this.threads.values()].filter((held) => held.node === node).map((held) => this.view(held))
  }

  /** Whether a child sends us its threads' events, so we can answer for them ourselves */
  public mirrored(node: Pubkey): boolean {
    return this.children.get(node)?.mirrored ?? false
  }

  /**
   * A container was started for a thread: list it now, as it will be, so every client hears of it
   * whether or not the child ever reports in. `cwd` is the folder as the child sees it, `folder` the server's
   */
  public spawned(node: Pubkey, request: NewThread, folder: string): void {
    this.child(node, { folder })
    if (this.threads.has(request.threadId)) return
    const now = Date.now()
    const meta: ThreadMeta = {
      id: request.threadId, title: titleFrom(request.input), titleSource: 'prompt', cwd: request.cwd, harness: request.harness,
      model: request.model, effort: request.effort, approval: request.approval, node, createdAt: now, updatedAt: now,
      headSeq: 0, activity: 'starting', preview: '', archived: false, ...(request.parent ? { parent: request.parent } : {}),
    }
    this.take(node, meta)
  }

  /** A child's `child-threads` channel: ask it for what we don't have, then keep what it says */
  public attach(channel: Channel, child: Pubkey): void {
    this.attached.get(child)?.close()
    this.attached.set(child, channel)
    void channel.closed.then(() => {
      if (this.attached.get(child) === channel) this.attached.delete(child)
    })
    // Its folder first (asked once), so everything passed on says where it is; in the order it came
    const known = this.children.get(child)?.folder || !this.deps.folderOf
      ? Promise.resolve()
      : this.deps.folderOf(child).then((folder) => void (folder && this.child(child, { folder })), () => {})
    channel.onmessage = (data) => void known.then(() => this.receive(child, JSON.parse(String(data)) as ChildMessage))
    const heads: Record<string, number> = {}
    for (const held of this.threads.values()) if (held.node === child && held.head > 0) heads[held.meta.id] = held.head
    void channel.send(JSON.stringify({ type: 'sync', heads } satisfies ToChild)).catch(() => {})
  }

  /**
   * Serve an `events:<threadId>` channel for a child's thread, from what's kept here: replay from the
   * seq the subscriber sends, then stream what the child sends on
   */
  public subscribe(threadId: string, channel: Channel): void {
    const held = this.threads.get(threadId)
    if (!held) return channel.close()
    channel.onmessage = (data) => {
      const { sinceSeq } = JSON.parse(String(data)) as Subscribe
      for (const event of this.deps.store.since(threadId, sinceSeq)) void channel.send(JSON.stringify(event)).catch(() => {})
      void channel.send(JSON.stringify({ type: 'snapshot', items: [...held.inProgress.values()], activity: held.meta.activity } satisfies StreamMessage)).catch(() => {})
      held.subscribers.add(channel)
    }
    void channel.closed.then(() => held.subscribers.delete(channel))
  }

  /**
   * Archive (or unarchive) a child's thread for every client, now: kept here until the child takes it,
   * which it's told on `by`'s behalf as soon as it's connected
   */
  public archive(threadId: string, archived: boolean, by: Pubkey): ThreadMeta | undefined {
    const held = this.threads.get(threadId)
    if (!held) return undefined
    held.archived = archived
    held.archivedBy = by
    // Already so on the child, with nothing on its way to change that: nothing to hold
    if (held.meta.archived === archived && !this.delivering.has(threadId)) this.settled(held)
    this.deps.store.saveThread(held)
    this.changed(held)
    this.deliver(held)
    return this.view(held)
  }

  /** A summary a child sent back (from a call passed on to it): kept like one it reported */
  public report(node: Pubkey, meta: ThreadMeta): ThreadMeta | undefined {
    this.take(node, meta)
    return this.meta(meta.id)
  }

  /** A child removed for good: its threads go with it */
  public forget(node: Pubkey): void {
    const ids = [...this.threads.values()].filter((held) => held.node === node).map((held) => held.meta.id)
    for (const threadId of ids) {
      for (const channel of this.threads.get(threadId)!.subscribers) channel.close()
      this.threads.delete(threadId)
    }
    this.children.delete(node)
    this.attached.get(node)?.close()
    this.deps.store.forget(node, ids)
  }

  public stop(): void {
    for (const channel of this.attached.values()) channel.close()
    for (const held of this.threads.values()) for (const channel of held.subscribers) channel.close()
  }

  private receive(child: Pubkey, message: ChildMessage): void {
    switch (message.type) {
      case 'threads':
        for (const meta of message.threads) this.take(child, meta)
        // Anything archived here while it was away, it hears now
        for (const held of this.threads.values()) if (held.node === child) this.deliver(held)
        break
      case 'thread':
        this.take(child, message.meta)
        break
      case 'event':
        this.append(child, message.event)
        break
      case 'live': {
        const held = this.owned(child, message.threadId)
        if (!held) return
        if (message.event.type === 'item.delta') applyDelta(held.inProgress.get(message.event.itemId), message.event)
        this.broadcast(held, message.event)
        break
      }
      case 'snapshot': {
        const held = this.owned(child, message.threadId)
        if (!held) return
        held.inProgress = new Map(message.items.map((item) => [item.id, item]))
        this.broadcast(held, { type: 'snapshot', items: message.items, activity: message.activity })
        break
      }
      case 'synced':
        if (!this.mirrored(child)) this.child(child, { mirrored: true })
        break
    }
  }

  /** A child's thread: its own, or one new to us. Never another child's */
  private owned(child: Pubkey, threadId: string): Held | undefined {
    const held = this.threads.get(threadId)
    return held?.node === child ? held : undefined
  }

  /** A summary from the child: newer than ours replaces it */
  private take(child: Pubkey, meta: ThreadMeta): void {
    const held = this.threads.get(meta.id)
    if (held && held.node !== child) return
    if (held && meta.headSeq < held.meta.headSeq) return
    const next: Held = held ?? { node: child, meta, head: 0, inProgress: new Map(), subscribers: new Set() }
    next.meta = meta
    // The child has it as it was left here: nothing to hold any more. Unless an archive is still on its
    // way to it, which may yet undo that: then that settles it (see `deliver`)
    if (meta.archived === next.archived && !this.delivering.has(meta.id)) this.settled(next)
    this.threads.set(meta.id, next)
    this.deps.store.saveThread(next)
    this.changed(next)
  }

  private append(child: Pubkey, event: Envelope): void {
    let held = this.owned(child, event.threadId)
    if (!held) {
      // A thread new since the child last reported: its first event says what it is
      if (this.threads.has(event.threadId) || event.type !== 'thread.created') return
      this.take(child, summarize(event.thread, event))
      held = this.owned(child, event.threadId)!
    }
    if (event.seq <= held.head) return
    this.deps.store.append(event)
    held.head = event.seq
    if (event.type === 'item.started') held.inProgress.set(event.item.id, structuredClone(event.item))
    if (event.type === 'item.completed') held.inProgress.delete(event.item.id)
    // The summary follows the events, between the child's own reports of it (which also carry what it's doing now)
    if (event.seq > held.meta.headSeq) this.take(child, summarize(held.meta, event))
    this.broadcast(held, event)
  }

  /** Tell a connected child about an archive it doesn't have yet */
  private deliver(held: Held): void {
    const { node, meta: { id } } = held
    const archived = held.archived
    if (archived === undefined || !held.archivedBy || !this.attached.has(node) || !this.deps.archive || this.delivering.has(id)) return
    this.delivering.add(id)
    this.deps.archive(node, held.archivedBy, id, archived)
      .then((meta) => this.take(node, meta))
      .catch((error: unknown) => this.deps.warn?.(`Couldn’t pass an archive on to thread ${id}’s container yet: ${error instanceof Error ? error.message : error}`))
      .finally(() => {
        this.delivering.delete(id)
        const now = this.threads.get(id)
        if (!now || now.archived === undefined) return
        // Taken: done
        if (now.archived === now.meta.archived) {
          this.settled(now)
          return this.deps.store.saveThread(now)
        }
        // Changed again meanwhile: that goes next. Otherwise it didn't take, and the child hears when it's next back
        if (now.archived !== archived) this.deliver(now)
      })
  }

  private settled(held: Held): void {
    held.archived = undefined
    held.archivedBy = undefined
  }

  private view(held: Held): ThreadMeta {
    return held.archived === undefined || held.archived === held.meta.archived ? held.meta : { ...held.meta, archived: held.archived }
  }

  private folderOf(node: Pubkey): { folder?: string } {
    const folder = this.children.get(node)?.folder
    return folder ? { folder } : {}
  }

  private child(node: Pubkey, changes: Partial<Child>): void {
    const child = { mirrored: false, ...this.children.get(node), ...changes }
    this.children.set(node, child)
    this.deps.store.saveNode(node, child)
  }

  private changed(held: Held): void {
    const message: ThreadsMessage = { type: 'thread', node: held.node, meta: this.view(held), ...this.folderOf(held.node) }
    for (const watcher of this.watchers) watcher(message)
  }

  private broadcast(held: Held, message: StreamMessage): void {
    const data = JSON.stringify(message)
    for (const channel of held.subscribers) void channel.send(data).catch(() => {})
  }
}
