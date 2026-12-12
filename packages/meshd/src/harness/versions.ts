import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { run } from '../exec'
import { nodeCommand, sleep, which } from '../platform'

/*
 * Harness CLIs installed from npm at a version of their own, newer than the ones a release came with
 * (see HarnessUpdates), kept in the harness folder: `versions/<harness>/<platform>/<version>/`, each
 * an npm project holding that one package. The harness folder may be a volume a server shares with
 * its thread containers, which needn't be on the same platform (an Alpine server, Debian threads), so
 * each platform has its own copies, and each node only ever uses its own. Several of them may install
 * the same version at once: one does, under a lock, and the others wait for it. A copy is built in a
 * folder of its own and renamed into place when it's done, so one that's there is whole.
 */

/** This machine, as far as which native binaries run on it goes: Linux's two C libraries have their own */
export function platformKey(): string {
  const base = `${process.platform}-${process.arch}`
  if (process.platform !== 'linux') return base
  return isMusl() ? `${base}-musl` : `${base}-glibc`
}

let musl: boolean | undefined
/** Alpine's C library, not glibc: Node's report says which glibc it runs on, and says none on musl */
export function isMusl(): boolean {
  if (musl === undefined) {
    const header = (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } } | undefined)?.header
    musl = process.platform === 'linux' && !header?.glibcVersionRuntime
  }
  return musl
}

/** A copy of a harness's package: its version, and the npm project it's installed in */
export type InstalledCopy = { version: string; root: string }

export type HarnessVersionsDeps = {
  /** The harness folder */
  dir: string
  /** Defaults to this machine's (platformKey) */
  platform?: string
  /** `npm install <spec>` in `cwd`. Defaults to npm's */
  npmInstall?: (cwd: string, spec: string) => Promise<void>
  /** How long an install may go without finishing before another node takes it over */
  staleMs?: number
}

/** An install that's been under way this long has died with whoever ran it */
const STALE_MS = 15 * 60_000
/** How often a node waiting for another's install looks again */
const POLL_MS = 1_000
/** How long holds keep a harness from starting (see `settled`): after that it runs what's there */
const SETTLE_MS = 3 * 60_000

export class HarnessVersions {
  public readonly platform: string
  private readonly dir: string
  private readonly npmInstall: (cwd: string, spec: string) => Promise<void>
  private readonly staleMs: number
  private readonly installing = new Map<string, Promise<string>>()
  private readonly holds = new Set<Promise<unknown>>()

  public constructor({ dir, platform = platformKey(), npmInstall = defaultNpmInstall, staleMs = STALE_MS }: HarnessVersionsDeps) {
    this.dir = dir
    this.platform = platform
    this.npmInstall = npmInstall
    this.staleMs = staleMs
  }

  /** The copies of `harness` installed for this platform, newest first */
  public installed(harness: string): InstalledCopy[] {
    const folder = this.folder(harness)
    let names: string[]
    try {
      names = readdirSync(folder)
    } catch {
      return []
    }
    return names
      .filter((name) => !name.startsWith('.') && parseVersion(name))
      .map((version) => ({ version, root: join(folder, version) }))
      .sort((a, b) => compareVersions(b.version, a.version))
  }

  /**
   * Install `pkg@version` as a copy of `harness` for this platform, unless it's there: its folder.
   * Another node installing it already (in a folder they share) is waited for rather than raced
   */
  public install(harness: string, pkg: string, version: string): Promise<string> {
    if (!parseVersion(version)) return Promise.reject(new Error(`Not a version: ${version}`))
    const key = `${harness}@${version}`
    const pending = this.installing.get(key) ?? this.installOnce(harness, pkg, version).finally(() => this.installing.delete(key))
    this.installing.set(key, pending)
    return pending
  }

  /** Remove this platform's copies of `harness` past the newest `keep` (a thread running one may still have it open) */
  public async prune(harness: string, keep = 2): Promise<void> {
    for (const copy of this.installed(harness).slice(keep)) await rm(copy.root, { recursive: true, force: true }).catch(() => {})
  }

  /**
   * Keep harnesses from starting until `work` is done (a server's container bringing its CLIs up to
   * its server's versions), so a thread doesn't start on the version it's about to leave behind
   */
  public hold(work: Promise<unknown>): void {
    const held = work.catch(() => {}).finally(() => this.holds.delete(held))
    this.holds.add(held)
  }

  /** Once nothing holds harnesses back, or a few minutes have passed: then a harness runs what's there */
  public async settled(): Promise<void> {
    if (this.holds.size === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      Promise.all(this.holds),
      new Promise((resolve) => { timer = setTimeout(resolve, SETTLE_MS) }),
    ])
    clearTimeout(timer)
  }

  private folder(harness: string): string {
    return join(this.dir, 'versions', harness, this.platform)
  }

  private async installOnce(harness: string, pkg: string, version: string): Promise<string> {
    const folder = this.folder(harness)
    const target = join(folder, version)
    const lock = join(folder, `.${version}.lock`)
    await mkdir(folder, { recursive: true })
    for (;;) {
      if (existsSync(target)) return target
      if (await takeLock(lock, this.staleMs)) break
      // Another node is installing it: it's there when that's done
      await sleep(POLL_MS)
    }
    // Made by hand rather than with mkdtemp, which makes it 0700: the agent, which may be another user, runs from it
    const building = join(folder, `.${version}.${randomBytes(4).toString('hex')}`)
    try {
      if (existsSync(target)) return target
      await mkdir(building, { recursive: true })
      await writeFile(join(building, 'package.json'), '{ "private": true }\n')
      console.log(`Installing ${pkg}@${version}…`)
      await this.npmInstall(building, `${pkg}@${version}`)
      await rename(building, target)
      return target
    } finally {
      await rm(building, { recursive: true, force: true }).catch(() => {})
      await rm(lock, { recursive: true, force: true }).catch(() => {})
    }
  }
}

/** Take the lock (a folder: making one is atomic), or take over one left by an install that died */
async function takeLock(lock: string, staleMs: number): Promise<boolean> {
  try {
    await mkdir(lock)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const since = await stat(lock).then((info) => Date.now() - info.mtimeMs, () => 0)
  if (since < staleMs) return false
  await rm(lock, { recursive: true, force: true })
  return takeLock(lock, Number.POSITIVE_INFINITY)
}

/** The version of the npm package in `packageDir`, as its package.json says */
export function packageVersion(packageDir: string): string | undefined {
  try {
    const version = (JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && parseVersion(version) ? version : undefined
  } catch {
    return undefined
  }
}

async function defaultNpmInstall(cwd: string, spec: string): Promise<void> {
  const [program, ...args] = npm() as [string, ...string[]]
  await run(program, [...args, 'install', '--no-audit', '--no-fund', spec], { cwd })
}

/** npm: the one on the PATH, else one installed beside meshd (the desktop app ships it) */
export function npm(): string[] {
  const onPath = which('npm')
  if (onPath) return [onPath]
  try {
    return nodeCommand(createRequire(import.meta.url).resolve('npm/bin/npm-cli.js'))
  } catch {
    throw new Error('Can’t install harness CLIs: npm isn’t on the PATH')
  }
}

/*
 * Just enough semver: versions as npm publishes them (1.2.3, with a prerelease after a dash), ordered,
 * and the versions a caret range takes in (^0.3.1 is 0.3.x, ^1.2.0 is 1.x)
 */

type Version = { numbers: [number, number, number]; prerelease?: string }

export function parseVersion(version: string): Version | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(version)
  if (!match) return undefined
  return { numbers: [Number(match[1]), Number(match[2]), Number(match[3])], ...(match[4] ? { prerelease: match[4] } : {}) }
}

/** Negative when `a` is older than `b`; versions that don't parse are oldest */
export function compareVersions(a: string, b: string): number {
  const left = parseVersion(a)
  const right = parseVersion(b)
  if (!left || !right) return (left ? 1 : 0) - (right ? 1 : 0)
  for (let index = 0; index < 3; index++) {
    const difference = left.numbers[index]! - right.numbers[index]!
    if (difference !== 0) return difference
  }
  // A release comes after its prereleases
  if (!left.prerelease || !right.prerelease) return (left.prerelease ? -1 : 0) - (right.prerelease ? -1 : 0)
  return left.prerelease.localeCompare(right.prerelease, 'en', { numeric: true })
}

export const isNewer = (a: string, b: string) => compareVersions(a, b) > 0

/** Is `version` one `^baseline` takes in: the same major version, or, before 1.0, the same minor (0.3.x)? */
export function sameRange(baseline: string, version: string): boolean {
  const base = parseVersion(baseline)
  const other = parseVersion(version)
  if (!base || !other) return false
  const [major, minor, patch] = base.numbers
  if (major > 0) return other.numbers[0] === major
  if (minor > 0) return other.numbers[0] === 0 && other.numbers[1] === minor
  return other.numbers[0] === 0 && other.numbers[1] === 0 && other.numbers[2] === patch
}

/** Of npm's versions, the newest release (no prereleases) that `accepts` takes in, preferring the `latest` tag */
export function newestRelease(versions: string[], latest: string | undefined, accepts: (version: string) => boolean = () => true): string | undefined {
  if (latest && parseVersion(latest) && !parseVersion(latest)!.prerelease && accepts(latest)) {
    // Never past `latest`: a version newer than it isn't out for everyone yet
    return latest
  }
  return versions
    .filter((version) => parseVersion(version) && !parseVersion(version)!.prerelease && accepts(version))
    .filter((version) => !latest || !isNewer(version, latest))
    .sort(compareVersions)
    .at(-1)
}
