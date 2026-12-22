import { createRequire } from 'node:module'
import type { DatabaseSync } from 'node:sqlite'

/*
 * The node's database (meshd.db), as each of its logs opens it.
 *
 * SQLite waits for the disk on every commit unless told otherwise, and node:sqlite is synchronous: each
 * event of every thread held up the whole node for a couple of milliseconds, many times over on a slow
 * disk. With `NORMAL` it writes without waiting. Nothing is lost when meshd stops or crashes, and the
 * file can't be corrupted; only the machine itself going down can lose the last few seconds. So what
 * can't be made again waits for the disk (`durably`), and takes everything written before it along.
 */

/** `strict`: every commit waits for the disk */
export function openDatabase(path: string, { strict = false }: { strict?: boolean } = {}): DatabaseSync {
  // Loaded when first used, so the entry point can quiet Node's experimental warning first
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`PRAGMA synchronous = ${strict ? 'FULL' : 'NORMAL'}`)
  return db
}

/** Write something that must outlast the machine going down: wait until it's on the disk */
export function durably<T>(db: DatabaseSync, write: () => T): T {
  const { synchronous } = db.prepare('PRAGMA synchronous').get() as { synchronous: number }
  db.exec('PRAGMA synchronous = FULL')
  try {
    return write()
  } finally {
    db.exec(`PRAGMA synchronous = ${synchronous}`)
  }
}

/** Several writes as one: all of them are kept, or none */
export function together<T>(db: DatabaseSync, write: () => T): T {
  db.exec('BEGIN')
  try {
    const result = write()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
