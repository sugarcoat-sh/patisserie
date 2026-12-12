import { readFileSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import type { HarnessId, HarnessUpdateStatus, HarnessVersion } from '@patisserie/core'

import { run } from '../exec'
import type { HarnessAdapter, UpdatableHarness } from './harness'
import { isNewer, npm, type HarnessVersions } from './versions'

/*
 * Keeping the harness CLIs that come from npm (Claude Code, in the Agent SDK, and Codex) up to date
 * between releases. A server looks for new versions now and then, and installs them by itself unless
 * told not to (or when asked), into the harness folder (see HarnessVersions); its harnesses run the
 * newest copy they have, from the next session on. Its thread containers ask it which versions it
 * runs when they start (`harness.versions`), and install those for themselves before their first
 * session if they don't have them (the folder they share with it may be for another platform).
 */

/** What npm says of a package: every version, and the one tagged latest */
export type Published = { versions: string[]; latest?: string }

export type HarnessUpdatesDeps = {
  harnesses: HarnessAdapter[]
  versions: HarnessVersions
  /** Where the setting (updating by itself, or not) is kept */
  settingsFile: string
  /** What npm has of `pkg`. Defaults to asking npm, which goes to whichever registry it's set up for */
  published?: (pkg: string) => Promise<Published>
  log?: (message: string) => void
}

const FIRST_CHECK_MS = 2 * 60_000
const CHECK_EVERY_MS = 6 * 60 * 60_000

type Updatable = { id: HarnessId; updates: UpdatableHarness }

export class HarnessUpdates {
  private readonly deps: HarnessUpdatesDeps
  private readonly updatable: Updatable[]
  private state: HarnessUpdateStatus['state'] = 'idle'
  private latest = new Map<HarnessId, string>()
  private checkedAt?: number
  private error?: string
  private running: Promise<void> | null = null
  private timers: ReturnType<typeof setTimeout>[] = []
  private stopped = false

  public constructor(deps: HarnessUpdatesDeps) {
    this.deps = deps
    this.updatable = deps.harnesses.flatMap((harness) => harness.updates ? [{ id: harness.id, updates: harness.updates }] : [])
  }

  /** Is there anything here to keep up to date? */
  public get any(): boolean {
    return this.updatable.length > 0
  }

  private get auto(): boolean {
    try {
      return (JSON.parse(readFileSync(this.deps.settingsFile, 'utf8')) as { auto?: boolean }).auto ?? true
    } catch {
      return true
    }
  }

  public status(): HarnessUpdateStatus {
    return {
      harnesses: this.updatable.map(({ id, updates }): HarnessVersion => {
        const { version, unmanaged } = updates.current()
        const latest = unmanaged ? undefined : this.latest.get(id)
        return {
          harness: id,
          ...(version ? { current: version } : {}),
          ...(latest ? { latest } : {}),
          available: Boolean(version && latest && isNewer(latest, version)),
          ...(unmanaged ? { unmanaged } : {}),
        }
      }),
      auto: this.auto,
      state: this.state,
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      ...(this.error ? { error: this.error } : {}),
    }
  }

  public async check(): Promise<HarnessUpdateStatus> {
    await (this.running ?? this.run(false))
    return this.status()
  }

  /** Starts installing and answers straight away: `status` follows it */
  public async apply(): Promise<HarnessUpdateStatus> {
    // A check under way finishes first; then this installs what it found
    if (this.running) await this.running
    if (!this.running) void this.run(true)
    await Promise.resolve()
    return this.status()
  }

  public async configure(auto: boolean): Promise<HarnessUpdateStatus> {
    await mkdir(dirname(this.deps.settingsFile), { recursive: true })
    await writeFile(this.deps.settingsFile, JSON.stringify({ auto }))
    if (auto && !this.running) void this.run(true)
    return this.status()
  }

  /** A server: look for new versions a little after starting, then every few hours, installing them unless told not to */
  public start(): void {
    const tick = () => {
      if (this.stopped) return
      if (!this.running) void this.run(this.auto)
      this.timers.push(setTimeout(tick, CHECK_EVERY_MS))
    }
    this.timers.push(setTimeout(tick, FIRST_CHECK_MS))
  }

  public stop(): void {
    this.stopped = true
    this.timers.forEach(clearTimeout)
  }

  /** What this node runs, for its thread containers to run too (`harness.versions`) */
  public versionsHere(): Partial<Record<HarnessId, string>> {
    const versions: Partial<Record<HarnessId, string>> = {}
    for (const { id, updates } of this.updatable) {
      const { version, unmanaged } = updates.current()
      if (version && !unmanaged) versions[id] = version
    }
    return versions
  }

  /**
   * A thread container: run what its server runs, installing those of `wanted` that are newer than
   * what's here, and that this node can run (Claude's in the range its meshd is built against).
   * Resolves once they're in (or failed: then it runs what it has)
   */
  public async follow(wanted: Partial<Record<HarnessId, string>>): Promise<void> {
    await Promise.all(this.updatable.map(async ({ id, updates }) => {
      const version = wanted[id]
      if (!version) return
      const { version: current, unmanaged } = updates.current()
      if (unmanaged || (current && !isNewer(version, current))) return
      // Only one it would pick: one it can run
      if (updates.pick([version], undefined) !== version) return
      try {
        await this.deps.versions.install(id, updates.package, version)
        await this.deps.versions.prune(id)
      } catch (error) {
        this.deps.log?.(`Couldn’t install ${updates.package}@${version} as the server runs: ${error instanceof Error ? error.message : error}`)
      }
    }))
  }

  /** Look for new versions, and with `install`, install them */
  private run(install: boolean): Promise<void> {
    this.running = (async () => {
      const errors: string[] = []
      try {
        this.error = undefined
        this.state = 'checking'
        const published = this.deps.published ?? npmPublished
        for (const { id, updates } of this.updatable) {
          if (updates.current().unmanaged) continue
          try {
            const { versions, latest } = await published(updates.package)
            const pick = updates.pick(versions, latest)
            if (pick) this.latest.set(id, pick)
            else this.latest.delete(id)
          } catch (error) {
            errors.push(`Couldn’t look up ${updates.package}: ${error instanceof Error ? error.message : error}`)
          }
        }
        this.checkedAt = Date.now()
        if (install) {
          const due = this.status().harnesses.filter((harness) => harness.available && harness.latest)
          if (due.length) this.state = 'installing'
          for (const harness of due) {
            const { updates } = this.updatable.find(({ id }) => id === harness.harness)!
            try {
              this.deps.log?.(`Updating ${updates.package} from ${harness.current} to ${harness.latest}`)
              await this.deps.versions.install(harness.harness, updates.package, harness.latest!)
              await this.deps.versions.prune(harness.harness)
            } catch (error) {
              errors.push(`Couldn’t install ${updates.package}@${harness.latest}: ${error instanceof Error ? error.message : error}`)
            }
          }
        }
      } finally {
        this.error = errors.length ? errors.join('. ') : undefined
        this.state = errors.length ? 'failed' : 'idle'
        if (this.error) this.deps.log?.(this.error)
        this.running = null
      }
    })()
    return this.running
  }
}

/** `npm view`, so it asks whichever registry npm is set up for, through whatever proxy */
async function npmPublished(pkg: string): Promise<Published> {
  const [program, ...args] = npm() as [string, ...string[]]
  const output = await run(program, [...args, 'view', pkg, 'versions', 'dist-tags.latest', '--json'])
  const view = JSON.parse(output) as { versions?: string[] | string; 'dist-tags.latest'?: string }
  const versions = typeof view.versions === 'string' ? [view.versions] : view.versions ?? []
  return { versions, ...(view['dist-tags.latest'] ? { latest: view['dist-tags.latest'] } : {}) }
}
