import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, truncateSync, writeFileSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import type { Pubkey, SpawnedChild } from '@patisserie/core'
import { callLocal, type ChildSpec, type ContainerRuntime } from '@patisserie/meshd'

export type HostRuntimeDeps = {
  /** The orchestrator's state folder: children keep theirs under it */
  stateDir: string
  /** The command line that runs meshd */
  meshd: string[]
  /** Shared by every child: harness CLIs installed on first use */
  harnessDir: string
}

/** What it takes to start a child again after a restart. No folder: a scratch thread, placed by the child in its own state */
type Registered = { node: Pubkey; threadId: string; folder?: string; env: Record<string, string>; suspended?: boolean }

/** A child that won't stay up isn't started again more often than this */
const RESTART_DELAY_MS = 5_000
/** …nor after failing this many times in a row */
const MAX_QUICK_RESTARTS = 5
/** What `trimLogs` leaves of a child's log */
const LOG_KEPT_BYTES = 256 * 1024
/** Up this long counts as having started fine */
const HEALTHY_AFTER_MS = 60_000

/**
 * No container: each thread's child node is a plain meshd process on this machine, working in the
 * thread's folder with this user's full access (their files, keys and network). The children are
 * listed in a file, so they start again with the orchestrator, and stop when it does.
 */
export class HostRuntime implements ContainerRuntime {
  /** Its children run as this user, in their home folder: the vault's home files never go there */
  public readonly isolated = false
  private readonly deps: HostRuntimeDeps
  private readonly processes = new Map<Pubkey, { child: ChildProcess; startedAt: number; failures: number }>()
  private readonly stopping = new Set<Pubkey>()
  private suspended = false

  public constructor(deps: HostRuntimeDeps) {
    this.deps = deps
  }

  public async privateChildren(): Promise<boolean> {
    return true
  }

  public async exchange(node: Pubkey, offer: string): Promise<string> {
    if (!this.processes.has(node)) throw new Error('Child is not running')
    return callLocal(join(this.runDir(node), 'meshd.sock'), 'child-offer', [offer])
  }

  private runDir(node: Pubkey): string {
    return join(tmpdir(), `patisserie-${node.slice(0, 12)}`)
  }

  public workspaceFor(folder: string): string {
    return folder
  }

  public async run(spec: ChildSpec): Promise<void> {
    if (spec.folder !== undefined) {
      if (!isAbsolute(spec.folder)) throw new Error(`Thread folders must be absolute paths, not ${spec.folder}`)
      if (!existsSync(spec.folder)) throw new Error(`${spec.folder} doesn’t exist`)
    }
    const child: Registered = { node: spec.node, threadId: spec.threadId, ...(spec.folder === undefined ? {} : { folder: spec.folder }), env: spec.env }
    this.save([...this.registered().filter((entry) => entry.node !== spec.node), child])
    this.launch(child)
  }

  public async stop(node: Pubkey): Promise<void> {
    this.save(this.registered().filter((entry) => entry.node !== node))
    await this.kill(node)
    rmSync(this.childDir(node), { recursive: true, force: true })
  }

  public async list(): Promise<SpawnedChild[]> {
    return this.registered().map(({ node, threadId, folder }) => {
      const running = this.processes.get(node)
      const where = folder === undefined ? { scratch: true } : { folder }
      return { node, threadId, ...where, state: running ? (Date.now() - running.startedAt < 3_000 ? 'starting' : 'running') : 'exited' }
    })
  }

  /** Stopped until it's needed: it stays registered, and isn't started again with the others */
  public async suspend(node: Pubkey): Promise<void> {
    this.save(this.registered().map((entry) => (entry.node === node ? { ...entry, suspended: true } : entry)))
    await this.kill(node)
  }

  public async resume(node: Pubkey): Promise<void> {
    const children = this.registered().map((entry) => (entry.node === node ? { ...entry, suspended: false } : entry))
    this.save(children)
    const child = children.find((entry) => entry.node === node)
    if (child && !this.processes.has(node)) this.launch(child)
  }

  public async suspendAll(): Promise<void> {
    this.suspended = true
    await Promise.all([...this.processes.keys()].map((node) => this.kill(node)))
  }

  public async resumeAll(): Promise<void> {
    this.suspended = false
    for (const child of this.registered()) if (!child.suspended && !this.processes.has(child.node)) this.launch(child)
  }

  /** A child's log grows for as long as its thread is there: keep the end of it, which says how it's been lately */
  public trimLogs(): number {
    let freed = 0
    for (const { node } of this.registered()) {
      const path = join(this.childDir(node), 'meshd.log')
      const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0
      if (size <= LOG_KEPT_BYTES) continue
      const end = Buffer.alloc(LOG_KEPT_BYTES)
      const log = openSync(path, 'r')
      readSync(log, end, 0, end.length, size - end.length)
      closeSync(log)
      // The same file, emptied: a running child has it open, and goes on writing at its end
      truncateSync(path)
      appendFileSync(path, end)
      freed += size - end.length
    }
    return freed
  }

  private launch(spec: Registered, failures = 0): void {
    const dir = this.childDir(spec.node)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    // Sockets: a short path of its own (Unix sockets have a ~100 character limit)
    const runDir = this.runDir(spec.node)
    const log = openSync(join(dir, 'meshd.log'), 'a')
    const [program, ...args] = this.deps.meshd as [string, ...string[]]
    const child = spawn(program, args, {
      cwd: spec.folder ?? dir,
      // stdin stays open for the child's lifetime: it exits when it closes, so it never outlives us
      stdio: ['pipe', log, log],
      env: {
        ...inherited(),
        ...spec.env,
        MESHD_STATE_DIR: join(dir, 'state'),
        MESHD_RUN_DIR: runDir,
        ...(spec.folder === undefined ? {} : { MESHD_WORKSPACE: spec.folder }),
        MESHD_HARNESS_DIR: this.deps.harnessDir,
        MESHD_EXIT_WITH_STDIN: '1',
      },
    })
    closeSync(log)
    const entry = { child, startedAt: Date.now(), failures }
    this.processes.set(spec.node, entry)
    const ended = (why: string) => {
      if (this.processes.get(spec.node) === entry) this.processes.delete(spec.node)
      if (this.stopping.has(spec.node) || this.suspended) return
      // It died on its own: start it again, unless it keeps dying straight away
      const healthy = Date.now() - entry.startedAt > HEALTHY_AFTER_MS
      const next = healthy ? 0 : failures + 1
      console.warn(`The child for thread ${spec.threadId} ${why}; see ${join(dir, 'meshd.log')}`)
      if (next > MAX_QUICK_RESTARTS) return
      setTimeout(() => {
        const still = this.registered().find((registered) => registered.node === spec.node)
        if (still && !still.suspended && !this.suspended && !this.processes.has(spec.node)) this.launch(still, next)
      }, RESTART_DELAY_MS)
    }
    // One that never started (its folder is gone, say) has no exit to hear of, only the error
    child.on('error', (error) => { if (child.pid === undefined) ended(`couldn’t start: ${error.message}`) })
    child.on('exit', (code, signal) => ended(`exited (${signal ?? code})`))
  }

  private kill(node: Pubkey): Promise<void> {
    const running = this.processes.get(node)
    // One that couldn't start has nothing to stop, and would never say it exited
    if (!running || running.child.pid === undefined) return Promise.resolve()
    this.stopping.add(node)
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => running.child.kill('SIGKILL'), 5_000)
      running.child.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      running.child.kill('SIGTERM')
    }).finally(() => this.stopping.delete(node))
  }

  private childDir(node: Pubkey): string {
    return join(this.deps.stateDir, 'children', node.slice(0, 16))
  }

  private get registryFile(): string {
    return join(this.deps.stateDir, 'children.json')
  }

  private registered(): Registered[] {
    try {
      return JSON.parse(readFileSync(this.registryFile, 'utf8')) as Registered[]
    } catch {
      return []
    }
  }

  /** Holds the children's keys: readable by this user only */
  private save(children: Registered[]): void {
    mkdirSync(this.deps.stateDir, { recursive: true, mode: 0o700 })
    writeFileSync(this.registryFile, `${JSON.stringify(children, null, 2)}\n`, { mode: 0o600 })
  }
}

/** This process's environment minus meshd's own settings, which are the orchestrator's (its socket, its state) */
function inherited(): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('MESHD_')))
}
