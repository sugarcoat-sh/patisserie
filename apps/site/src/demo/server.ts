import {
  eventsChannel, pageCall, RpcError, serveRpc, skillHeader, summarize, THREADS_CHANNEL, turnUsage, USAGE_CHANNEL,
  type Activity, type Api, type Channel, type Envelope, type FileChange, type FsEntry, type Handlers, type HarnessInfo, type HarnessLimits, type LimitsHistory, type Item,
  type LiveEvent, type NewThread, type PeerInfo, type Pubkey, type Question, type QuestionAnswers, type StreamMessage, type ThreadEvent, type ThreadMeta,
  type ThreadsMessage, type TurnUsage, type Usage, type UsageNews, type UserInput,
} from '@patisserie/core'

/*
 * A server that isn't there: it answers the app over the same RPC methods and channels a real one
 * does (typed by core's `Api`, so it stops compiling when that changes), and its agents are scripts
 * (`Performer`). Nothing runs, and nothing leaves the page.
 */

/** What an agent does in a turn */
export type Script = (agent: Performer, input: string) => Promise<void>

/** A Nostr key is 32 bytes: made-up nodes only need to look like one */
const madeUpKey = (): Pubkey => [...crypto.getRandomValues(new Uint8Array(32))].map((byte) => byte.toString(16).padStart(2, '0')).join('')

type Turn = { id: string; stop: AbortController }

export class DemoThread {
  public meta: ThreadMeta
  public readonly folder: string | undefined
  public readonly events: Envelope[] = []
  /** Items under way, with what has streamed so far */
  public readonly live = new Map<string, Item>()
  public readonly watchers = new Set<Channel>()
  /** The files each turn changed */
  public readonly changes = new Map<string, FileChange[]>()
  public turn: Turn | null = null
  /** Whoever waits for the user: an approval or an answer, by its id */
  public readonly waiting = new Map<string, (answer: unknown) => void>()
  private readonly onchange: (thread: DemoThread) => void

  public constructor(meta: ThreadMeta, folder: string | undefined, onchange: (thread: DemoThread) => void) {
    this.meta = meta
    this.folder = folder
    this.onchange = onchange
  }

  /** Keep an event, and tell whoever follows the thread */
  public record(event: ThreadEvent, ts = Date.now()): void {
    const envelope = { ...event, seq: this.events.length + 1, threadId: this.meta.id, ts } as Envelope
    this.events.push(envelope)
    if (envelope.type === 'item.started') this.live.set(envelope.item.id, envelope.item)
    if (envelope.type === 'item.completed') this.live.delete(envelope.item.id)
    this.meta = summarize(this.meta, envelope)
    this.send(envelope)
    this.onchange(this)
  }

  /** It was started by another thread's agent */
  public belongTo(parent: ThreadMeta['parent']): void {
    this.meta = { ...this.meta, parent }
    this.onchange(this)
  }

  /** What only streams: text as it's written, what the agent is doing */
  public stream(event: LiveEvent): void {
    if (event.type === 'thread.activity') {
      if (this.meta.activity === event.activity) return
      this.meta = { ...this.meta, activity: event.activity }
      this.onchange(this)
    } else {
      const item = this.live.get(event.itemId)
      if (item) this.live.set(item.id, { ...item, [event.field]: ((item as Record<string, unknown>)[event.field] ?? '') + event.chunk } as Item)
    }
    this.send(event)
  }

  public watch(channel: Channel): void {
    channel.onmessage = (data) => {
      const { sinceSeq } = JSON.parse(String(data)) as { sinceSeq: number }
      for (const event of this.events) if (event.seq > sinceSeq) void channel.send(JSON.stringify(event))
      const snapshot: StreamMessage = { type: 'snapshot', items: [...this.live.values()], activity: this.meta.activity }
      void channel.send(JSON.stringify(snapshot))
      this.watchers.add(channel)
    }
    void channel.closed.then(() => this.watchers.delete(channel))
  }

  private send(message: StreamMessage): void {
    for (const channel of this.watchers) channel.send(JSON.stringify(message)).catch(() => {})
  }
}

/** The user stopped the turn */
class Stopped extends Error {}

/**
 * An agent, acting out a turn. `past`: when a turn that's already over began: it plays at once, with the
 * clock moved on by as long as each thing would have taken
 */
export class Performer {
  private readonly thread: DemoThread
  private readonly turn: Turn
  private clock: number | null
  private readonly pace: number
  private readonly pages: Map<string, string>
  public readonly usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 }

  public constructor(thread: DemoThread, turn: Turn, pages: Map<string, string>, { past, pace = 1 }: { past?: number; pace?: number } = {}) {
    this.thread = thread
    this.turn = turn
    this.pages = pages
    this.clock = past ?? null
    this.pace = pace
  }

  public get now(): number {
    return this.clock ?? Date.now()
  }

  public async wait(ms: number): Promise<void> {
    if (this.clock !== null) return void (this.clock += ms)
    const { signal } = this.turn.stop
    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Stopped())
      const timer = setTimeout(resolve, ms / this.pace)
      signal.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new Stopped())
      }, { once: true })
    })
  }

  public async think(text: string, ms = 1_400): Promise<void> {
    this.activity('thinking')
    const item = this.start({ kind: 'reasoning', text: '' })
    await this.write(item.id, text, ms)
    this.finish({ ...item, text } as Item)
    this.usage.outputTokens += tokens(text)
  }

  public async say(text: string): Promise<void> {
    this.activity('thinking')
    const item = this.start({ kind: 'assistant_message', text: '' })
    await this.write(item.id, text, Math.min(5_000, text.length * 9))
    this.finish({ ...item, text } as Item)
    this.usage.outputTokens += tokens(text)
  }

  /** Run a command; `ask`: only once the user allows it. False when they don't */
  public async run(command: string, output: string, { ms = 1_200, exitCode = 0, ask = false }: { ms?: number; exitCode?: number; ask?: boolean } = {}): Promise<boolean> {
    this.activity('running_tool')
    const item = this.start({ kind: 'command', command, output: '' })
    if (ask && !(await this.allowed(item.id, { tool: 'Bash', input: { command } }))) {
      this.record({ type: 'item.completed', turnId: this.turn.id, item: { ...item, status: 'failed', output: 'Not allowed by the user' } as Item })
      return false
    }
    await this.write(item.id, output, ms, 'output', '\n')
    this.finish({ ...item, output, exitCode, ...(exitCode ? { status: 'failed' } : {}) } as Item)
    this.usage.inputTokens += tokens(output)
    return true
  }

  public async use(name: string, input: Record<string, unknown>, output = '', ms = 380): Promise<void> {
    this.activity('running_tool')
    const item = this.start({ kind: 'tool_call', name, input })
    await this.wait(ms)
    this.finish({ ...item, output } as Item)
  }

  public async read(...paths: string[]): Promise<void> {
    for (const path of paths) await this.use('Read', { file_path: path })
  }

  public async edit(path: string, diff: string, op: FileChange['op'] = 'modify'): Promise<void> {
    this.activity('running_tool')
    const changes = [{ path, op, diff }]
    const item = this.start({ kind: 'file_change', changes })
    await this.wait(650)
    this.finish(item)
    this.thread.changes.set(this.turn.id, [...(this.thread.changes.get(this.turn.id) ?? []), ...changes])
  }

  public async plan(steps: Extract<Item, { kind: 'plan' }>['steps']): Promise<void> {
    this.finish(this.start({ kind: 'plan', steps }))
    await this.wait(200)
  }

  /** Show a page, as `meshd show-page` does */
  public async show(title: string, html: string): Promise<void> {
    const path = `/var/lib/meshd/pages/${this.thread.meta.id}/${crypto.randomUUID()}.html`
    this.pages.set(path, html)
    this.record({ type: 'item.completed', turnId: this.turn.id, item: pageCall(crypto.randomUUID(), { path, title, source: `/workspace/${title}.html` }) })
    await this.wait(400)
  }

  /** Ask the user, and wait for the answer: what they picked or wrote, by question */
  public async ask(...questions: Question[]): Promise<QuestionAnswers> {
    const requestId = crypto.randomUUID()
    this.record({ type: 'question.asked', requestId, questions, turnId: this.turn.id })
    return await this.answered<QuestionAnswers>(requestId)
  }

  /** Another thread, started by this one's agent */
  public parentOf(child: DemoThread): void {
    const { meta } = this.thread
    child.belongTo({ node: meta.node, threadId: meta.id, notify: true })
    this.record({ type: 'thread.updated', patch: { children: [...(meta.children ?? []), { node: child.meta.node, threadId: child.meta.id, title: child.meta.title, createdAt: this.now }] } })
  }

  public record(event: ThreadEvent): void {
    this.thread.record(event, this.now)
  }

  private activity(activity: Activity): void {
    if (this.clock === null) this.thread.stream({ type: 'thread.activity', activity })
  }

  private start(item: Record<string, unknown> & { kind: Item['kind'] }): Item {
    const started = { ...item, id: crypto.randomUUID(), status: 'in_progress' } as unknown as Item
    this.record({ type: 'item.started', turnId: this.turn.id, item: started })
    return started
  }

  private finish(item: Item): void {
    this.record({ type: 'item.completed', turnId: this.turn.id, item: { ...item, status: item.status === 'failed' ? 'failed' : 'completed' } })
  }

  /** Stream `text` over `ms`, a few words (or lines) at a time */
  private async write(itemId: string, text: string, ms: number, field: 'text' | 'output' = 'text', by = ' '): Promise<void> {
    if (this.clock !== null) return void (this.clock += ms)
    const pieces = text.split(by).map((piece, index, all) => (index < all.length - 1 ? piece + by : piece))
    const each = by === ' ' ? 2 : 1
    for (let at = 0; at < pieces.length; at += each) {
      await this.wait((ms * each) / pieces.length)
      this.thread.stream({ type: 'item.delta', itemId, field, chunk: pieces.slice(at, at + each).join('') })
    }
  }

  private async allowed(itemId: string, request: { tool: string; input: unknown }): Promise<boolean> {
    const approvalId = crypto.randomUUID()
    this.record({ type: 'approval.requested', turnId: this.turn.id, approvalId, itemId, request })
    return (await this.answered<string>(approvalId)) === 'allow'
  }

  private answered<T>(id: string): Promise<T> {
    const { signal } = this.turn.stop
    return new Promise<T>((resolve, reject) => {
      this.thread.waiting.set(id, resolve as (answer: unknown) => void)
      signal.addEventListener('abort', () => reject(new Stopped()), { once: true })
    }).finally(() => this.thread.waiting.delete(id))
  }
}

const tokens = (text: string) => Math.ceil(text.length / 4)

export type DemoServerOptions = {
  id: Pubkey
  name: string
  /** Where its folders are, as `fs.list` shows them: path → what's in it */
  folders: Record<string, FsEntry[]>
  workspace: string
  harnesses: HarnessInfo[]
  limits: HarnessLimits[]
  /** How they came to be so, for the Usage page's chart */
  limitsHistory?: LimitsHistory[]
  /** What the agents of new threads, and of threads written to, do */
  improvise: Script
  /** How many times faster than usual its agents work */
  pace?: number
}

/** What's in any git repository, as far as these servers go */
const SKILLS = [
  { path: 'skills/release-notes', content: '---\nname: release-notes\ndescription: Writes release notes from the commits since the last tag. Use when cutting a release.\n---\n\nRead `git log` since the last tag, group what users will notice, and leave out the rest.\n' },
  { path: 'skills/slow-queries', content: '---\nname: slow-queries\ndescription: Finds and fixes slow Postgres queries. Use when an endpoint is slow and the database is why.\n---\n\nRun `explain (analyze, buffers)` first. Never add an index before you have a plan that needs it.\n' },
]
const header = (content: string) => {
  const { name = '', description = '' } = skillHeader(content)
  return { name, description }
}

export class DemoServer {
  public readonly id: Pubkey
  public readonly threads = new Map<string, DemoThread>()
  /** Turns from before the threads that are there, for the Usage page */
  public readonly pastUsage: TurnUsage[] = []
  private readonly options: DemoServerOptions
  private readonly pages = new Map<string, string>()
  private readonly listeners = new Set<Channel>()
  /** Those told what's used */
  private readonly counting = new Set<Channel>()
  /** The version of the vault it was given */
  private vault = { vaultRevision: 0, skillsRevision: 0 }

  public constructor(options: DemoServerOptions) {
    this.id = options.id
    this.options = options
  }

  public get info(): PeerInfo {
    const { name, harnesses, workspace } = this.options
    return {
      name, harnesses, workspace, version: '0.1.0', isolated: true, credentials: ['CLAUDE_CODE_OAUTH_TOKEN'], secrets: ['NPM_TOKEN'], files: [], ...this.vault,
      capabilities: ['spawn', 'children', 'ssh', 'relay', 'secrets', 'files', 'mcp', 'skills', 'limits', 'limits-history', 'usage', 'usage-live', 'scratch', 'resend', ...harnesses.map(({ id }) => `harness:${id}` as const)],
    }
  }

  /** What's on the other end of a channel the app opened */
  public accept(channel: Channel): void {
    if (channel.label === 'control') return serveRpc<Api, null>(channel, this.handlers as Handlers<Api, null>, null)
    if (channel.label === THREADS_CHANNEL) {
      this.listeners.add(channel)
      void channel.closed.then(() => this.listeners.delete(channel))
      for (const thread of this.threads.values()) void channel.send(JSON.stringify(this.listing(thread)))
      return
    }
    if (channel.label === USAGE_CHANNEL) {
      this.counting.add(channel)
      void channel.closed.then(() => this.counting.delete(channel))
      void channel.send(JSON.stringify({ limits: this.options.limits, history: this.options.limitsHistory ?? [], turns: this.used() } satisfies UsageNews))
      return
    }
    const thread = [...this.threads.values()].find(({ meta }) => eventsChannel(meta.id) === channel.label)
    if (thread) thread.watch(channel)
    else channel.close()
  }

  /** A thread, before anything has happened in it */
  public open(request: Pick<NewThread, 'threadId' | 'harness'> & Partial<NewThread> & { title: string }, at = Date.now()): DemoThread {
    const thread = new DemoThread({
      id: request.threadId, title: request.title, titleSource: 'harness', cwd: '/workspace', harness: request.harness, model: request.model, effort: request.effort,
      ...(request.scratch ? { scratch: true } : {}), approval: request.approval ?? 'risky', node: madeUpKey(), createdAt: at, updatedAt: at, headSeq: 0,
      activity: 'idle', preview: '', archived: false, messageIds: true, modelRevision: 1, switchableHarnesses: this.options.harnesses.map(({ id }) => id),
    }, request.scratch ? undefined : request.cwd, (changed) => this.tell(this.listing(changed)))
    this.threads.set(thread.meta.id, thread)
    thread.record({ type: 'thread.created', thread: thread.meta }, at)
    return thread
  }

  /** The user says something, and the agent does as its script says. Settles once the turn is over */
  public async play(thread: DemoThread, input: UserInput[], script: Script, { turnId = crypto.randomUUID(), past }: { turnId?: string; past?: number } = {}): Promise<void> {
    const turn: Turn = { id: turnId, stop: new AbortController() }
    const agent = new Performer(thread, turn, this.pages, { past, pace: this.options.pace })
    thread.turn = turn
    agent.record({ type: 'turn.started', turnId, input, basedOn: thread.meta.headSeq, by: this.id })
    agent.record({ type: 'item.completed', turnId, item: { id: turnId, kind: 'user_message', status: 'completed', content: input } })
    const text = input.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ')
    let status: 'completed' | 'interrupted' = 'completed'
    try {
      await agent.wait(500)
      await script(agent, text)
    } catch (error) {
      if (!(error instanceof Stopped)) throw error
      status = 'interrupted'
      for (const item of thread.live.values()) agent.record({ type: 'item.completed', turnId, item: { ...item, status: 'failed' } })
    }
    thread.turn = null
    const { usage } = agent
    usage.inputTokens += 2_400
    usage.cacheReadTokens = 38_000 + usage.outputTokens * 40
    usage.costUsd = usage.inputTokens * 5e-6 + usage.outputTokens * 25e-6 + usage.cacheReadTokens * 5e-7
    const { model } = thread.meta
    agent.record({ type: 'turn.completed', turnId, status, usage: model ? { ...usage, models: { [model]: usage } } : usage })
    for (const channel of this.counting) channel.send(JSON.stringify({ turns: this.used() } satisfies UsageNews)).catch(() => {})
    const context = (thread.meta.context?.tokens ?? 21_000) + usage.inputTokens + usage.outputTokens
    agent.record({ type: 'thread.updated', patch: { context: { tokens: context, window: 200_000, compactAt: 167_000 } } })
  }

  private listing(thread: DemoThread): ThreadsMessage {
    return { type: 'threads', node: thread.meta.node, threads: [thread.meta], ...(thread.folder ? { folder: thread.folder } : {}) }
  }

  private tell(message: ThreadsMessage): void {
    for (const channel of this.listeners) channel.send(JSON.stringify(message)).catch(() => {})
  }

  /** What every turn used, all of them each time: there are few */
  private used(): NonNullable<UsageNews['turns']> {
    const turns = [...this.pastUsage, ...[...this.threads.values()].flatMap(({ events, meta }) => turnUsage(events, meta))]
    return { turns, cursor: String(turns.length), all: true }
  }

  private find(threadId: string): DemoThread {
    const thread = this.threads.get(threadId)
    if (!thread) throw RpcError.notFound('No such thread')
    return thread
  }

  private answer(threadId: string, id: string, answer: unknown): void {
    this.find(threadId).waiting.get(id)?.(answer)
  }

  /** The methods the app calls that have something to say here. For any other it hears what an older server says: no such method */
  private readonly handlers: Partial<Handlers<Api, null>> = {
    'peer.ping': () => null,
    'peer.info': () => this.info,
    'creds.push': ({ revision = 0, skillsRevision = this.vault.skillsRevision }) => void (this.vault = { vaultRevision: revision, skillsRevision }),
    'skills.find': () => ({ commit: '4f1c2d9a7b3e5f60718293a4b5c6d7e8f9012345', skills: SKILLS.map(({ path, content }) => ({ path, ...header(content), bytes: content.length })) }),
    'skills.read': ({ path }) => ({ files: SKILLS.filter((skill) => skill.path === path).map(({ content }) => ({ path: 'SKILL.md', content })) }),
    'push.presence': () => {},
    'harness.limits': () => this.options.limits,
    'harness.limits.history': () => this.options.limitsHistory ?? [],
    'usage.turns': ({ after = 0 }) => {
      const { turns } = this.used()
      return { turns: turns.slice(after), cursor: turns.length }
    },
    'fs.list': ({ path }) => {
      const entries = this.options.folders[path.replace(/(.)\/+$/, '$1')]
      if (!entries) throw RpcError.notFound('No such folder')
      return { path, entries }
    },
    'fs.read': ({ path }) => {
      const text = this.pages.get(path)
      if (text === undefined) throw RpcError.notFound('This is a demo: that file isn’t really there')
      return { path, text, size: text.length, modifiedAt: Date.now(), truncated: false, binary: false, offset: 0 }
    },
    'spawn.list': () => [...this.threads.values()].map(({ meta, folder }) => ({ node: meta.node, threadId: meta.id, state: 'running' as const, folder })),
    'spawn.thread': (request) => {
      const text = request.input.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ')
      const thread = this.open({ ...request, title: text.split('\n')[0]!.slice(0, 60) || 'New thread' })
      void this.play(thread, request.input, this.options.improvise)
      return { node: thread.meta.node, threadId: thread.meta.id, state: 'running', folder: thread.folder }
    },
    'turn.send': ({ threadId, turnId, input, selection }) => {
      const thread = this.find(threadId)
      if (thread.events.some((event) => 'item' in event && event.item.id === turnId)) return { ok: true }
      if (selection) thread.record({ type: 'thread.updated', patch: { ...selection, modelRevision: (thread.meta.modelRevision ?? 0) + 1 } })
      // Into the turn that's running, where the script won't hear it; or the next one
      if (thread.turn) thread.record({ type: 'item.completed', turnId: thread.turn.id, item: { id: turnId, kind: 'user_message', status: 'completed', content: input } })
      else void this.play(thread, input, this.options.improvise, { turnId })
      return { ok: true }
    },
    'turn.interrupt': ({ threadId }) => this.find(threadId).turn?.stop.abort(),
    'thread.diff': ({ threadId, turnId }) => ({ files: this.find(threadId).changes.get(turnId ?? '') ?? [] }),
    'thread.update': ({ threadId, archived, title }) => {
      const thread = this.find(threadId)
      thread.record({ type: 'thread.updated', patch: { ...(archived === undefined ? {} : { archived }), ...(title ? { title, titleSource: 'user' as const } : {}) } })
      return thread.meta
    },
    'thread.delete': ({ threadId }) => {
      const thread = this.threads.get(threadId)
      if (!thread) return
      thread.turn?.stop.abort()
      this.threads.delete(threadId)
      this.tell({ type: 'threads', node: thread.meta.node, threads: [], deleted: [{ id: threadId, deletedAt: Date.now() }] })
    },
    'approval.respond': ({ threadId, approvalId, decision }) => {
      this.find(threadId).record({ type: 'approval.resolved', approvalId, decision, by: this.id })
      this.answer(threadId, approvalId, decision)
    },
    'question.answer': ({ threadId, requestId, ...answers }) => {
      this.find(threadId).record({ type: 'question.answered', requestId, by: this.id, ...answers })
      this.answer(threadId, requestId, answers)
    },
    'page.state': ({ threadId, itemId, state }) => this.find(threadId).record({ type: 'page.state', itemId, state, by: this.id }),
  }
}
