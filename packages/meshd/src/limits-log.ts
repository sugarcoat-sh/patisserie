import type { DatabaseSync, StatementSync } from 'node:sqlite'

import type { HarnessId, HarnessLimits, LimitPoint, LimitsHistory, LimitWindow } from '@patisserie/core'

import { openDatabase, together } from './threads/database'

/*
 * How each subscription's windows filled up over time, for the Usage page's chart, and the latest
 * reading of each harness, so a node that has just started can say at once.
 *
 * What's kept is a point per change: as long as a window stays as it was, its last point is only
 * marked as still so (`until`). That keeps it small, and tells an hour in which nothing was used from
 * one nobody was looking.
 */

const DAY_MS = 24 * 60 * 60_000
/** A few of the longest windows */
const KEEP_MS = 30 * DAY_MS
/** A window's reset time is a little different each time it's told. Further apart than this, it's another window */
const SAME_WINDOW_MS = 10 * 60_000

const WINDOWS = ['session', 'weekly'] as const
type WindowName = typeof WINDOWS[number]

/** Whether two readings are of the same window, rather than one and the next */
export const sameWindow = (a: Pick<LimitWindow, 'resetsAt'>, b: Pick<LimitWindow, 'resetsAt'>): boolean =>
  a.resetsAt === undefined || b.resetsAt === undefined ? a.resetsAt === b.resetsAt : Math.abs(a.resetsAt - b.resetsAt) <= SAME_WINDOW_MS

type Row = { harness: string; account: string; kind: WindowName; at: number; until: number; used: number; resets_at: number | null }

const toPoint = ({ at, until, used, resets_at }: Row): LimitPoint => ({ at, until, usedPercent: used, ...(resets_at === null ? {} : { resetsAt: resets_at }) })

export class LimitsLog {
  private readonly db: DatabaseSync
  private readonly statements = new Map<string, StatementSync>()

  public constructor(path: string, now = Date.now()) {
    this.db = openDatabase(path)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS limit_points (
        harness TEXT NOT NULL,
        account TEXT NOT NULL,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        until INTEGER NOT NULL,
        used REAL NOT NULL,
        resets_at INTEGER,
        PRIMARY KEY (harness, account, kind, at)
      );
      CREATE TABLE IF NOT EXISTS limit_latest (
        harness TEXT PRIMARY KEY,
        body TEXT NOT NULL
      );
    `)
    this.query('DELETE FROM limit_points WHERE until < ?').run(now - KEEP_MS)
  }

  /** A reading with windows: the latest now, and points where they changed */
  public record(limits: HarnessLimits): void {
    together(this.db, () => {
      const account = limits.account ?? ''
      // Whose plan it was wasn't known until now
      if (account) this.query("UPDATE OR REPLACE limit_points SET account = ? WHERE harness = ? AND account = ''").run(account, limits.harness)
      for (const kind of WINDOWS) {
        const window = limits[kind]
        if (window) this.point(limits.harness, account, kind, limits.at, window)
      }
      this.query('INSERT OR REPLACE INTO limit_latest (harness, body) VALUES (?, ?)').run(limits.harness, JSON.stringify(limits))
    })
  }

  private point(harness: HarnessId, account: string, kind: WindowName, at: number, window: LimitWindow): void {
    const last = this.query('SELECT * FROM limit_points WHERE harness = ? AND account = ? AND kind = ? ORDER BY at DESC LIMIT 1').get(harness, account, kind) as Row | undefined
    if (last && at < last.until) return
    if (last && last.used === window.usedPercent && sameWindow(toPoint(last), window)) {
      this.query('UPDATE limit_points SET until = ? WHERE harness = ? AND account = ? AND kind = ? AND at = ?').run(at, harness, account, kind, last.at)
      return
    }
    this.query('INSERT OR REPLACE INTO limit_points (harness, account, kind, at, until, used, resets_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(harness, account, kind, at, at, window.usedPercent, window.resetsAt ?? null)
  }

  /** The latest reading of each harness, from before this node started too */
  public latest(): HarnessLimits[] {
    return (this.query('SELECT body FROM limit_latest').all() as { body: string }[]).map(({ body }) => JSON.parse(body) as HarnessLimits)
  }

  /** Every point seen since `since`, by harness and account */
  public history(since = 0): LimitsHistory[] {
    const found = new Map<string, LimitsHistory>()
    for (const row of this.query('SELECT * FROM limit_points WHERE until >= ? ORDER BY at').all(since) as Row[]) {
      const key = `${row.harness}|${row.account}`
      let history = found.get(key)
      if (!history) found.set(key, (history = { harness: row.harness as HarnessId, ...(row.account ? { account: row.account } : {}), session: [], weekly: [] }))
      history[row.kind].push(toPoint(row))
    }
    return [...found.values()]
  }

  private query(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) this.statements.set(sql, (statement = this.db.prepare(sql)))
    return statement
  }
}
