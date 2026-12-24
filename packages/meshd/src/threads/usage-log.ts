import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'

import { turnUsage, type Envelope, type ThreadMeta, type TurnUsage, type UsageNews, type UsageTurns } from '@patisserie/core'

import { openDatabase } from './database'

/*
 * What every finished turn of the threads this node answers for used (its own and its children's), so
 * every device shows the same usage however much of each thread it has seen (`usage.turns`).
 *
 * A turn is recorded as it ends, from its events, and kept when its thread is deleted: what was spent
 * stays spent. Threads from before this was kept are recorded from their history once, in the
 * background; anyone asking meanwhile waits for it.
 */

/** A thread's history, for recording what it used so far */
export type ThreadHistory = { meta: ThreadMeta; events: () => Envelope[] }

export class UsageLog {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()
  private backfilling: Promise<void> = Promise.resolve()
  private readonly watchers = new Set<() => void>()
  /** Which log this is: a cursor from one before it (the node's state was reset) means nothing here */
  private readonly id: string

  public constructor(path: string) {
    this.db = openDatabase(path)
    // `id` orders the turns as recorded, for clients to pick up where they left off
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS turn_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        body TEXT NOT NULL,
        UNIQUE (thread_id, turn_id)
      );
      CREATE TABLE IF NOT EXISTS usage_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
    this.query('INSERT OR IGNORE INTO usage_state (key, value) VALUES (?, ?)').run('id', crypto.randomUUID().slice(0, 8))
    this.id = this.state('id')!
  }

  /** A turn has ended: `events` are its own (from its start), or more. Recording one twice keeps the first */
  public turnEnded(meta: ThreadMeta, events: Envelope[]): void {
    let added = false
    for (const turn of turnUsage(events, meta)) {
      const { changes } = this.query('INSERT OR IGNORE INTO turn_usage (thread_id, turn_id, body) VALUES (?, ?, ?)')
        .run(turn.threadId, turn.turnId, JSON.stringify(turn))
      if (changes) added = true
    }
    if (added) for (const watcher of this.watchers) watcher()
  }

  /** Call `listener` whenever turns have been recorded, until what this returns is called */
  public watch(listener: () => void): () => void {
    this.watchers.add(listener)
    return () => void this.watchers.delete(listener)
  }

  /**
   * For a store's `onRecorded`: records each turn as it ends, from that store's copy of its events.
   * Never throws, so recording usage can't get in the way of recording the thread
   */
  public recorder(store: { turn(threadId: string, turnId: string): Envelope[] }): (meta: ThreadMeta, event: Envelope) => void {
    return (meta, event) => {
      if (event.type !== 'turn.completed') return
      try {
        const events = store.turn(meta.id, event.turnId)
        this.turnEnded(meta, events.length ? events : [event])
      } catch (error) {
        console.warn(`Couldn’t record what a turn of thread ${meta.id} used: ${error instanceof Error ? error.message : error}`)
      }
    }
  }

  /**
   * Record the turns of threads from before usage was kept, once. A thread at a time, letting the
   * node get on with other things between them. Turns that end meanwhile are recorded as usual
   */
  public backfill(threads: () => Iterable<ThreadHistory>): Promise<void> {
    if (this.state('backfilled')) return this.backfilling
    this.backfilling = (async () => {
      for (const thread of threads()) {
        await setImmediate()
        this.turnEnded(thread.meta, thread.events())
      }
      this.query('INSERT OR REPLACE INTO usage_state (key, value) VALUES (?, ?)').run('backfilled', String(Date.now()))
    })().catch((error: Error) => console.warn(`Couldn’t record the usage of earlier threads: ${error.message}`))
    return this.backfilling
  }

  /** Turns recorded after the cursor `after`, oldest first */
  public async read(after = 0): Promise<UsageTurns> {
    await this.backfilling
    const turns = this.query('SELECT id, body FROM turn_usage WHERE id > ? ORDER BY id').all(after) as { id: number; body: string }[]
    const cursor = turns.at(-1)?.id ?? (this.query('SELECT MAX(id) AS id FROM turn_usage').get() as { id: number | null }).id ?? 0
    return { turns: turns.map(({ body }) => JSON.parse(body) as TurnUsage), cursor }
  }

  /** The same for the `usage` channel, whose cursors also say which log they're from. All of them, when it isn't this one */
  public async since(cursor = ''): Promise<NonNullable<UsageNews['turns']>> {
    const [id, at] = cursor.split(':')
    const after = id === this.id ? Number(at) || 0 : 0
    const { turns, cursor: latest } = await this.read(after)
    // Behind where the app is: an older copy of this log was put back
    if (latest < after) return this.since()
    return { turns, cursor: `${this.id}:${latest}`, ...(after ? {} : { all: true }) }
  }

  private state(key: string): string | undefined {
    return (this.query('SELECT value FROM usage_state WHERE key = ?').get(key) as { value: string } | undefined)?.value
  }

  /** Statements are prepared once and reused */
  private query(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)))
    return statement
  }
}
