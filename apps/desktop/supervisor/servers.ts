import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { cli } from '../../orchestrator/src/runtimes/cli'
import type { DesktopAccount, HarnessId, LocalServer, LocalServerSpec, NewLocalServer, ServerPatch } from '../src/shared/api'
import { paths } from './paths'

/** Lines of output kept in memory per server, for the logs view */
const LOG_LINES = 400
/** A server that won't stay up is started again this many times, this far apart */
const MAX_RESTARTS = 3
const RESTART_DELAY_MS = 5_000
/** Long enough for a server to stop its thread containers */
const STOP_TIMEOUT_MS = 30_000

type Running = {
  child: ChildProcess
  /** Stopped on purpose, so not to be started again */
  stopping: boolean
  exited: Promise<void>
}

type Saved = { account: DesktopAccount | null; servers: LocalServerSpec[] }

/**
 * The orchestrators running on this computer: their settings, their processes (each one the
 * orchestrator beside this file, on the environment's Node), what they report, and their logs.
 * Servers run as long as the app does, and their threads stop with them.
 */
export class LocalServers {
  public onchange: () => void = () => {}

  private account: DesktopAccount | null = null
  private specs: LocalServerSpec[] = []
  private readonly live = new Map<string, Omit<LocalServer, keyof LocalServerSpec>>()
  private readonly processes = new Map<string, Running>()
  private readonly logs = new Map<string, string[]>()
  private readonly restarts = new Map<string, number>()
  /** What the environment has installed: what a server can offer, and what one set up before choosing gets */
  private installed: HarnessId[] = []

  private get file(): string {
    return join(paths.data, 'servers.json')
  }

  public load(): void {
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as Saved
      this.account = saved.account
      this.specs = saved.servers ?? []
    } catch {
      // First run
    }
  }

  public getAccount(): DesktopAccount | null {
    return this.account
  }

  public list(): LocalServer[] {
    return this.specs.map((spec) => ({ ...spec, harnesses: this.harnessesOf(spec), status: 'stopped', ...this.live.get(spec.id) }))
  }

  public setInstalled(harnesses: HarnessId[]): void {
    this.installed = harnesses
    this.onchange()
  }

  /** The account servers belong to. A different one restarts them, to advertise to it instead */
  public async setAccount(account: DesktopAccount | null): Promise<void> {
    const changed = JSON.stringify(account) !== JSON.stringify(this.account)
    if (!changed) return
    const was = this.account
    this.account = account
    this.save()
    if (!account) {
      await this.stopAll()
    } else if (was) {
      for (const spec of this.specs) if (this.processes.has(spec.id)) await this.restart(spec.id)
    }
    this.startAutomatically()
    this.onchange()
  }

  public startAutomatically(): void {
    if (!this.account) return
    for (const spec of this.specs) {
      if (!spec.autoStart || this.processes.has(spec.id)) continue
      // One that can't start (none of its harnesses are installed, say) says so; the others still do
      this.start(spec.id).catch((error: unknown) => this.set(spec.id, { status: 'error', error: error instanceof Error ? error.message : String(error) }))
    }
  }

  public async add(server: NewLocalServer): Promise<LocalServer> {
    const name = server.name.trim()
    if (!name) throw new Error('Give the server a name')
    if (this.specs.some((spec) => spec.name.toLowerCase() === name.toLowerCase())) throw new Error(`There’s already a server called ${name}`)
    if (!existsSync(server.workspace)) throw new Error(`${server.workspace} doesn’t exist`)
    this.checkHarnesses(server.harnesses)
    const spec: LocalServerSpec = { ...server, name, id: randomUUID() }
    this.specs.push(spec)
    this.save()
    this.onchange()
    if (this.account) await this.start(spec.id)
    return this.list().find((entry) => entry.id === spec.id)!
  }

  /** A new set of harnesses restarts it, if it's running, to offer them */
  public async update(id: string, patch: ServerPatch): Promise<void> {
    const spec = this.require(id)
    if (patch.name !== undefined) spec.name = patch.name.trim() || spec.name
    if (patch.autoStart !== undefined) spec.autoStart = patch.autoStart
    const harnessesChanged = patch.harnesses !== undefined && JSON.stringify(patch.harnesses) !== JSON.stringify(spec.harnesses)
    if (harnessesChanged) {
      this.checkHarnesses(patch.harnesses!)
      spec.harnesses = patch.harnesses
    }
    this.save()
    this.onchange()
    if (harnessesChanged && this.processes.has(id)) await this.restart(id)
  }

  public async remove(id: string): Promise<void> {
    const spec = this.require(id)
    await this.stop(id)
    await purgeChildren(spec).catch((error: Error) => console.warn(`Couldn’t remove ${spec.name}’s thread containers: ${error.message}`))
    rmSync(this.dir(id), { recursive: true, force: true })
    this.specs = this.specs.filter((entry) => entry.id !== id)
    this.live.delete(id)
    this.logs.delete(id)
    this.save()
    this.onchange()
  }

  public async start(id: string): Promise<void> {
    const spec = this.require(id)
    if (this.processes.has(id)) return
    if (!this.account) throw new Error('Sign in to the app first: servers belong to your account')
    if (!existsSync(paths.orchestrator)) throw new Error(`The local environment is missing ${paths.orchestrator}: install it again`)
    const harnesses = this.harnessesOf(spec)
    if (harnesses.length === 0) throw new Error(`${spec.name} has no harnesses installed: pick one in its settings`)
    const dir = this.dir(id)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Codex's sign-in for a server in containers: the app's own, not this computer's ~/.codex. Its
    // threads renew it (Codex writes new tokens back), so they need it writable; and a container
    // shouldn't get the user's own sign-in. Without containers, threads are the user anyway: theirs
    const codexHome = spec.runtime === 'host' ? null : join(paths.data, 'codex')
    if (codexHome) mkdirSync(codexHome, { recursive: true, mode: 0o700 })
    // The Antigravity CLI's folder, Google sign-in and all, the same way: the server finds it among
    // the volumes it shares with its containers (at root's ~/.gemini) and keeps agy's sign-in there
    const antigravityHome = spec.runtime === 'host' ? null : join(paths.data, 'antigravity')
    if (antigravityHome) mkdirSync(antigravityHome, { recursive: true, mode: 0o700 })

    this.set(id, { status: 'starting', error: undefined, activity: undefined })
    this.log(id, `— Starting ${spec.name} (${spec.runtime}; ${harnesses.join(', ')}) —`)

    const child = spawn(process.execPath, [paths.orchestrator], {
      cwd: spec.workspace,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        MESHD_ACCOUNT: this.account.pubkey,
        MESHD_RELAYS: this.account.relays.join(','),
        MESHD_NAME: spec.name,
        MESHD_STATE_DIR: join(dir, 'state'),
        // Short: it holds a Unix socket, and their paths have a ~100 character limit
        MESHD_RUN_DIR: join(tmpdir(), `patisserie-${id.slice(0, 8)}`),
        MESHD_WORKSPACE: spec.workspace,
        MESHD_HARNESS_DIR: paths.harnesses,
        MESHD_HARNESSES: harnesses.join(','),
        MESHD_SSH: '0',
        MESHD_RUNTIME: spec.runtime,
        MESHD_RUNTIME_OWNER: id,
        MESHD_SUSPEND_CHILDREN: '1',
        // Each running child keeps a native WebRTC timer active even between turns.
        MESHD_CHILD_IDLE_MINUTES: process.env.MESHD_CHILD_IDLE_MINUTES ?? '5',
        // Tagged with the environment's version, so an update builds the image again
        MESHD_CHILD_IMAGE: `patisserie/node:desktop-${paths.version}`,
        MESHD_IMAGE_CONTEXT: paths.imageContext,
        // Shared by every container: harness CLIs installed on first use, and Codex's and Antigravity's
        // sign-ins (so signing in once, on any server in containers, covers them all and their threads)
        ...(codexHome && antigravityHome ? {
          CODEX_HOME: codexHome,
          MESHD_CHILD_VOLUMES: `patisserie-harnesses:/opt/harnesses,${codexHome}:/root/.codex,${antigravityHome}:/root/.gemini`,
        } : {}),
      },
    })

    // One that never started has no exit to hear of, only an error
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()).once('error', () => child.pid === undefined && resolve()))
    const running: Running = { child, stopping: false, exited }
    this.processes.set(id, running)

    for (const stream of [child.stdout!, child.stderr!]) {
      let partial = ''
      stream.setEncoding('utf8').on('data', (chunk: string) => {
        const lines = (partial + chunk).split('\n')
        partial = lines.pop() ?? ''
        for (const line of lines) this.output(id, line)
      })
    }
    child.on('message', (message: { type?: string; pubkey?: string; fingerprint?: string; adopted?: boolean }) => {
      if (message.type === 'started') {
        this.restarts.delete(id)
        this.set(id, { status: 'running', pubkey: message.pubkey, fingerprint: message.fingerprint, adopted: message.adopted })
      } else if (message.type === 'adopted') {
        this.set(id, { adopted: message.adopted })
      }
    })
    const ended = (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.processes.get(id) === running) this.processes.delete(id)
      if (running.stopping || code === 0) {
        this.set(id, { status: 'stopped', activity: undefined })
        return
      }
      const error = this.lastError(id) ?? `Stopped unexpectedly (${signal ?? `exit code ${code}`})`
      this.set(id, { status: 'error', error, activity: undefined })
      const restarts = (this.restarts.get(id) ?? 0) + 1
      if (restarts > MAX_RESTARTS) return
      this.restarts.set(id, restarts)
      setTimeout(() => {
        if (this.specs.some((spec) => spec.id === id) && !this.processes.has(id) && this.live.get(id)?.status === 'error') void this.start(id).catch(() => {})
      }, RESTART_DELAY_MS * restarts)
    }
    child.on('error', (error) => {
      this.log(id, `Couldn’t start: ${error.message}`)
      if (child.pid === undefined) ended(null, null)
    })
    child.on('exit', ended)
  }

  public async stop(id: string): Promise<void> {
    const running = this.processes.get(id)
    if (!running) return
    running.stopping = true
    this.set(id, { status: 'stopping' })
    running.child.kill('SIGTERM')
    const timer = setTimeout(() => running.child.kill('SIGKILL'), STOP_TIMEOUT_MS)
    await running.exited
    clearTimeout(timer)
  }

  public async restart(id: string): Promise<void> {
    await this.stop(id)
    await this.start(id)
  }

  public async stopAll(): Promise<void> {
    await Promise.all([...this.processes.keys()].map((id) => this.stop(id)))
  }

  public get running(): number {
    return this.processes.size
  }

  public logText(id: string): string {
    return (this.logs.get(id) ?? []).join('\n')
  }

  private output(id: string, line: string): void {
    this.log(id, line)
    // Slow things the server says it's doing, to show beside it
    if (/^Building .* \(only the first time/.test(line)) this.set(id, { activity: 'Building the thread image (first time only)…' })
    else if (/^Built /.test(line)) this.set(id, { activity: undefined })
  }

  private log(id: string, line: string): void {
    const lines = this.logs.get(id) ?? []
    lines.push(line)
    lines.splice(0, Math.max(0, lines.length - LOG_LINES))
    this.logs.set(id, lines)
    try {
      appendFileSync(join(this.dir(id), 'server.log'), `${line}\n`)
    } catch {
      // Its folder is gone (removed)
    }
  }

  /** The last thing it said that looks like an error, to show when it dies */
  private lastError(id: string): string | undefined {
    const lines = (this.logs.get(id) ?? []).filter((line) => line.trim() && !line.startsWith('—') && !/^\s+at /.test(line))
    return lines.at(-1)?.trim()
  }

  /** The ones it was set up with that are installed; all that are, for a server from before choosing */
  private harnessesOf(spec: LocalServerSpec): HarnessId[] {
    return spec.harnesses ? spec.harnesses.filter((harness) => this.installed.includes(harness)) : this.installed
  }

  private checkHarnesses(harnesses: HarnessId[] | undefined): void {
    if (!harnesses) return
    if (harnesses.length === 0) throw new Error('Pick at least one harness')
    const missing = harnesses.filter((harness) => !this.installed.includes(harness))
    if (missing.length > 0) throw new Error(`Not installed yet: ${missing.join(', ')}`)
  }

  private set(id: string, patch: Partial<Omit<LocalServer, keyof LocalServerSpec>>): void {
    this.live.set(id, { status: 'stopped', ...this.live.get(id), ...patch })
    this.onchange()
  }

  private require(id: string): LocalServerSpec {
    const spec = this.specs.find((entry) => entry.id === id)
    if (!spec) throw new Error('No such server')
    return spec
  }

  private dir(id: string): string {
    return join(paths.data, 'servers', id)
  }

  private save(): void {
    mkdirSync(paths.data, { recursive: true })
    writeFileSync(this.file, `${JSON.stringify({ account: this.account, servers: this.specs } satisfies Saved, null, 2)}\n`, { mode: 0o600 })
  }
}

/** A removed server's thread containers go too (a host server's children went when it stopped) */
async function purgeChildren(spec: LocalServerSpec): Promise<void> {
  if (spec.runtime === 'docker') {
    const ids = (await cli('docker', ['ps', '-aq', '--filter', `label=patisserie.owner=${spec.id}`])).split('\n').filter(Boolean)
    if (ids.length > 0) await cli('docker', ['rm', '-f', ...ids])
  } else if (spec.runtime === 'apple') {
    const listed = JSON.parse(await cli('container', ['list', '--all', '--format', 'json']) || '[]') as { configuration?: { id?: string; labels?: Record<string, string> } }[]
    const ids = listed.filter((entry) => entry.configuration?.labels?.['patisserie.owner'] === spec.id).map((entry) => entry.configuration!.id!)
    if (ids.length > 0) await cli('container', ['delete', '--force', ...ids])
  }
}
