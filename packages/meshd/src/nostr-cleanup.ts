import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import {
  deletionRequests, KIND, now, reclaimable,
  type Event, type Keypair, type MeshSync, type NostrCleanup, type Pubkey, type RelayPool,
} from '@patisserie/core'

export type NostrCleanerDeps = {
  me: Keypair
  account: Pubkey
  relays: RelayPool
  mesh: MeshSync
  stateDir: string
  /**
   * Every container this server has, running, suspended or stopped: their records are never
   * reclaimed, whatever the mesh view says. Throws when the runtime can't say, which stops the pass
   */
  alive: () => Promise<Iterable<Pubkey>>
  /** Look again by itself now and then (MESHD_NOSTR_CLEANUP, on unless `0`) */
  auto?: boolean
  log?: (message: string) => void
}

/** Relays take a moment to act on a deletion before we look */
const VERIFY_DELAY_MS = 5_000
/** Between deletion requests, so a large first cleanup isn't one burst */
const REQUEST_SPACING_MS = 1_000
/** Ids per verifying query */
const VERIFY_BATCH = 100
/** The automatic pass: a while after starting, then daily */
const AUTO_FIRST_MS = [10 * 60_000, 30 * 60_000] as const
const AUTO_INTERVAL_MS = 24 * 60 * 60_000
/** An automatic pass doesn't ask about the same slot again for this long: a relay that ignored it once will again */
const ASK_AGAIN_SECONDS = 7 * 24 * 60 * 60
/** Forget having asked after this, so the state file doesn't grow forever */
const REMEMBER_SECONDS = 60 * 24 * 60 * 60

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const slotOf = (event: Event) => event.tags.find(([name]) => name === 'd')?.[1] ?? ''
const size = (event: Event) => JSON.stringify(event).length

/**
 * Deletes the relay records this server signed that nothing uses any more: mostly the node
 * records, links and key wraps of thread containers that are gone. Only the author can ask, so
 * each server does its own. Originals are kept in `<state>/nostr-archive` first.
 */
export class NostrCleaner {
  private readonly deps: NostrCleanerDeps
  private readonly statePath: string
  private queue: Promise<unknown> = Promise.resolve()
  private timers: ReturnType<typeof setTimeout>[] = []

  public constructor(deps: NostrCleanerDeps) {
    this.deps = deps
    this.statePath = join(deps.stateDir, 'nostr-cleanup.json')
  }

  public start(): void {
    if (!this.deps.auto) return
    const [soonest, latest] = AUTO_FIRST_MS
    const pass = () => void this.run({ dryRun: false, auto: true }).catch((error: Error) => this.deps.log?.(`Nostr cleanup skipped: ${error.message}`))
    this.timers.push(setTimeout(pass, soonest + Math.random() * (latest - soonest)), setInterval(pass, AUTO_INTERVAL_MS))
  }

  public stop(): void {
    this.timers.forEach(clearTimeout)
    this.timers = []
  }

  /** One pass at a time: a preview asked for during a cleanup waits for it, and sees what's left */
  public run({ dryRun, auto = false }: { dryRun: boolean; auto?: boolean }): Promise<NostrCleanup> {
    const pass = this.queue.catch(() => {}).then(() => this.pass(dryRun, auto))
    this.queue = pass
    return pass
  }

  private async pass(dryRun: boolean, auto: boolean): Promise<NostrCleanup> {
    const { me, account, relays, mesh } = this.deps
    const view = mesh.view
    // Until we see ourselves the mesh isn't loaded, and absence means nothing yet
    if (!view.nodes.has(me.pubkey) || !mesh.meshKeys.length) throw new Error('The mesh isn’t loaded yet')
    const alive = new Set(await this.deps.alive())

    const held = await relays.queryAll({ kinds: [KIND.record], authors: [me.pubkey], '#p': [account] })
    const copies = new Map<string, Event>()
    for (const { events } of held) for (const event of events) copies.set(event.id, event)
    const found = reclaimable([...copies.values()], { author: me.pubkey, view: mesh.view, meshKeys: mesh.meshKeys, alive })
    const dead = new Set(found.map(({ event }) => event.id))

    // One line per slot, as relays hold one record per slot: its newest copy
    const records = new Map<string, NostrCleanup['records'][number]>()
    for (const { event, reason } of found.sort((a, b) => b.event.created_at - a.event.created_at)) {
      const tag = slotOf(event)
      if (records.has(tag)) continue
      const holding = held.filter(({ events }) => events.some((copy) => slotOf(copy) === tag)).length
      records.set(tag, { tag, reason, bytes: size(event), relays: holding })
    }
    const kept = new Map<string, Event>()
    for (const event of copies.values()) {
      if (dead.has(event.id)) continue
      const held = kept.get(slotOf(event))
      if (!held || held.created_at < event.created_at) kept.set(slotOf(event), event)
    }
    const report: NostrCleanup = {
      dryRun,
      at: now(),
      records: [...records.values()].sort((a, b) => a.tag.localeCompare(b.tag)),
      kept: { records: kept.size, bytes: [...kept.values()].reduce((total, event) => total + size(event), 0) },
      unread: held.filter(({ complete }) => !complete).map(({ url }) => url),
    }
    if (dryRun || !found.length) return report

    const asked = this.asked()
    const due = found.filter(({ event }) => !auto || (asked[slotOf(event)] ?? 0) < now() - ASK_AGAIN_SECONDS).map(({ event }) => event)
    if (!due.length) return { ...report, relays: [] }

    report.archive = await this.archive(due)
    const requested = new Map<string, number>()
    const errors = new Map<string, string>()
    for (const [index, request] of deletionRequests(due, me).entries()) {
      if (index) await sleep(REQUEST_SPACING_MS)
      for (const { url, error } of await relays.publishEach(request)) {
        if (error) errors.set(url, error)
        else requested.set(url, (requested.get(url) ?? 0) + 1)
      }
    }
    // Never pass them on to a relay again
    mesh.forget(due.map((event) => event.id))
    for (const event of due) asked[slotOf(event)] = report.at
    await this.remember(asked)

    await sleep(VERIFY_DELAY_MS)
    const ids = due.map((event) => event.id)
    const remaining = new Map<string, number>()
    for (let start = 0; start < ids.length; start += VERIFY_BATCH) {
      for (const { url, events } of await relays.queryEach({ ids: ids.slice(start, start + VERIFY_BATCH) })) {
        remaining.set(url, (remaining.get(url) ?? 0) + events.length)
      }
    }
    report.relays = relays.urls.map((url) => ({
      url,
      requested: requested.get(url) ?? 0,
      remaining: remaining.get(url) ?? 0,
      ...(errors.has(url) ? { error: errors.get(url) } : {}),
    }))
    const left = report.relays.filter((relay) => relay.remaining > 0).map((relay) => `${relay.url} still has ${relay.remaining}`)
    this.deps.log?.(`Asked relays to delete ${new Set(due.map(slotOf)).size} records this server no longer uses${left.length ? ` (${left.join(', ')})` : ''}`)
    return report
  }

  /** The originals, as relays held them, one JSON event per line */
  private async archive(events: Event[]): Promise<string> {
    const dir = join(this.deps.stateDir, 'nostr-archive')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`)
    await writeFile(path, events.map((event) => JSON.stringify(event)).join('\n') + '\n', { mode: 0o600 })
    return path
  }

  /** When an automatic pass last asked about each slot (seconds) */
  private asked(): Record<string, number> {
    try {
      if (!existsSync(this.statePath)) return {}
      const cutoff = now() - REMEMBER_SECONDS
      const saved = JSON.parse(readFileSync(this.statePath, 'utf8')) as Record<string, number>
      return Object.fromEntries(Object.entries(saved).filter(([, at]) => at > cutoff))
    } catch {
      return {}
    }
  }

  private async remember(asked: Record<string, number>): Promise<void> {
    await writeFile(this.statePath + '.tmp', JSON.stringify(asked), { mode: 0o600 })
    await rename(this.statePath + '.tmp', this.statePath)
  }
}
