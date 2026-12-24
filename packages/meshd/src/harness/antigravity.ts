import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type {
  ContentBlock,
  InitializeResponse,
  McpServer,
  NewSessionResponse,
  PermissionOption,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionConfigOption,
  SessionNotification,
  ToolCall,
  ToolCallContent,
  ToolCallUpdate,
} from '@agentclientprotocol/sdk/unstable'

import type { ApprovalPolicy, Decision, EffortLevel, HarnessInfo, Item, ModelInfo, Usage, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../async-queue'
import type { ReadyMcpServer } from '../mcp'
import { agentHome } from '../thread-user'
import { startAntigravityLogin } from './antigravity-login'
import type { HarnessAdapter, HarnessEvent, HarnessSession, LoginFlow, StartOptions } from './harness'
import { imagesIn } from './images'
import type { Installer } from './installer'
import { endWith, JsonlProcess } from './jsonl-process'

/*
 * Google's Antigravity CLI (`agy`), driven through `agy acp`: the Agent Client Protocol, JSON-RPC over
 * stdio, which Google offers for editors and other third-party front ends. Only the official binary
 * runs the agent: its own sign-in, tools, system prompt and model calls. meshd only sends it the
 * user's prompts and shows what it reports, the way an editor does.
 *
 * Google's terms allow this ("Running the unmodified Antigravity harness through its supported
 * interfaces is permitted, including wrapping it with a third-party UI (for example, via Agent Client
 * Protocol)"), and forbid using its sign-in or OAuth tokens outside its runtime, modifying it, using
 * it as a raw model proxy, and sharing one person's plan between people. So meshd never reads agy's
 * credentials, never calls Google's services itself (there's no usage reading, which would need to),
 * and installs agy with Google's own install script, unchanged. Signing in is agy's too: its own
 * `agy acp --login`, or a Gemini API key from the vault, which agy reads from its environment.
 *
 * A turn is one `session/prompt` request. A prompt sent while one runs steers it, as agy documents;
 * the turn ends when every prompt sent during it has been answered.
 */

const INSTALL_SCRIPT = 'https://antigravity.google/cli/install.sh'
const MODELS_TTL_MS = 5 * 60_000
/** Not signed in is asked again sooner: the user may be signing in (with `agy`, on the machine) */
const SIGNED_OUT_TTL_MS = 30_000
/** How long a probe may take: agy starts, creates a session to list the models, and is stopped */
const PROBE_TIMEOUT_MS = 30_000

/** JSON-RPC's and ACP's error codes */
const AUTH_REQUIRED = -32000
const METHOD_NOT_FOUND = -32601

/**
 * Model errors (a key that's refused, a quota that's spent, Google out of capacity) come back as text
 * in the reply rather than as an error, marked the same way: a line break, then a plain ⚠ (not the
 * emoji a model would write) and a space. Such a reply fails the turn with what it says
 */
const AGY_ERROR = /^\r?\n⚠ (?:agent executor error:\s*)?/

/** What agy tells the user its levels are called, in order */
const EFFORTS: Record<string, EffortLevel> = {
  none: { id: 'none', label: 'Off', description: 'Answers straight away without thinking first.' },
  minimal: { id: 'minimal', label: 'Minimal', description: 'A moment’s thought.' },
  low: { id: 'low', label: 'Low', description: 'Quick answers with a little thinking.' },
  medium: { id: 'medium', label: 'Medium', description: 'Balanced thinking for most tasks.' },
  high: { id: 'high', label: 'High', description: 'Thinks longer before acting.' },
  xhigh: { id: 'xhigh', label: 'Extra', description: 'Thinks longer still, for tricky problems.' },
  max: { id: 'max', label: 'Max', description: 'Thinks as long as it needs. Slowest; for the hardest problems.' },
}
const EFFORT_ORDER = Object.keys(EFFORTS)
/** For a model whose thinking can't be chosen: nothing is set, and agy uses its own */
const DEFAULT_EFFORT: EffortLevel = { id: 'default', label: 'Default', description: 'The model’s own setting.' }

/** `ask` uses agy's own permission rules and asks about the rest; `auto` skips asking (a flag, below) */
const MODES: Record<ApprovalPolicy, string | undefined> = { auto: undefined, risky: 'accept-edits', ask: 'default' }

/**
 * What `session/new` says beyond the stable protocol: agy still lists each model with each thinking
 * level as a model of its own (`gemini-4-neon-high`), which says which levels each model has
 */
type SessionSetup = NewSessionResponse & { models?: { availableModels?: { modelId: string; name: string }[]; currentModelId?: string } | null }

export class AntigravityHarness implements HarnessAdapter {
  public readonly id = 'antigravity'
  public readonly supports = { steer: true, approvals: true, resume: true }
  /**
   * Signing in from the app runs agy's own sign-in on this node, so it's offered only where that's
   * the sign-in its threads use (see `signsInHere`)
   */
  public readonly login?: () => Promise<LoginFlow>

  private readonly installer: Installer
  private readonly override: string[] | undefined
  private readonly signsInHere: boolean
  /** How every agy here is started: in its folder, when that isn't the agent's own ~/.gemini */
  private readonly where: Where
  /** By the API key it was read with, since that decides which models there are */
  private models: { at: number; key: string; list: ModelInfo[]; authed: boolean } | null = null

  /**
   * `signsInHere`: agy's sign-in on this node is the one its threads use: they run here, or they
   * share `dir` with it. Elsewhere (a server whose threads run in containers that don't) only a
   * Gemini API key reaches them. `dir`: the folder agy keeps its state and sign-in in (its
   * `--gemini-dir`), when it isn't the agent's own ~/.gemini. `command`: run this rather than
   * finding (or installing) agy, as tests do
   */
  public constructor(installer: Installer, { signsInHere, dir, command }: { signsInHere: boolean; dir?: string; command?: string[] }) {
    this.installer = installer
    this.override = command
    this.signsInHere = signsInHere
    this.where = whereAgy(dir)
    if (signsInHere) {
      this.login = async () => {
        const flow = await startAntigravityLogin(await this.command(), this.where)
        // What it can run changes once it's signed in
        return { ...flow, finish: (code) => flow.finish(code).finally(() => (this.models = null)) }
      }
    }
  }

  public async probe(env: Record<string, string>): Promise<HarnessInfo> {
    const installed = this.installed()
    if (!installed) void this.command().catch((error: Error) => console.warn(`Couldn’t install the Antigravity CLI: ${error.message}`))
    // Signed in here or not, its threads aren't, without a key
    const reaches = this.signsInHere || Boolean(env.GEMINI_API_KEY)
    const { list, authed } = installed && reaches ? await this.listModels(env) : { list: [], authed: false }
    return { id: 'antigravity', installed, authed, models: list, supports: this.supports }
  }

  public start(options: StartOptions): HarnessSession {
    return new AntigravitySession(this.command(), this.where, options)
  }

  private installed(): boolean {
    return Boolean(this.override) || existsSync(userInstall()) || this.installer.has('agy')
  }

  /** agy where its install script puts it for the user, else on the PATH, else installed here */
  private async command(): Promise<string[]> {
    if (this.override) return this.override
    if (existsSync(userInstall())) return [userInstall()]
    return [await this.installer.binary('agy', INSTALL_SCRIPT)]
  }

  /**
   * The models agy offers, from a session made just to ask (agy lists them nowhere else over ACP).
   * It's never prompted, so no model is called; agy leaves it out of its conversation list
   */
  private async listModels(env: Record<string, string>): Promise<{ list: ModelInfo[]; authed: boolean }> {
    const key = env.GEMINI_API_KEY ?? ''
    if (this.models && this.models.key === key && Date.now() - this.models.at < (this.models.authed ? MODELS_TTL_MS : SIGNED_OUT_TTL_MS)) return this.models
    const connection = new AcpConnection(await this.command(), { cwd: agentHome(), env: { ...process.env, ...env, ...this.where.env }, args: this.where.args })
    const timer = setTimeout(() => connection.close(), PROBE_TIMEOUT_MS)
    try {
      await connection.initialize()
      await signIn(connection, env)
      const setup = await connection.request<SessionSetup>('session/new', { cwd: agentHome(), mcpServers: [] })
      // Closed before agy is stopped, so it can put the session away (an agy without session/close refuses it)
      await connection.request('session/close', { sessionId: setup.sessionId }).catch(() => {})
      this.models = { at: Date.now(), key, list: modelsOf(setup), authed: true }
    } catch (error) {
      // Not signed in is an answer; anything else (it didn't start) is asked again next time
      if (!(error instanceof AcpError && error.code === AUTH_REQUIRED)) return { list: [], authed: false }
      this.models = { at: Date.now(), key, list: [], authed: false }
    } finally {
      clearTimeout(timer)
      connection.close()
    }
    return this.models
  }
}

/** What every agy here is started with: its arguments after the subcommand, and its environment */
export type Where = { args: string[]; env: Record<string, string> }

/**
 * agy in `dir`, when that's its folder. Its Google sign-in must then be in that folder too, for the
 * containers sharing it, not in the system's keyring (macOS's keychain, say, for a server on a Mac
 * whose threads run in containers): agy keeps it in its folder when told to, with its own switch
 * (in containers, with no keyring, it does anyway)
 */
function whereAgy(dir: string | undefined): Where {
  return dir ? { args: ['--gemini-dir', dir], env: { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' } } : { args: [], env: {} }
}

/** Where Google's install script puts agy by default, which may not be on meshd's PATH */
const userInstall = () => join(agentHome(), '.local', 'bin', 'agy')

const SIGNED_OUT = 'It isn’t signed in on this server. Sign in from Settings → Credentials, or run `agy` on the server to sign in there, or add a GEMINI_API_KEY to your credentials.'

/** A Gemini API key in the vault is agy's to use; otherwise it uses its own sign-in, if it has one */
async function signIn(connection: AcpConnection, env: Record<string, string>): Promise<void> {
  if (env.GEMINI_API_KEY) await connection.request('authenticate', { methodId: 'gemini-api-key' })
}

class AcpError extends Error {
  public readonly code: number

  public constructor(code: number, message: string) {
    super(message)
    this.code = code
  }
}

type Message = { id?: number | string; method?: string; params?: any; result?: any; error?: { code: number; message: string } }

/** `agy acp`: JSON-RPC requests both ways, and notifications */
class AcpConnection {
  public onnotification: (method: string, params: any) => void = () => {}
  /** A request from agy; whoever handles it answers with `respond`, or `refuse` */
  public onrequest: (id: number | string, method: string, params: any) => void = (id, method) => this.refuse(id, method)
  public readonly exited: Promise<string>
  public info: InitializeResponse | undefined

  private readonly process: JsonlProcess
  /** What agy said as it exited, once it has: what's asked after that fails at once */
  private exit: string | undefined
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>()

  public constructor(command: string[], options: { cwd: string; env: Record<string, string | undefined>; args?: string[] }) {
    this.process = new JsonlProcess([...command, 'acp', ...options.args ?? []], options)
    this.exited = this.process.exited
    this.process.onmessage = (message) => this.receive(message as Message)
    void this.exited.then((stderr) => {
      this.exit = stderr || 'The Antigravity CLI exited'
      for (const { reject } of this.pending.values()) reject(new Error(this.exit))
      this.pending.clear()
    })
  }

  /** Says who meshd is (a third-party client, by name) and learns what this agy can do */
  public async initialize(): Promise<void> {
    this.info = await this.request<InitializeResponse>('initialize', {
      protocolVersion: 1,
      // meshd reads and writes no files for agy, and runs no terminals: agy does its own
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'patisserie', title: 'Patisserie', version: '0.1.0' },
    })
  }

  public request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.exit !== undefined) return Promise.reject(new Error(this.exit))
    const id = this.nextId++
    this.process.send({ jsonrpc: '2.0', id, method, params })
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }

  public notify(method: string, params: unknown): void {
    this.process.send({ jsonrpc: '2.0', method, params })
  }

  public respond(id: number | string, result: unknown): void {
    this.process.send({ jsonrpc: '2.0', id, result })
  }

  public close(): void {
    this.process.kill()
  }

  public refuse(id: number | string, method: string): void {
    this.process.send({ jsonrpc: '2.0', id, error: { code: METHOD_NOT_FOUND, message: `meshd doesn't handle ${method}` } })
  }

  private receive(message: Message): void {
    if (message.method === undefined && message.id !== undefined) {
      const pending = this.pending.get(Number(message.id))
      this.pending.delete(Number(message.id))
      if (message.error) pending?.reject(new AcpError(message.error.code, message.error.message ?? 'The Antigravity CLI refused the request'))
      else pending?.resolve(message.result)
    } else if (message.method !== undefined && message.id !== undefined) {
      this.onrequest(message.id, message.method, message.params)
    } else if (message.method !== undefined) {
      this.onnotification(message.method, message.params)
    }
  }
}

/** What a session is opened with, whether it's new or picked up */
type SessionRequest = { cwd: string; mcpServers: McpServer[]; additionalDirectories?: string[]; _meta?: unknown }

/** MCP servers as ACP has them */
export const acpMcpServers = (servers: ReadyMcpServer[]): McpServer[] => servers.map(({ name, transport }) => {
  const pairs = (record: Record<string, string> = {}) => Object.entries(record).map(([name, value]) => ({ name, value }))
  return transport.type === 'stdio'
    ? { name, command: transport.command, args: transport.args ?? [], env: pairs(transport.env) }
    : { type: 'http', name, url: transport.url, headers: pairs(transport.headers) }
})

class AntigravitySession implements HarnessSession {
  public readonly events = new AsyncQueue<HarnessEvent>()
  public resumeToken: string | undefined

  private readonly ready: Promise<{ connection: AcpConnection; sessionId: string }>
  /** What ends its agy, however far it has come: `ready` is only there once the session is set up */
  private readonly closing = new AbortController()
  private readonly items = new AcpItems((event) => this.events.push(event))
  private readonly approvals = new Map<string, (decision: Decision | 'cancelled') => void>()
  /** Prompts sent this turn not answered yet: the first starts the turn, any more steer it */
  private prompts = 0
  private usage: Usage | undefined
  private error: string | undefined
  private stopReason: PromptResponse['stopReason'] | undefined
  private interrupting = false
  /** While `session/load` replays an old conversation, which meshd already has */
  private replaying = false
  /** The session is set up: before, agy exiting fails the start instead (see the constructor) */
  private connected = false

  public constructor(command: Promise<string[]>, where: Where, options: StartOptions) {
    this.resumeToken = options.resume
    this.ready = this.connect(command, where, options)
    this.ready.catch((error: Error) => {
      this.close()
      // The prompts sent meanwhile end with this, not each on its own
      this.prompts = 0
      this.events.push({ type: 'turn.ended', status: 'failed', error: `Couldn’t start Antigravity: ${error.message}` })
      this.events.end()
    })
  }

  public send(input: UserInput[]): void {
    const prompt = input.map(toContent)
    const starts = this.prompts === 0
    this.prompts++
    if (starts) {
      this.usage = undefined
      this.error = undefined
      this.stopReason = undefined
      this.events.push({ type: 'thread.activity', activity: 'requesting' })
    }
    void this.ready.then(async ({ connection, sessionId }) => {
      const response = await connection.request<PromptResponse>('session/prompt', { sessionId, prompt })
      this.answered(response)
    }).catch((error: Error) => this.answered(undefined, error.message))
  }

  public async interrupt(): Promise<void> {
    if (this.prompts === 0) return
    this.interrupting = true
    const { connection, sessionId } = await this.ready
    // Its questions go unanswered: ACP has the client answer them as cancelled
    for (const answer of this.approvals.values()) answer('cancelled')
    this.approvals.clear()
    connection.notify('session/cancel', { sessionId })
  }

  public respond(approvalId: string, decision: Decision): void {
    this.approvals.get(approvalId)?.(decision)
    this.approvals.delete(approvalId)
  }

  public close(): void {
    this.closing.abort()
  }

  private async connect(command: Promise<string[]>, where: Where, { cwd, model, effort, resume, approval, env, context, mcpServers, skills }: StartOptions) {
    const connection = new AcpConnection(await command, {
      cwd,
      env: { ...process.env, ...env, ...where.env },
      args: [...where.args, ...approval === 'auto' ? ['--dangerously-skip-permissions'] : []],
    })
    endWith(this.closing.signal, () => connection.close())
    connection.onnotification = (method, params) => {
      if (method === 'session/update' && !this.replaying) this.items.update((params as SessionNotification).update)
    }
    connection.onrequest = (id, method, params) => {
      if (method === 'session/request_permission') this.ask(connection, id, params as RequestPermissionRequest)
      else connection.refuse(id, method)
    }
    void connection.exited.then((stderr) => {
      // Before the session is set up, its start fails with this instead, and ends the events (the constructor)
      if (!this.connected) return
      if (this.prompts > 0) {
        this.prompts = 0
        this.endTurn('failed', stderr || 'The Antigravity CLI exited')
      }
      this.events.end()
    })

    await connection.initialize()
    await signIn(connection, env)
    // What meshd adds to the system prompt (which nodes it can reach, how to ask the user, …), through agy's own extension for it
    const meta = context ? { antigravity: { systemPrompt: { append: context } } } : undefined
    const can = connection.info?.agentCapabilities
    const session: SessionRequest = {
      cwd,
      mcpServers: acpMcpServers(mcpServers ?? []).filter((server) => !('type' in server) || can?.mcpCapabilities?.http),
      // It finds skills in the .agents/skills of a folder it's given besides the thread's
      ...(skills && can?.sessionCapabilities?.additionalDirectories ? { additionalDirectories: [skills] } : {}),
      ...(meta ? { _meta: meta } : {}),
    }
    const setup = await this.open(connection, session, resume).catch((error: Error) => {
      if (error instanceof AcpError && error.code === AUTH_REQUIRED && !env.GEMINI_API_KEY) throw new Error(SIGNED_OUT)
      throw error
    })
    const { sessionId } = setup
    this.resumeToken = sessionId

    let options = setup.configOptions ?? []
    if (model && selected(options, 'model') !== model) options = await setOption(connection, sessionId, 'model', model) ?? options
    const levels = choices(options, 'thought_level')
    if (effort && effort !== DEFAULT_EFFORT.id && levels.includes(effort) && selected(options, 'thought_level') !== effort) {
      await setOption(connection, sessionId, 'thought_level', effort)
    }
    const mode = MODES[approval]
    if (mode && setup.modes?.availableModes.some((available) => available.id === mode) && setup.modes.currentModeId !== mode) {
      await connection.request('session/set_mode', { sessionId, modeId: mode })
    }
    this.connected = true
    return { connection, sessionId }
  }

  /** The conversation `resume` names, without its history (which meshd has), else a new one */
  private async open(connection: AcpConnection, session: SessionRequest, resume: string | undefined): Promise<SessionSetup> {
    const capabilities = connection.info?.agentCapabilities
    if (resume && capabilities?.sessionCapabilities?.resume) {
      return { sessionId: resume, ...await connection.request<Omit<SessionSetup, 'sessionId'>>('session/resume', { ...session, sessionId: resume }) }
    }
    if (resume && capabilities?.loadSession) {
      // Loading replays the conversation as updates, which are let go
      this.replaying = true
      try {
        return { sessionId: resume, ...await connection.request<Omit<SessionSetup, 'sessionId'>>('session/load', { ...session, sessionId: resume }) }
      } finally {
        this.replaying = false
      }
    }
    return connection.request<SessionSetup>('session/new', session)
  }

  /** One prompt answered: once all this turn's are, it's over */
  private answered(response: PromptResponse | undefined, error?: string): void {
    if (this.prompts === 0) return
    this.prompts--
    if (response) {
      this.stopReason = response.stopReason
      if (response.usage) this.usage = addUp(this.usage, toUsage(response.usage))
    }
    if (error) this.error = error
    if (this.prompts > 0) return
    const failed = this.items.failure ?? this.error
    if (this.interrupting || this.stopReason === 'cancelled') this.endTurn('interrupted')
    else if (failed) this.endTurn('failed', failed)
    else if (this.stopReason === 'refusal') this.endTurn('failed', 'The model refused to go on')
    else this.endTurn('completed')
  }

  private endTurn(status: 'completed' | 'interrupted' | 'failed', error?: string): void {
    this.items.finish(status)
    for (const answer of this.approvals.values()) answer('cancelled')
    this.approvals.clear()
    this.interrupting = false
    this.events.push({ type: 'turn.ended', status, ...(this.usage ? { usage: this.usage } : {}), ...(error ? { error } : {}) })
  }

  /** agy asks before a tool call it may not make on its own */
  private ask(connection: AcpConnection, id: number | string, { toolCall, options }: RequestPermissionRequest): void {
    const approvalId = crypto.randomUUID()
    const item = this.items.ensure(toolCall)
    this.approvals.set(approvalId, (decision) => {
      const option = decision === 'cancelled' ? undefined : choose(options, decision)
      const response: RequestPermissionResponse = { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
      connection.respond(id, response)
    })
    this.events.push({ type: 'approval.requested', approvalId, itemId: item.id, request: approvalRequest(item) })
  }
}

/**
 * ACP's session updates as items. Messages and thoughts come in chunks with no ids of their own, so
 * each run of them is one item, ended by anything else; tool calls are items of their own
 */
export class AcpItems {
  /** A model error agy reported as text this turn, which fails it */
  public failure: string | undefined

  private readonly emit: (event: HarnessEvent) => void
  private text: { id: string; kind: 'assistant_message' | 'reasoning'; messageId: string | null | undefined; text: string } | null = null
  private readonly tools = new Map<string, { item: Item; call: ToolCall; sent: number }>()
  private plan: Item | null = null
  /**
   * Starts every id: the counts, and maybe agy's own ids for its calls, start over when agy is started
   * again, and the thread keeps every item by its id
   */
  private readonly run = crypto.randomUUID().slice(0, 8)
  private count = 0

  public constructor(emit: (event: HarnessEvent) => void) {
    this.emit = emit
  }

  public update(update: SessionNotification['update']): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        if (update.content.type !== 'text') return
        const kind = update.sessionUpdate === 'agent_message_chunk' ? 'assistant_message' : 'reasoning'
        return this.chunk(kind, update.messageId, update.content.text)
      }
      case 'tool_call':
        this.closeText()
        return this.call(update)
      case 'tool_call_update':
        return this.callUpdate(update)
      case 'plan': {
        const steps = update.entries.map((entry) => ({ text: entry.content, status: entry.status === 'completed' ? 'done' as const : entry.status === 'in_progress' ? 'in_progress' as const : 'pending' as const }))
        const first = !this.plan
        this.plan = { id: this.plan?.id ?? `${this.run}:plan:${++this.count}`, status: 'in_progress', kind: 'plan', steps }
        return this.emit({ type: first ? 'item.started' : 'item.completed', item: this.plan })
      }
      case 'session_info_update':
        if (update.title) this.emit({ type: 'title', title: update.title })
        return
    }
  }

  /** The item for a tool call agy asks about, started if this is the first meshd hears of it */
  public ensure(update: ToolCallUpdate): Item {
    const known = this.tools.get(update.toolCallId)
    if (known) return known.item
    this.closeText()
    this.call(merged({ toolCallId: update.toolCallId, title: update.title ?? update.name ?? 'Tool' }, update))
    return this.tools.get(update.toolCallId)!.item
  }

  /** The turn is over: what's still open ends with it */
  public finish(status: 'completed' | 'interrupted' | 'failed'): void {
    this.closeText()
    for (const { item, call } of this.tools.values()) this.emit({ type: 'item.completed', item: withResult(item, call, status === 'completed' ? 'completed' : 'failed') })
    this.tools.clear()
    if (this.plan) this.emit({ type: 'item.completed', item: { ...this.plan, status: 'completed' } })
    this.plan = null
    this.failure = undefined
  }

  private chunk(kind: 'assistant_message' | 'reasoning', messageId: string | null | undefined, chunk: string): void {
    if (kind === 'assistant_message' && !this.text && AGY_ERROR.test(chunk)) {
      // Without the error's details, which are Go's dump of Google's API error
      this.failure = chunk.replace(AGY_ERROR, '').replace(/,\s*Details:[\s\S]*$/, '').trim()
      return
    }
    if (!this.text || this.text.kind !== kind || (messageId && this.text.messageId && messageId !== this.text.messageId)) {
      this.closeText()
      this.text = { id: `${this.run}:${kind === 'assistant_message' ? 'message' : 'thought'}:${++this.count}`, kind, messageId, text: '' }
      this.emit({ type: 'thread.activity', activity: 'thinking' })
      this.emit({ type: 'item.started', item: textItem(this.text, 'in_progress') })
    }
    this.text.text += chunk
    this.emit({ type: 'item.delta', itemId: this.text.id, field: 'text', chunk })
  }

  private closeText(): void {
    if (!this.text) return
    this.emit({ type: 'item.completed', item: textItem(this.text, 'completed') })
    this.text = null
  }

  private call(call: ToolCall): void {
    const item: Item = { ...toolItem(call), id: `${this.run}:${call.toolCallId}` }
    this.tools.set(call.toolCallId, { item, call, sent: 0 })
    this.emit({ type: 'thread.activity', activity: 'running_tool' })
    this.emit({ type: 'item.started', item })
    if (call.status === 'completed' || call.status === 'failed') this.done(call.toolCallId)
  }

  private callUpdate(update: ToolCallUpdate): void {
    const tool = this.tools.get(update.toolCallId)
    if (!tool) return void this.ensure(update)
    tool.call = merged(tool.call, update)
    tool.item = { ...toolItem(tool.call), id: tool.item.id }
    if (tool.item.kind === 'command') {
      // A command's output so far, of which the stream wants only what's new
      const { output } = commandResult(outputOf(tool.call))
      if (output.length > tool.sent && output.startsWith(output.slice(0, tool.sent))) {
        this.emit({ type: 'item.delta', itemId: tool.item.id, field: 'output', chunk: output.slice(tool.sent) })
        tool.sent = output.length
      }
    }
    if (update.status === 'completed' || update.status === 'failed') this.done(update.toolCallId)
  }

  private done(toolCallId: string): void {
    const tool = this.tools.get(toolCallId)
    if (!tool) return
    this.tools.delete(toolCallId)
    const status = tool.call.status === 'failed' ? 'failed' : 'completed'
    this.emit({ type: 'item.completed', item: withResult(tool.item, tool.call, status) })
    const images = (tool.call.content ?? []).flatMap((part) => (part.type === 'content' ? [part.content] : []))
    for (const image of imagesIn(images, tool.item.id, tool.call.title ?? 'Tool')) this.emit({ type: 'item.completed', item: image })
  }
}

/** A call with an update's news: fields it leaves out (or sends as null) stay as they were */
function merged(call: ToolCall, update: ToolCallUpdate): ToolCall {
  const news = Object.fromEntries(Object.entries(update).filter(([, value]) => value !== undefined && value !== null))
  return { ...call, ...news } as ToolCall
}

const textItem = ({ id, kind, text }: { id: string; kind: 'assistant_message' | 'reasoning'; text: string }, status: Item['status']): Item =>
  kind === 'assistant_message' ? { id, status, kind, text } : { id, status, kind, text }

/** ACP's kinds of tool, named so the app shows them as it does other harnesses' tools of the kind */
const KIND_NAMES: Record<string, string> = { read: 'read', search: 'search', fetch: 'fetch', think: 'think', switch_mode: 'plan' }

/** An agy tool call, mapped onto the normalized kinds */
export function toolItem(call: ToolCall): Item {
  const input = (call.rawInput ?? undefined) as Record<string, unknown> | undefined
  const base = { id: call.toolCallId, status: 'in_progress', raw: { title: call.title, kind: call.kind, name: call.name, rawInput: call.rawInput } } as const
  switch (call.kind) {
    case 'execute':
      return { ...base, kind: 'command', command: text(input?.command ?? input?.CommandLine ?? input?.cmd) || call.title }
    case 'edit':
    case 'delete':
    case 'move': {
      const changes = fileChanges(call)
      if (changes.length) return { ...base, kind: 'file_change', changes }
    }
  }
  const name = call.name || KIND_NAMES[call.kind ?? ''] || call.title || 'tool'
  return { ...base, kind: 'tool_call', name, input: input ?? { title: call.title } }
}

/** The files a call changes: from its diffs, else where it says it works */
function fileChanges(call: ToolCall): { path: string; op: 'add' | 'modify' | 'delete' }[] {
  const diffs = (call.content ?? []).flatMap((part) => (part.type === 'diff' ? [part] : []))
  if (diffs.length) return diffs.map((diff) => ({ path: diff.path, op: call.kind === 'delete' ? 'delete' : diff.oldText == null ? 'add' : 'modify' }))
  return (call.locations ?? []).map((location) => ({ path: location.path, op: call.kind === 'delete' ? 'delete' : 'modify' }))
}

function withResult(item: Item, call: ToolCall, status: 'completed' | 'failed'): Item {
  switch (item.kind) {
    case 'command': return { ...item, status, ...commandResult(outputOf(call)) }
    case 'tool_call': return { ...item, status, output: outputOf(call) || call.rawOutput, isError: status === 'failed' }
    default: return { ...item, status }
  }
}

/** How agy reports a command's end, ahead of its output */
const COMMAND_RESULT = /^Command exited with code (-?\d+)\.\s*(?:Command output:\n)?/

/** A command's output and exit code, from what agy reports: the code apart, and plain line ends */
export function commandResult(text: string): { output: string; exitCode?: number } {
  const plain = text.replace(/\r\n/g, '\n')
  const ended = COMMAND_RESULT.exec(plain)
  return ended ? { output: plain.slice(ended[0].length), exitCode: Number(ended[1]) } : { output: plain }
}

/** What a call reported, as text */
function outputOf(call: ToolCall): string {
  const parts = (call.content ?? []).flatMap((part: ToolCallContent) => (part.type === 'content' && part.content.type === 'text' ? [part.content.text] : []))
  if (parts.length) return parts.join('\n')
  const raw = call.rawOutput as { output?: unknown; stdout?: unknown } | string | undefined
  return typeof raw === 'string' ? raw : text(raw?.output ?? raw?.stdout)
}

const text = (value: unknown): string => (typeof value === 'string' ? value : Array.isArray(value) ? value.join(' ') : '')

/** What the user is asked to allow: the command, the files, or the tool and its input */
function approvalRequest(item: Item): { tool: string; input: unknown } {
  switch (item.kind) {
    case 'command': return { tool: 'command', input: { command: item.command } }
    case 'file_change': return { tool: 'file_change', input: { paths: item.changes.map((change) => change.path) } }
    case 'tool_call': return { tool: item.name, input: item.input }
    default: return { tool: item.kind, input: item.raw }
  }
}

/** The option that says the user's decision, just this once when agy offers that */
function choose(options: PermissionOption[], decision: Decision): PermissionOption | undefined {
  const kinds = decision === 'allow' ? ['allow_once', 'allow_always'] : ['reject_once', 'reject_always']
  for (const kind of kinds) {
    const option = options.find((candidate) => candidate.kind === kind)
    if (option) return option
  }
  return undefined
}

function toContent(part: UserInput): ContentBlock {
  return part.type === 'text' ? { type: 'text', text: part.text } : { type: 'image', data: part.data, mimeType: part.mimeType }
}

/**
 * ACP's usage. Gemini counts thinking apart from output, and bills it as output: it's added in, unless
 * the total shows output already has it
 */
function toUsage(usage: NonNullable<PromptResponse['usage']>): Usage {
  const thought = usage.thoughtTokens ?? 0
  const separate = usage.inputTokens + usage.outputTokens + thought <= usage.totalTokens
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens + (separate ? thought : 0),
    ...(usage.cachedReadTokens != null ? { cacheReadTokens: usage.cachedReadTokens } : {}),
    ...(usage.cachedWriteTokens != null ? { cacheWriteTokens: usage.cachedWriteTokens } : {}),
  }
}

function addUp(a: Usage | undefined, b: Usage): Usage {
  if (!a) return b
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? {} : { value: (x ?? 0) + (y ?? 0) })
  const read = sum(a.cacheReadTokens, b.cacheReadTokens)
  const write = sum(a.cacheWriteTokens, b.cacheWriteTokens)
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...('value' in read ? { cacheReadTokens: read.value } : {}),
    ...('value' in write ? { cacheWriteTokens: write.value } : {}),
  }
}

/** A select option's choices (flattened, when it groups them) */
function choices(options: SessionConfigOption[], id: string): string[] {
  const option = options.find((candidate) => candidate.id === id)
  if (!option || option.type !== 'select') return []
  return option.options.flatMap((choice) => ('options' in choice ? choice.options.map((inner) => inner.value) : [choice.value]))
}

function selected(options: SessionConfigOption[], id: string): unknown {
  return options.find((candidate) => candidate.id === id)?.currentValue
}

async function setOption(connection: AcpConnection, sessionId: string, configId: string, value: string): Promise<SessionConfigOption[] | undefined> {
  const response = await connection.request<{ configOptions?: SessionConfigOption[] }>('session/set_config_option', { sessionId, configId, value })
  return response?.configOptions
}

/**
 * The models a new session offers, agy's default first. Each model's thinking levels come from agy's
 * list of model-and-level pairs; without it, every model gets the levels the default one has
 */
export function modelsOf(setup: SessionSetup): ModelInfo[] {
  const options = setup.configOptions ?? []
  const model = options.find((option) => option.id === 'model')
  if (!model || model.type !== 'select') return []
  const pairs = setup.models?.availableModels ?? []
  const fallback = choices(options, 'thought_level')
  const list = model.options.flatMap((choice) => ('options' in choice ? choice.options : [choice])).map(({ value, name }): ModelInfo => {
    const levels = pairs.filter((pair) => pair.modelId.startsWith(`${value}-`)).map((pair) => pair.modelId.slice(value.length + 1))
    const known = (levels.length ? levels : fallback).filter((level) => EFFORTS[level])
    const ordered = [...new Set(known)].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))
    if (!ordered.length) return { id: value, label: name, efforts: [DEFAULT_EFFORT], defaultEffort: DEFAULT_EFFORT.id }
    const defaultEffort = ['medium', 'high'].find((level) => ordered.includes(level)) ?? ordered[0]!
    return { id: value, label: name, efforts: ordered.map((level) => EFFORTS[level]!), defaultEffort }
  })
  return list.sort((a, b) => Number(b.id === model.currentValue) - Number(a.id === model.currentValue))
}
