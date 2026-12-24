import type { DatabaseSync, StatementSync } from 'node:sqlite'

import { summarize, type DeletedThread, type Envelope, type Pubkey, type ThreadEvent, type ThreadMeta, type TurnModel, type UserInput } from '@patisserie/core'

import { durably, openDatabase, together } from './database'

/** What the user said, and how a turn ended: worth waiting for the disk, unlike the many steps between, which only the agent's session can carry on from anyway */
const isMilestone = (event: ThreadEvent): boolean =>
  event.type === 'thread.created' || event.type === 'turn.completed' || (event.type === 'item.completed' && event.item.kind === 'user_message')

/** A message waiting for its turn, as it was sent. `lint`: from meshd, asking the agent to fix what linting found */
export type WaitingTurn = { turnId: string; input: UserInput[]; by: Pubkey; selection?: TurnModel; autoCompact?: boolean; lint?: boolean }

/**
 * What the user sent a thread that its agent hasn't had yet: messages waiting for a turn of their own
 * (`queued`), which aren't among its events until it starts; and those that are, by id (`unheard`)
 */
export type Waiting = { queued: WaitingTurn[]; unheard: string[] }

/**
 * Durable thread state: every durable event, numbered per thread, plus each thread's current meta.
 * Of a deleted thread, only that it was deleted, and when
 */
export class EventLog {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  /**
   * `strict`: every event waits for the disk. For a node that reports its threads to a parent, which keeps
   * them by seq: were this node to lose an event its parent has, it would give its seq to another, which
   * the parent would take for the one it holds
   */
  public constructor(path: string, options: { strict?: boolean } = {}) {
    this.db = openDatabase(path, options)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        meta TEXT NOT NULL,
        resume_token TEXT,
        waiting TEXT
      );
      CREATE TABLE IF NOT EXISTS events (
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        ts INTEGER NOT NULL,
        type TEXT NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY (thread_id, seq)
      );
      CREATE TABLE IF NOT EXISTS deleted_threads (
        id TEXT PRIMARY KEY,
        deleted_at INTEGER NOT NULL
      );
    `)
    // A database from before waiting messages were kept
    const columns = this.rows<{ name: string }>('PRAGMA table_info(threads)')
    if (!columns.some(({ name }) => name === 'waiting')) this.db.exec('ALTER TABLE threads ADD COLUMN waiting TEXT')
  }

  /**
   * Store an event as the thread's next, with the thread's summary after it: both or neither, as a
   * summary behind its events would give the next one a seq that's taken. Synchronous, so events never
   * interleave
   */
  public record(meta: ThreadMeta, event: ThreadEvent): { envelope: Envelope; meta: ThreadMeta } {
    const envelope = { ...event, seq: meta.headSeq + 1, threadId: meta.id, ts: Date.now() } as Envelope
    const next = summarize(meta, envelope)
    const write = () => together(this.db, () => {
      this.insert(envelope)
      this.saveThread(next)
    })
    if (isMilestone(event)) durably(this.db, write)
    else write()
    return { envelope, meta: next }
  }

  /** A thread kept elsewhere, as it was (restored from its server's copy): its events' seqs and times stand */
  public restore(meta: ThreadMeta, events: Envelope[]): void {
    durably(this.db, () => together(this.db, () => {
      for (const event of events) this.insert(event)
      this.saveThread(meta)
    }))
  }

  private insert(envelope: Envelope): void {
    this.query('INSERT INTO events (thread_id, seq, ts, type, body) VALUES (?, ?, ?, ?, ?)')
      .run(envelope.threadId, envelope.seq, envelope.ts, envelope.type, JSON.stringify(envelope))
  }

  public since(threadId: string, seq: number): Envelope[] {
    return this.written(threadId, seq).map((body) => JSON.parse(body))
  }

  /** The same, each as the JSON it's kept as */
  public written(threadId: string, seq: number): string[] {
    return this.rows<{ body: string }>('SELECT body FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq', threadId, seq).map(({ body }) => body)
  }

  /** A turn's events, from its start; none when its start isn't kept */
  public turn(threadId: string, turnId: string): Envelope[] {
    return this.rows<{ body: string }>(`SELECT body FROM events WHERE thread_id = ? AND seq >= (
      SELECT MAX(seq) FROM events WHERE thread_id = ? AND type = 'turn.started' AND json_extract(body, '$.turnId') = ?
    ) ORDER BY seq`, threadId, threadId, turnId).map(({ body }) => JSON.parse(body))
  }

  /** Every turn a thread has had */
  public turnIds(threadId: string): string[] {
    return this.rows<{ id: string }>("SELECT DISTINCT json_extract(body, '$.turnId') AS id FROM events WHERE thread_id = ? AND type IN ('turn.started', 'turn.completed')", threadId).map(({ id }) => id)
  }

  /** The id of every message the user sent a thread */
  public messageIds(threadId: string): string[] {
    return this.rows<{ id: string }>(`SELECT json_extract(body, '$.item.id') AS id FROM events
      WHERE thread_id = ? AND type = 'item.completed' AND json_extract(body, '$.item.kind') = 'user_message'`, threadId).map(({ id }) => id)
  }

  /** What a message said; undefined when the thread has no such message */
  public message(threadId: string, id: string): UserInput[] | undefined {
    const [found] = this.rows<{ body: string }>("SELECT body FROM events WHERE thread_id = ? AND type = 'item.completed' AND json_extract(body, '$.item.id') = ?", threadId, id)
    const event = found && (JSON.parse(found.body) as Envelope)
    return event?.type === 'item.completed' && event.item.kind === 'user_message' ? event.item.content : undefined
  }

  /** The turn that started but never completed, if meshd stopped in the middle of one */
  public unfinishedTurn(threadId: string): string | undefined {
    const [last] = this.rows<{ body: string }>(
      "SELECT body FROM events WHERE thread_id = ? AND type IN ('turn.started', 'turn.completed') ORDER BY seq DESC LIMIT 1",
      threadId,
    )
    const event = last && (JSON.parse(last.body) as Envelope)
    return event?.type === 'turn.started' ? event.turnId : undefined
  }

  public threads(): ThreadMeta[] {
    return this.rows<{ meta: string }>('SELECT meta FROM threads').map(({ meta }) => JSON.parse(meta))
  }

  private saveThread(meta: ThreadMeta): void {
    this.query('INSERT INTO threads (id, meta) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET meta = excluded.meta')
      .run(meta.id, JSON.stringify(meta))
  }

  /** Forget a thread's history, keeping a record that it was deleted */
  public deleteThread(threadId: string, deletedAt = Date.now()): void {
    durably(this.db, () => together(this.db, () => {
      this.query('DELETE FROM events WHERE thread_id = ?').run(threadId)
      this.query('DELETE FROM threads WHERE id = ?').run(threadId)
      this.query('INSERT OR IGNORE INTO deleted_threads (id, deleted_at) VALUES (?, ?)').run(threadId, deletedAt)
    }))
  }

  public deleted(): DeletedThread[] {
    return this.rows<{ id: string; deleted_at: number }>('SELECT id, deleted_at FROM deleted_threads').map(({ id, deleted_at }) => ({ id, deletedAt: deleted_at }))
  }

  /** The harness's own session handle, to resume the conversation after a restart */
  public resumeToken(threadId: string): string | undefined {
    return this.rows<{ resume_token: string | null }>('SELECT resume_token FROM threads WHERE id = ?', threadId)[0]?.resume_token ?? undefined
  }

  public saveResumeToken(threadId: string, token: string | null): void {
    this.query('UPDATE threads SET resume_token = ? WHERE id = ?').run(token, threadId)
  }

  /** What the thread's agent hasn't had yet, if anything */
  public waiting(threadId: string): Waiting | undefined {
    const waiting = this.rows<{ waiting: string | null }>('SELECT waiting FROM threads WHERE id = ?', threadId)[0]?.waiting
    return waiting ? JSON.parse(waiting) as Waiting : undefined
  }

  /** `accepted`: a message is among it that's nowhere else yet, and whose sender is about to be told it's here: that waits for the disk */
  public saveWaiting(threadId: string, waiting: Waiting | undefined, { accepted = false }: { accepted?: boolean } = {}): void {
    const write = () => void this.query('UPDATE threads SET waiting = ? WHERE id = ?').run(waiting ? JSON.stringify(waiting) : null, threadId)
    if (accepted) durably(this.db, write)
    else write()
  }

  /** Statements are prepared once and reused */
  private query(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)))
    return statement
  }

  private rows<T>(sql: string, ...params: (string | number)[]): T[] {
    return this.query(sql).all(...params) as T[]
  }
}
