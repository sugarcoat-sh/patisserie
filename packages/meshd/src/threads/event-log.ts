import { createRequire } from 'node:module'
import type { DatabaseSync, StatementSync } from 'node:sqlite'

import type { DeletedThread, Envelope, ThreadEvent, ThreadMeta } from '@patisserie/core'

/**
 * Durable thread state: every durable event, numbered per thread, plus each thread's current meta.
 * Of a deleted thread, only that it was deleted, and when
 */
export class EventLog {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  public constructor(path: string) {
    // Loaded when first used, so the entry point can quiet Node's experimental warning first
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        meta TEXT NOT NULL,
        resume_token TEXT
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
  }

  /** Store an event as the thread's next seq. Synchronous, so appends never interleave */
  public append(threadId: string, seq: number, event: ThreadEvent): Envelope {
    const envelope = { ...event, seq, threadId, ts: Date.now() } as Envelope
    this.query('INSERT INTO events (thread_id, seq, ts, type, body) VALUES (?, ?, ?, ?, ?)')
      .run(threadId, seq, envelope.ts, event.type, JSON.stringify(envelope))
    return envelope
  }

  /** An event kept elsewhere, as it was (a thread restored from its server's copy): its seq and time stand */
  public insert(envelope: Envelope): void {
    this.query('INSERT INTO events (thread_id, seq, ts, type, body) VALUES (?, ?, ?, ?, ?)')
      .run(envelope.threadId, envelope.seq, envelope.ts, envelope.type, JSON.stringify(envelope))
  }

  public since(threadId: string, seq: number): Envelope[] {
    return this.rows<{ body: string }>('SELECT body FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq', threadId, seq)
      .map(({ body }) => JSON.parse(body))
  }

  /** A turn's events, from its start; none when its start isn't kept */
  public turn(threadId: string, turnId: string): Envelope[] {
    return this.rows<{ body: string }>(`SELECT body FROM events WHERE thread_id = ? AND seq >= (
      SELECT MAX(seq) FROM events WHERE thread_id = ? AND type = 'turn.started' AND json_extract(body, '$.turnId') = ?
    ) ORDER BY seq`, threadId, threadId, turnId).map(({ body }) => JSON.parse(body))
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

  public saveThread(meta: ThreadMeta): void {
    this.query('INSERT INTO threads (id, meta) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET meta = excluded.meta')
      .run(meta.id, JSON.stringify(meta))
  }

  /** Forget a thread's history, keeping a record that it was deleted */
  public deleteThread(threadId: string, deletedAt = Date.now()): void {
    this.query('DELETE FROM events WHERE thread_id = ?').run(threadId)
    this.query('DELETE FROM threads WHERE id = ?').run(threadId)
    this.query('INSERT OR IGNORE INTO deleted_threads (id, deleted_at) VALUES (?, ?)').run(threadId, deletedAt)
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
