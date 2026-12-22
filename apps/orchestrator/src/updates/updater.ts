import { createHash } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { UpdateStatus } from '@patisserie/core'
import type { Busy, Updater } from '@patisserie/meshd'

import { badVersions, currentVersion, isInstalled, isNewer, readJson, releaseNumber, versionDir } from './layout'
import { isSigned } from './signature'

/*
 * An orchestrator updating itself from the release feed (the environment the desktop app installs:
 * manifest.json and meshd-<version>.tgz), so it keeps up without a new image being pulled. A new
 * release is downloaded and checked against the manifest, whose signature is checked first, unpacked beside the orchestrator's state,
 * and its npm packages installed for this platform; then the thread image of that release is made
 * ready, and the orchestrator restarts onto it (the launcher runs it) once no thread here is working.
 * Automatically, unless turned off; or when asked.
 */

/** The release feed's manifest, as far as updating needs it */
export type Manifest = {
  version: string
  package: { url: string; sha256: string; size?: number }
  /** `minimum`: the oldest major version it runs on. Absent from releases before it was said */
  node?: { version: string; minimum?: number }
  harnesses?: { claude?: string[] }
}

/** The manifest as it was signed, with its signature: one file, as two could be of different releases while a new one is published */
export type SignedManifest = { manifest: string; signature: string }
const SIGNED_MANIFEST = 'manifest.signed.json'

export type SelfUpdaterDeps = {
  /** The release running now */
  current: string
  /** The folder the manifest is in (https://…/environment/) */
  feed: string
  /** The key its manifests are signed with (see signature.ts). Without one they're taken as they are: a feed of the user's own */
  key?: string
  /** Where releases are kept (see layout.ts) */
  dir: string
  /** The Node.js running this: a release that needs a newer one needs a new image */
  nodeVersion?: string
  fetch?: typeof fetch
  /** Unpack a .tgz into a folder */
  unpack: (archive: string, into: string) => Promise<void>
  /** `npm install` in a release's folder, for this platform */
  install: (folder: string) => Promise<void>
  /** Have the release's thread image ready (pulled), so threads can start the moment it runs */
  prepare?: (version: string) => Promise<void>
  /** Restart onto the current release (exit for the launcher) */
  restart: () => void
  log?: (message: string) => void
}

const FIRST_CHECK_MS = 60_000
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000
/** Installed, and waiting for threads here to finish: how often to look again */
const IDLE_CHECK_MS = 30_000
/**
 * How long an update waits for what an agent left running in the background, which may go on for ever
 * (a dev server). One the user asked for doesn't: they can see what's running
 */
const BACKGROUND_WAIT_MS = 6 * 60 * 60 * 1000

export class SelfUpdater implements Updater {
  private readonly deps: SelfUpdaterDeps
  private state: UpdateStatus['state'] = 'idle'
  private latest?: string
  private checkedAt?: number
  private error?: string
  private needsImage?: string
  private busy: () => Busy = () => undefined
  private running: Promise<void> | null = null
  /** Waiting for the threads here to be idle, to restart */
  private restartPending = false
  /** The user asked for the update under way */
  private asked = false
  private timers: ReturnType<typeof setTimeout>[] = []
  private stopped = false

  public constructor(deps: SelfUpdaterDeps) {
    this.deps = deps
    mkdirSync(deps.dir, { recursive: true })
  }

  private get auto(): boolean {
    return readJson<{ auto?: boolean }>(join(this.deps.dir, 'settings.json'), {}).auto ?? true
  }

  public status(): UpdateStatus {
    const { current } = this.deps
    return {
      current,
      ...(this.latest ? { latest: this.latest } : {}),
      available: Boolean(this.latest && isNewer(this.latest, current) && !this.needsImage),
      auto: this.auto,
      state: this.state,
      ...(this.checkedAt ? { checkedAt: this.checkedAt } : {}),
      ...(this.error ? { error: this.error } : {}),
      ...(this.needsImage ? { needsImage: this.needsImage } : {}),
    }
  }

  public async check(): Promise<UpdateStatus> {
    if (!this.running) await this.run(false)
    return this.status()
  }

  /** Starts installing and answers straight away: `status` follows it */
  public async apply(): Promise<UpdateStatus> {
    // A check under way finishes first; then this installs
    if (this.running) await this.running
    if (!this.running) void this.run(true, true)
    // Let the first step show
    await Promise.resolve()
    return this.status()
  }

  public async configure(auto: boolean): Promise<UpdateStatus> {
    writeFileSync(join(this.deps.dir, 'settings.json'), JSON.stringify({ auto }))
    if (auto && !this.running) void this.run(true)
    return this.status()
  }

  public start(busy: () => Busy): void {
    this.busy = busy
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

  /** Check, and with `install` install anything newer. `asked`: the user asked, so a release that failed before is tried again */
  private run(install: boolean, asked = false): Promise<void> {
    this.asked ||= asked
    this.running = (async () => {
      try {
        this.error = undefined
        this.state = 'checking'
        const manifest = await this.manifest()
        this.latest = manifest.version
        this.checkedAt = Date.now()
        this.needsImage = this.imageNeeded(manifest)
        const installed = currentVersion(this.deps.dir)
        // Installed already, and only waiting for a restart
        if (installed === manifest.version && isNewer(installed, this.deps.current) && isInstalled(this.deps.dir, installed)) {
          this.state = 'waiting'
          return this.restartWhenIdle()
        }
        if (!install || !isNewer(manifest.version, this.deps.current) || this.needsImage) {
          this.state = 'idle'
          return
        }
        // Updating a build that isn't a release (a dev build) only when asked
        if (!asked && !releaseNumber(this.deps.current)) {
          this.state = 'idle'
          return
        }
        if (badVersions(this.deps.dir).includes(manifest.version) && !asked) {
          this.state = 'failed'
          this.error = `${manifest.version} stopped straight after starting before, so it isn’t installed again by itself`
          return
        }
        await this.install(manifest)
        this.state = 'waiting'
        this.restartWhenIdle()
      } catch (error) {
        this.state = 'failed'
        this.error = error instanceof Error ? error.message : String(error)
        this.deps.log?.(`Couldn’t update: ${this.error}`)
      } finally {
        this.running = null
        // Asked for what there was then: a later one that comes by itself waits again
        if (this.state === 'idle' || this.state === 'failed') this.asked = false
      }
    })()
    return this.running
  }

  private async manifest(): Promise<Manifest> {
    const fetch = this.deps.fetch ?? globalThis.fetch
    const { key } = this.deps
    const url = new URL(key ? SIGNED_MANIFEST : 'manifest.json', this.feedUrl())
    const response = await fetch(url, { cache: 'no-store' })
    if (!response.ok) throw new Error(`The release feed (${url}) answered ${response.status}`)
    let manifest = await response.json() as Manifest
    if (key) {
      const signed = manifest as unknown as SignedManifest
      if (typeof signed?.manifest !== 'string' || !isSigned(Buffer.from(signed.manifest), signed.signature, key)) {
        throw new Error(`The release at ${url} isn’t signed with Patisserie’s key, so it isn’t installed`)
      }
      manifest = JSON.parse(signed.manifest) as Manifest
    }
    if (!manifest?.version || !manifest.package?.url || !manifest.package.sha256) throw new Error(`The release feed’s manifest (${url}) isn’t one`)
    return manifest
  }

  private feedUrl(): URL {
    return new URL(this.deps.feed.endsWith('/') ? this.deps.feed : `${this.deps.feed}/`)
  }

  /** A release that needs a newer Node.js can't run on this image's. One that doesn't say what it needs was built for one major version */
  private imageNeeded(manifest: Manifest): string | undefined {
    const major = (version: string) => Number(version.replace(/^v/, '').split('.')[0])
    if (!manifest.node) return undefined
    const { version, minimum } = manifest.node
    const wanted = minimum ?? major(version)
    const have = major(this.deps.nodeVersion ?? process.versions.node)
    if (minimum === undefined ? wanted === have : wanted <= have) return undefined
    return `${manifest.version} runs on Node.js ${wanted}, and this image has Node.js ${have}: pull the new image`
  }

  private async install(manifest: Manifest): Promise<void> {
    const { dir, log } = this.deps
    const { version } = manifest
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) throw new Error(`Not a version: ${version}`)
    const fetch = this.deps.fetch ?? globalThis.fetch

    this.state = 'downloading'
    log?.(`Updating to ${version}: downloading it`)
    const url = new URL(manifest.package.url, this.feedUrl())
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Couldn’t download ${url}: ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    if (sha256 !== manifest.package.sha256) throw new Error(`The download of ${version} isn’t what the release says it is (its checksum differs)`)

    this.state = 'installing'
    log?.(`Updating to ${version}: installing it`)
    const staging = join(dir, 'staging')
    rmSync(staging, { recursive: true, force: true })
    mkdirSync(staging, { recursive: true })
    const archive = join(staging, 'release.tgz')
    writeFileSync(archive, bytes)
    await this.deps.unpack(archive, staging)
    const folder = join(staging, 'package')
    // Claude's SDK goes beside meshd, as in the image (the desktop's package leaves it to the harness folder)
    const packageJson = join(folder, 'package.json')
    const pkg = JSON.parse(readFileSync(packageJson, 'utf8')) as { dependencies?: Record<string, string> }
    for (const spec of manifest.harnesses?.claude ?? []) {
      const at = spec.lastIndexOf('@')
      if (at > 0) pkg.dependencies = { ...pkg.dependencies, [spec.slice(0, at)]: spec.slice(at + 1) }
    }
    writeFileSync(packageJson, JSON.stringify(pkg, null, 2))
    await this.deps.install(folder)
    writeFileSync(join(folder, '.ready'), new Date().toISOString())
    const target = versionDir(dir, version)
    rmSync(target, { recursive: true, force: true })
    mkdirSync(join(dir, 'versions'), { recursive: true })
    renameSync(folder, target)
    rmSync(staging, { recursive: true, force: true })

    // Its thread image, so new threads can start in it straight away (and an image that isn't
    // published yet holds the update back, rather than threads)
    log?.(`Updating to ${version}: getting its thread image ready`)
    await this.deps.prepare?.(version)

    writeFileSync(join(dir, 'current.json'), JSON.stringify({ version }))
    this.forgetOld(version)
    log?.(`Updated to ${version}: restarting onto it once no thread here is working`)
  }

  /** Keep the new release and the one running; the rest go */
  private forgetOld(keep: string): void {
    const versions = join(this.deps.dir, 'versions')
    for (const name of readdirSync(versions)) {
      if (name !== keep && name !== this.deps.current) rmSync(join(versions, name), { recursive: true, force: true })
    }
  }

  private restartWhenIdle(): void {
    if (this.restartPending) return
    this.restartPending = true
    const since = Date.now()
    const attempt = () => {
      if (this.stopped) return
      const busy = this.busy()
      if (busy === 'turn' || (busy === 'background' && !this.asked && Date.now() - since < BACKGROUND_WAIT_MS)) {
        this.timers.push(setTimeout(attempt, IDLE_CHECK_MS))
        return
      }
      this.restart()
    }
    attempt()
  }

  private restart(): void {
    this.state = 'restarting'
    // A moment for the answer to whoever asked to go out first
    this.timers.push(setTimeout(() => this.deps.restart(), 1_000))
  }
}
