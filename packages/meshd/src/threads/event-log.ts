import { Database } from 'bun:sqlite'

import type { Envelope, ThreadEvent, ThreadMeta } from '@agint/core'

/** Durable thread state: every durable event, numbered per thread, plus each thread's current meta */
export class EventLog {
  private readonly db: Database

  public constructor(path: string) {
    this.db = new Database(path, { create: true })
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
    `)
  }

  /** Store an event as the thread's next seq. Synchronous, so appends never interleave */
  public append(threadId: string, seq: number, event: ThreadEvent): Envelope {
    const envelope = { ...event, seq, threadId, ts: Date.now() } as Envelope
    this.db.query('INSERT INTO events (thread_id, seq, ts, type, body) VALUES (?, ?, ?, ?, ?)')
      .run(threadId, seq, envelope.ts, event.type, JSON.stringify(envelope))
    return envelope
  }

  public since(threadId: string, seq: number): Envelope[] {
    return this.db.query<{ body: string }, [string, number]>('SELECT body FROM events WHERE thread_id = ? AND seq > ? ORDER BY seq')
      .all(threadId, seq)
      .map(({ body }) => JSON.parse(body))
  }

  /** The turn that started but never completed, if meshd stopped in the middle of one */
  public unfinishedTurn(threadId: string): string | undefined {
    const last = this.db.query<{ body: string }, [string]>(
      "SELECT body FROM events WHERE thread_id = ? AND type IN ('turn.started', 'turn.completed') ORDER BY seq DESC LIMIT 1",
    ).get(threadId)
    const event = last && (JSON.parse(last.body) as Envelope)
    return event?.type === 'turn.started' ? event.turnId : undefined
  }

  public threads(): ThreadMeta[] {
    return this.db.query<{ meta: string }, []>('SELECT meta FROM threads').all().map(({ meta }) => JSON.parse(meta))
  }

  public saveThread(meta: ThreadMeta): void {
    this.db.query('INSERT INTO threads (id, meta) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET meta = excluded.meta')
      .run(meta.id, JSON.stringify(meta))
  }

  /** The harness's own session handle, to resume the conversation after a restart */
  public resumeToken(threadId: string): string | undefined {
    return this.db.query<{ resume_token: string | null }, [string]>('SELECT resume_token FROM threads WHERE id = ?')
      .get(threadId)?.resume_token ?? undefined
  }

  public saveResumeToken(threadId: string, token: string): void {
    this.db.query('UPDATE threads SET resume_token = ? WHERE id = ?').run(token, threadId)
  }
}
