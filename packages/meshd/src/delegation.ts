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
 * in a container of its own where the node starts them, and is reached in the app from its parent.
 * When one of its turns ends, the new thread reports back: its last reply arrives in the parent
 * thread as a message to the agent. With `--wait`, the command waits for the reply instead.
 * `meshd send-thread <id> "<message>"` gives a thread it started more to do, so one thread can be
 * kept at a task (a remote machine being debugged, say) rather than a new one started for each step.
 * It reports back the same way, or with `--wait` the command waits for the reply.
 */

export type DelegationDeps = {
  me: Pubkey
  config: MeshdConfig
  mesh: MeshSync
  threads: Threads
  spawner?: Spawner
  rpc: (node: Pubkey) => Promise<RpcClient<Api>>
}

/** JSON-RPC's unknown method: a node from before `thread.message` */
const METHOD_NOT_FOUND = -32601
/** How often `--wait` looks in on the thread it started */
const POLL_MS = 3_000
/** How long a report back keeps trying to reach the parent's node */
const REPORT_ATTEMPTS = 5
const REPORT_RETRY_MS = 5_000
/** A report back is cut to this much of the reply; the agent can read the rest */
const REPORT_LIMIT = 8_000

export const SEND_USAGE = `Usage: meshd send-thread [--wait] <id> <message…>   (or a message on stdin with -)
  Give a thread this one started more to do (\`meshd thread-status\` lists them). It reports back when
  the turn ends, as a message here; with --wait, this waits for the reply and prints it instead`

export const SPAWN_USAGE = `Usage: meshd spawn-thread [options] <prompt…>   (or a prompt on stdin with -)
  --on <node>        where it runs: a node you're linked to (default: this node's spawner, or this node)
  --harness <id>     claude, codex, pi or antigravity (default: this thread's)
  --model <id>       the model (default: this thread's, when the harness is the same)
  --cwd <path>       the folder, as that node names it (default: this thread's folder, or that node's workspace)
  --no-folder        no folder of the user's: an empty one of its own, to answer questions or work on other nodes
                     (the default for a thread that has none itself, unless --on names another node)
  --title <text>     what the app calls it (default: the prompt's first line)
  --wait             wait for it to finish and print its reply, instead of being told when it does`

type SpawnArgs = { on?: string; harness?: HarnessId; model?: string; cwd?: string; noFolder?: boolean; title?: string; wait: boolean; prompt: string }
type SendArgs = { threadId: string; wait: boolean; text: string }

export class Delegation {
  private readonly deps: DelegationDeps
  /**
   * Turns here that a message from the parent thread landed in, and whether they report back: the
   * sender's say (it may be waiting for the reply itself), over how the thread was started. In memory:
   * a turn doesn't outlast meshd
   */
  private readonly reporting = new Map<string, boolean>()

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
      // A host folder: the one the asking container works in, when it's one of ours. One of ours
      // with no folder (scratch) starts threads with none either, unless it names one
      const asking = child && request.cwd === undefined ? await spawner.childOf(caller) : undefined
      if (request.scratch || asking?.scratch) {
        const spawned = await spawner.spawnThread({ ...request, cwd: '', scratch: true })
        return { node: spawned.node, threadId: spawned.threadId }
      }
      const cwd = request.cwd ?? asking?.folder ?? config.workspace
      const spawned = await spawner.spawnThread({ ...request, cwd })
      return { node: spawned.node, threadId: spawned.threadId }
    }
    const meta = threads.create({ ...request, cwd: request.scratch ? '' : request.cwd ?? config.workspace }, caller)
    return { node: me, threadId: meta.id }
  }

  /** `thread.read`: a thread's summary and latest reply, for an admin or the node of the thread that started it */
  public read(threadId: string, caller: Pubkey, admin: boolean): { meta: ThreadMeta; result: string } {
    const meta = this.deps.threads.meta(threadId)
    if (!meta) throw RpcError.notFound(`No thread ${threadId} on this node`)
    if (!admin && meta.parent?.node !== caller) throw RpcError.forbidden()
    return { meta, result: meta.preview }
  }

  /** `thread.message`: more for a thread to do, from the node of the thread that started it (or an admin) */
  public message({ threadId, text, notify }: { threadId: string; text: string; notify: boolean }, caller: Pubkey, admin: boolean): { headSeq: number } {
    const { threads } = this.deps
    const meta = threads.meta(threadId)
    if (!meta) throw RpcError.notFound(`No thread ${threadId} on this node`)
    const parent = meta.parent
    if (!admin && parent?.node !== caller) throw RpcError.forbidden('Only the thread that started this one can send it messages')
    if (!text.trim()) throw RpcError.invalid('The message is empty')
    const headSeq = meta.headSeq
    const framed = parent && parent.node === caller ? fromParent(parent.threadId, this.nodeName(caller), text, notify) : text
    // From the thread that started this one: it answers the agent's questions, as a message from the user would
    const turnId = threads.notify(threadId, framed, caller, { answers: true })
    // Two messages in one turn (the second steering it): it reports back if either wants that
    this.reporting.set(turnId, notify || (this.reporting.get(turnId) ?? false))
    return { headSeq }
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
  public turnEnded(meta: ThreadMeta, status: TurnStatus, turnId?: string): void {
    const parent = meta.parent
    const asked = turnId === undefined ? undefined : this.reporting.get(turnId)
    if (turnId !== undefined) this.reporting.delete(turnId)
    if (!parent || !(asked ?? parent.notify)) return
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
    if (args.noFolder && args.cwd !== undefined) throw new Error(`--no-folder and --cwd can’t go together\n\n${SPAWN_USAGE}`)
    // A thread with no folder starts threads with none on this node (its server's containers decide
    // that themselves), unless it names one
    const scratch = args.noFolder || (parent.scratch === true && args.cwd === undefined && target === me)
    const harness = args.harness ?? parent.harness
    const request: DelegatedThread = {
      threadId: crypto.randomUUID(),
      harness,
      model: args.model ?? (harness === parent.harness ? parent.model : undefined),
      effort: harness === parent.harness ? parent.effort : undefined,
      approval: parent.approval,
      input: [{ type: 'text', text: args.prompt }],
      ...(scratch
        ? { scratch: true }
        // On this node, the parent's folder is a path it knows; elsewhere, that node decides
        : { cwd: args.cwd ?? (target === me ? parent.cwd : undefined) }),
      parent: { node: me, threadId: parent.id, notify: !args.wait },
    }

    const started = target === me ? await this.start(request, me, true) : await this.call(target, (client) => client.call('thread.delegate', request))
    const title = args.title ?? titleOf(args.prompt)
    threads.addChild(parent.id, { node: started.node, threadId: started.threadId, title, createdAt: Date.now() })
    const where = started.node === me ? 'this node' : this.nodeName(target)

    if (!args.wait) {
      return [
        `Started thread “${title}” (${started.threadId}) on ${where}. It runs on its own; when it finishes, its reply arrives here as a message.`,
        `Check on it any time with \`meshd thread-status ${started.threadId}\`, and give it more to do with \`meshd send-thread ${started.threadId} "<message>"\`.`,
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

  /** `meshd send-thread …`, from the agent of thread `from`, to a thread it started */
  public async sendCommand(from: string | undefined, argv: string[]): Promise<string> {
    const { me, threads } = this.deps
    const args = parseSendArgs(argv)
    const parent = from ? threads.meta(from) : undefined
    if (!parent) throw new Error('send-thread works from inside a thread: run it from the agent’s shell')
    const child = parent.children?.find((entry) => entry.threadId === args.threadId)
    if (!child) throw new Error(`This thread didn’t start a thread ${args.threadId}; run \`meshd thread-status\` to list the ones it did`)

    const params = { threadId: child.threadId, text: args.text, notify: !args.wait }
    let sent: { headSeq: number }
    try {
      sent = child.node === me ? this.message(params, me, false) : await this.call(child.node, (client) => client.call('thread.message', params))
    } catch (error) {
      if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) {
        throw new Error(`${this.nodeName(child.node)} runs a meshd from before threads could be sent messages; update it, or start a new thread with \`meshd spawn-thread\``)
      }
      throw error
    }
    if (!args.wait) {
      return `Sent to “${child.title}” (${child.threadId}). When its turn ends, its reply arrives here as a message; \`meshd thread-status ${child.threadId}\` shows where it is.`
    }
    const { meta, result } = await this.waitFor(child.node, child.threadId, sent.headSeq)
    return `Thread “${child.title}” (${child.threadId}) ${meta.lastTurn ?? 'finished'}:\n\n${result || '(no reply)'}`
  }

  /**
   * Until the thread exists and its first turn has ended, or (`after`: its head when a message
   * arrived) until the turn that message landed in has. The message leaves the thread busy, steering
   * its turn or starting or queued behind one, and a queued turn starts as the one before ends: so
   * the first idle past `after` is its reply
   */
  private async waitFor(node: Pubkey, threadId: string, after?: number): Promise<{ meta: ThreadMeta; result: string }> {
    for (;;) {
      await sleep(POLL_MS)
      try {
        const read = await this.readOn(node, threadId)
        if (read.meta.activity === 'idle' && read.meta.lastTurn && (after === undefined || read.meta.headSeq > after)) return read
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
    `[Give it more to do with \`meshd send-thread ${threadId} "<message>"\`; \`meshd thread-status ${threadId}\` shows where it is.]`,
  ].join('\n')
}

/** A message from the thread that started this one, as this thread's agent gets it */
export function fromParent(threadId: string, where: string, text: string, notify: boolean): string {
  return [
    `[From the thread that started this one (${threadId}) on ${where}:]`,
    '',
    text.trim(),
    '',
    notify ? '[Your reply goes back to it when this turn ends.]' : '[It’s waiting for your reply, which goes back to it when this turn ends.]',
  ].join('\n')
}

export function parseSendArgs(argv: string[]): SendArgs {
  let wait = false
  const words: string[] = []
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!
    if (arg === '--') {
      words.push(...argv.slice(index + 1))
      break
    }
    if (arg === '--wait') wait = true
    else if (arg.startsWith('--')) throw new Error(`Unknown option ${arg}\n\n${SEND_USAGE}`)
    else words.push(arg)
  }
  const [threadId, ...rest] = words
  const text = rest.join(' ').trim()
  if (!threadId) throw new Error(`Which thread? \`meshd thread-status\` lists the ones this thread started\n\n${SEND_USAGE}`)
  if (!text) throw new Error(`What should it do?\n\n${SEND_USAGE}`)
  return { threadId, wait, text }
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
        if (!['claude', 'codex', 'pi', 'antigravity'].includes(harness)) throw new Error(`--harness takes claude, codex, pi or antigravity, not ${harness}`)
        args.harness = harness as HarnessId
        break
      }
      case '--model': args.model = value(); break
      case '--cwd': args.cwd = value(); break
      case '--no-folder': args.noFolder = true; break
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
