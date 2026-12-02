import {
  parsePubkey, RpcError,
  type Api, type DelegatedThread, type HarnessId, type MeshSync, type NodeRecord, type Pubkey, type RpcClient, type ThreadMeta, type TurnStatus,
} from '@patisserie/core'

import type { MeshdConfig } from './config'
import { sleep } from './platform'
import type { Spawner } from './spawn'
import type { Threads } from './threads/threads'

/*
 * Threads that start threads. An agent runs `meshd spawn-thread "<prompt>"`: its meshd asks a node
 * (its own spawner by default, or any node it's linked to) to start a thread, which runs on its own,
 * in a container of its own where the node starts them, and is shown in the app beside its parent.
 * When one of its turns ends, the new thread reports back: its last reply arrives in the parent
 * thread as a message to the agent. With `--wait`, the command waits for the reply instead.
 */

export type DelegationDeps = {
  me: Pubkey
  config: MeshdConfig
  mesh: MeshSync
  threads: Threads
  spawner?: Spawner
  rpc: (node: Pubkey) => Promise<RpcClient<Api>>
}

/** How often `--wait` looks in on the thread it started */
const POLL_MS = 3_000
/** How long a report back keeps trying to reach the parent's node */
const REPORT_ATTEMPTS = 5
const REPORT_RETRY_MS = 5_000
/** A report back is cut to this much of the reply; the agent can read the rest */
const REPORT_LIMIT = 8_000

export const SPAWN_USAGE = `Usage: meshd spawn-thread [options] <prompt…>   (or a prompt on stdin with -)
  --on <node>        where it runs: a node you're linked to (default: this node's spawner, or this node)
  --harness <id>     claude, codex or pi (default: this thread's)
  --model <id>       the model (default: this thread's, when the harness is the same)
  --cwd <path>       the folder, as that node names it (default: this thread's folder, or that node's workspace)
  --title <text>     what the app calls it (default: the prompt's first line)
  --wait             wait for it to finish and print its reply, instead of being told when it does`

type SpawnArgs = { on?: string; harness?: HarnessId; model?: string; cwd?: string; title?: string; wait: boolean; prompt: string }

export class Delegation {
  private readonly deps: DelegationDeps

  public constructor(deps: DelegationDeps) {
    this.deps = deps
  }

  /** `thread.delegate`: start a thread for another node's agent (or our own) */
  public async start(request: DelegatedThread, caller: Pubkey, admin: boolean): Promise<{ node: Pubkey; threadId: string }> {
    const { me, mesh, spawner, threads, config } = this.deps
    const view = mesh.view
    const child = view.nodes.get(caller)?.parent === me
    if (caller !== me && !admin && !child && !view.linked(caller, me)) {
      throw RpcError.forbidden('Only nodes linked to this one can start threads on it')
    }
    if (spawner && view.spawners.has(me)) {
      // A host folder: the one the asking container works in, when it's one of ours
      const cwd = request.cwd ?? (child ? await spawner.folderOf(caller) : undefined) ?? config.workspace
      const spawned = await spawner.spawnThread({ ...request, cwd })
      return { node: spawned.node, threadId: spawned.threadId }
    }
    const meta = threads.create({ ...request, cwd: request.cwd ?? config.workspace }, caller)
    return { node: me, threadId: meta.id }
  }

  /** `thread.read`: a thread's summary and latest reply, for an admin or the node of the thread that started it */
  public read(threadId: string, caller: Pubkey, admin: boolean): { meta: ThreadMeta; result: string } {
    const meta = this.deps.threads.meta(threadId)
    if (!meta) throw RpcError.notFound(`No thread ${threadId} on this node`)
    if (!admin && meta.parent?.node !== caller) throw RpcError.forbidden()
    return { meta, result: meta.preview }
  }

  /** `thread.childDone`: a thread one of ours started has finished a turn. Only that thread's node is believed */
  public childDone(params: { threadId: string; child: string; status: TurnStatus; result: string }, caller: Pubkey): void {
    const { threads } = this.deps
    const parent = threads.meta(params.threadId)
    const child = parent?.children?.find((entry) => entry.threadId === params.child)
    if (!parent || !child || child.node !== caller) throw RpcError.forbidden('That thread wasn’t started from here')
    threads.notify(parent.id, report(child.title, child.threadId, this.nodeName(caller), params.status, params.result), caller)
  }

  /** A turn ended here: if another thread started this one and wants to hear, tell it */
  public turnEnded(meta: ThreadMeta, status: TurnStatus): void {
    const parent = meta.parent
    if (!parent?.notify) return
    const params = { threadId: parent.threadId, child: meta.id, status, result: meta.preview.slice(0, REPORT_LIMIT) }
    void (async () => {
      for (let attempt = 1; attempt <= REPORT_ATTEMPTS; attempt++) {
        try {
          if (parent.node === this.deps.me) return this.childDone(params, this.deps.me)
          const client = await this.deps.rpc(parent.node)
          try {
            return await client.call('thread.childDone', params)
          } finally {
            client.close()
          }
        } catch (error) {
          if (error instanceof RpcError && error.code !== -32603) return console.warn(`The thread that started ${meta.id} turned its report down: ${error.message}`)
          if (attempt === REPORT_ATTEMPTS) return console.warn(`Couldn’t report back to the thread that started ${meta.id}: ${error instanceof Error ? error.message : error}`)
          await sleep(REPORT_RETRY_MS)
        }
      }
    })()
  }

  /** `meshd spawn-thread …`, from the agent of thread `from` */
  public async spawnCommand(from: string | undefined, argv: string[]): Promise<string> {
    const { me, config, threads } = this.deps
    const args = parseSpawnArgs(argv)
    const parent = from ? threads.meta(from) : undefined
    if (!parent) throw new Error('spawn-thread works from inside a thread: run it from the agent’s shell')

    const target = args.on ? this.resolve(args.on).subject : config.parent ?? me
    const harness = args.harness ?? parent.harness
    const request: DelegatedThread = {
      threadId: crypto.randomUUID(),
      harness,
      model: args.model ?? (harness === parent.harness ? parent.model : undefined),
      effort: harness === parent.harness ? parent.effort : undefined,
      approval: parent.approval,
      input: [{ type: 'text', text: args.prompt }],
      // On this node, the parent's folder is a path it knows; elsewhere, that node decides
      cwd: args.cwd ?? (target === me ? parent.cwd : undefined),
      parent: { node: me, threadId: parent.id, notify: !args.wait },
    }

    const started = target === me ? await this.start(request, me, true) : await this.call(target, (client) => client.call('thread.delegate', request))
    const title = args.title ?? titleOf(args.prompt)
    threads.addChild(parent.id, { node: started.node, threadId: started.threadId, title, createdAt: Date.now() })
    const where = started.node === me ? 'this node' : this.nodeName(target)

    if (!args.wait) {
      return [
        `Started thread “${title}” (${started.threadId}) on ${where}. It runs on its own; when it finishes, its reply arrives here as a message.`,
        `Check on it any time with \`meshd thread-status ${started.threadId}\`.`,
      ].join(' ')
    }
    const { meta, result } = await this.waitFor(started.node, started.threadId)
    return `Thread “${title}” (${started.threadId}) on ${where} ${meta.lastTurn ?? 'finished'}:\n\n${result || '(no reply)'}`
  }

  /** `meshd thread-status <id>`, for a thread this thread started */
  public async statusCommand(from: string | undefined, argv: string[]): Promise<string> {
    const [threadId] = argv
    const parent = from ? this.deps.threads.meta(from) : undefined
    if (!threadId) {
      const children = parent?.children ?? []
      if (children.length === 0) return 'This thread hasn’t started any threads.'
      return children.map((child) => `${child.threadId}  ${child.title}  (on ${this.nodeName(child.node)})`).join('\n')
    }
    const child = parent?.children?.find((entry) => entry.threadId === threadId)
    if (!child) throw new Error(`This thread didn’t start a thread ${threadId}; run \`meshd thread-status\` to list the ones it did`)
    const { meta, result } = await this.readOn(child.node, threadId)
    const state = meta.activity === 'idle' ? (meta.lastTurn ?? 'not started') : `working (${meta.activity.replace('_', ' ')})`
    return `“${meta.title}” on ${this.nodeName(child.node)}: ${state}\n\n${result || '(no reply yet)'}`
  }

  /** Until the thread exists and its first turn has ended */
  private async waitFor(node: Pubkey, threadId: string): Promise<{ meta: ThreadMeta; result: string }> {
    for (;;) {
      await sleep(POLL_MS)
      try {
        const read = await this.readOn(node, threadId)
        if (read.meta.activity === 'idle' && read.meta.lastTurn) return read
      } catch {
        // Still starting (its container is coming up), or briefly unreachable: look again
      }
    }
  }

  private readOn(node: Pubkey, threadId: string): Promise<{ meta: ThreadMeta; result: string }> {
    if (node === this.deps.me) return Promise.resolve(this.read(threadId, this.deps.me, true))
    return this.call(node, (client) => client.call('thread.read', { threadId }))
  }

  private async call<T>(node: Pubkey, action: (client: RpcClient<Api>) => Promise<T>): Promise<T> {
    const client = await this.deps.rpc(node)
    try {
      return await action(client)
    } finally {
      client.close()
    }
  }

  private nodeName(node: Pubkey): string {
    return node === this.deps.me ? 'this node' : this.deps.mesh.view.nodes.get(node)?.name ?? node.slice(0, 12)
  }

  /** A node's name or key, among the ones this node may start threads on */
  private resolve(target: string): NodeRecord {
    const nodes = [...this.deps.mesh.view.nodes.values()]
    let wanted: Pubkey | undefined
    try {
      wanted = parsePubkey(target)
    } catch {
      wanted = undefined
    }
    const simple = simplify(target.replace(/\.mesh$/, ''))
    const matches = wanted ? nodes.filter((node) => node.subject === wanted) : nodes.filter((node) => simplify(node.name) === simple)
    if (matches.length === 1) return matches[0]!
    const names = this.candidates().map((node) => node.name).join(', ') || 'none'
    throw new Error(matches.length === 0
      ? `No node called ${target}. Nodes this thread can start threads on: ${names}.`
      : `More than one node is called ${target}; use its key instead.`)
  }

  /** Nodes running harnesses that this one is linked to, plus its spawner: where its agent can start threads */
  public candidates(): NodeRecord[] {
    const { me, mesh, config } = this.deps
    const view = mesh.view
    return [...view.nodes.values()].filter((node) => node.subject !== me
      && node.capabilities.some((capability) => capability.startsWith('harness:'))
      && (node.subject === config.parent || view.linked(me, node.subject)))
  }
}

/** The message a parent thread's agent gets when a thread it started finishes a turn */
export function report(title: string, threadId: string, where: string, status: TurnStatus, result: string): string {
  const how = status === 'completed' ? 'finished' : status === 'interrupted' ? 'was stopped' : 'failed'
  return [
    `[Thread “${title}” (${threadId}) on ${where} ${how}. Its reply:]`,
    '',
    result.trim() || '(no reply)',
    '',
    `[Send it more work from the app; \`meshd thread-status ${threadId}\` shows where it is.]`,
  ].join('\n')
}

export function parseSpawnArgs(argv: string[]): SpawnArgs {
  const args: Partial<SpawnArgs> & { wait: boolean } = { wait: false }
  const words: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    const value = () => {
      const next = argv[++index]
      if (next === undefined) throw new Error(`${arg} needs a value\n\n${SPAWN_USAGE}`)
      return next
    }
    switch (arg) {
      case '--on': args.on = value(); break
      case '--harness': {
        const harness = value()
        if (!['claude', 'codex', 'pi'].includes(harness)) throw new Error(`--harness takes claude, codex or pi, not ${harness}`)
        args.harness = harness as HarnessId
        break
      }
      case '--model': args.model = value(); break
      case '--cwd': args.cwd = value(); break
      case '--title': args.title = value(); break
      case '--wait': args.wait = true; break
      case '--': words.push(...argv.slice(index + 1)); index = argv.length; break
      default:
        if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n\n${SPAWN_USAGE}`)
        words.push(arg)
    }
  }
  const prompt = words.join(' ').trim()
  if (!prompt) throw new Error(`What should the thread do?\n\n${SPAWN_USAGE}`)
  return { ...args, prompt }
}

function titleOf(prompt: string): string {
  const line = prompt.trim().split('\n')[0] ?? ''
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || 'New thread'
}

const simplify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '')
