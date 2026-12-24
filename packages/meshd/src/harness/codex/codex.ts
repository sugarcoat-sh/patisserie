import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { ApprovalPolicy, ContextUsage, Decision, HarnessInfo, Item, LimitWindow, ModelInfo, Question, QuestionAnswers, Usage, UserInput } from '@patisserie/core'

import { AsyncQueue } from '../../async-queue'
import { mcpNotice, type ReadyMcpServer } from '../../mcp'
import { agentHome } from '../../thread-user'
import type { HarnessAdapter, HarnessEvent, HarnessSession, LimitsReading, LoginFlow, StartOptions, UpdatableHarness } from '../harness'
import type { Installer } from '../installer'
import { newestRelease } from '../versions'
import { endWith, JsonlProcess } from '../jsonl-process'
import { titleInstructions } from '../title'
import { imagesIn, withoutImageData } from '../images'
import { describeAnswers } from '../../threads/questions'
import { startCodexLogin } from './codex-login'
import { costOf, priceOf, type Price } from './pricing'
import type { InitializeParams } from './protocol/InitializeParams'
import type { InitializeResponse } from './protocol/InitializeResponse'
import type { AgentMessageDeltaNotification } from './protocol/v2/AgentMessageDeltaNotification'
import type { AskForApproval } from './protocol/v2/AskForApproval'
import type { CommandExecutionOutputDeltaNotification } from './protocol/v2/CommandExecutionOutputDeltaNotification'
import type { CommandExecutionRequestApprovalParams } from './protocol/v2/CommandExecutionRequestApprovalParams'
import type { CommandExecutionRequestApprovalResponse } from './protocol/v2/CommandExecutionRequestApprovalResponse'
import type { FileChangeRequestApprovalParams } from './protocol/v2/FileChangeRequestApprovalParams'
import type { FileChangeRequestApprovalResponse } from './protocol/v2/FileChangeRequestApprovalResponse'
import type { GetAccountRateLimitsResponse } from './protocol/v2/GetAccountRateLimitsResponse'
import type { GetAccountResponse } from './protocol/v2/GetAccountResponse'
import type { ItemCompletedNotification } from './protocol/v2/ItemCompletedNotification'
import type { ItemStartedNotification } from './protocol/v2/ItemStartedNotification'
import type { McpServerElicitationRequestParams } from './protocol/v2/McpServerElicitationRequestParams'
import type { McpServerElicitationRequestResponse } from './protocol/v2/McpServerElicitationRequestResponse'
import type { McpServerStatusUpdatedNotification } from './protocol/v2/McpServerStatusUpdatedNotification'
import type { ModelListParams } from './protocol/v2/ModelListParams'
import type { ModelListResponse } from './protocol/v2/ModelListResponse'
import type { RateLimitWindow } from './protocol/v2/RateLimitWindow'
import type { ReasoningSummaryTextDeltaNotification } from './protocol/v2/ReasoningSummaryTextDeltaNotification'
import type { ReasoningTextDeltaNotification } from './protocol/v2/ReasoningTextDeltaNotification'
import type { SandboxMode } from './protocol/v2/SandboxMode'
import type { SkillsExtraRootsSetParams } from './protocol/v2/SkillsExtraRootsSetParams'
import type { SkillsExtraRootsSetResponse } from './protocol/v2/SkillsExtraRootsSetResponse'
import type { ThreadCompactStartParams } from './protocol/v2/ThreadCompactStartParams'
import type { ThreadCompactStartResponse } from './protocol/v2/ThreadCompactStartResponse'
import type { ThreadItem } from './protocol/v2/ThreadItem'
import type { ThreadNameUpdatedNotification } from './protocol/v2/ThreadNameUpdatedNotification'
import type { ThreadResumeParams } from './protocol/v2/ThreadResumeParams'
import type { ThreadResumeResponse } from './protocol/v2/ThreadResumeResponse'
import type { ThreadStartParams } from './protocol/v2/ThreadStartParams'
import type { ThreadStartResponse } from './protocol/v2/ThreadStartResponse'
import type { AccountRateLimitsUpdatedNotification } from './protocol/v2/AccountRateLimitsUpdatedNotification'
import type { ThreadTokenUsageUpdatedNotification } from './protocol/v2/ThreadTokenUsageUpdatedNotification'
import type { ToolRequestUserInputParams } from './protocol/v2/ToolRequestUserInputParams'
import type { ToolRequestUserInputResponse } from './protocol/v2/ToolRequestUserInputResponse'
import type { TokenUsageBreakdown } from './protocol/v2/TokenUsageBreakdown'
import type { TurnCompletedNotification } from './protocol/v2/TurnCompletedNotification'
import type { TurnInterruptParams } from './protocol/v2/TurnInterruptParams'
import type { TurnPlanUpdatedNotification } from './protocol/v2/TurnPlanUpdatedNotification'
import type { TurnStartedNotification } from './protocol/v2/TurnStartedNotification'
import type { TurnStartParams } from './protocol/v2/TurnStartParams'
import type { TurnStartResponse } from './protocol/v2/TurnStartResponse'
import type { TurnSteerParams } from './protocol/v2/TurnSteerParams'
import type { UserInput as CodexInput } from './protocol/v2/UserInput'

/*
 * Codex, driven through `codex app-server`: JSON-RPC over stdio. The protocol types are generated
 * (tools/codex-types.ts); the maps below only say which of them each method uses.
 */

type Requests = {
  initialize: [InitializeParams, InitializeResponse]
  'thread/start': [ThreadStartParams, ThreadStartResponse]
  'thread/resume': [ThreadResumeParams, ThreadResumeResponse]
  'turn/start': [TurnStartParams, TurnStartResponse]
  'turn/steer': [TurnSteerParams, unknown]
  'turn/interrupt': [TurnInterruptParams, unknown]
  'thread/compact/start': [ThreadCompactStartParams, ThreadCompactStartResponse]
  'skills/extraRoots/set': [SkillsExtraRootsSetParams, SkillsExtraRootsSetResponse]
  'model/list': [ModelListParams, ModelListResponse]
  'account/rateLimits/read': [undefined, GetAccountRateLimitsResponse]
  'account/read': [{ refreshToken: boolean }, GetAccountResponse]
}

type Notifications = {
  'turn/started': TurnStartedNotification
  'turn/completed': TurnCompletedNotification
  'turn/plan/updated': TurnPlanUpdatedNotification
  'item/started': ItemStartedNotification
  'item/completed': ItemCompletedNotification
  'item/agentMessage/delta': AgentMessageDeltaNotification
  'item/reasoning/textDelta': ReasoningTextDeltaNotification
  'item/reasoning/summaryTextDelta': ReasoningSummaryTextDeltaNotification
  'item/commandExecution/outputDelta': CommandExecutionOutputDeltaNotification
  'thread/tokenUsage/updated': ThreadTokenUsageUpdatedNotification
  'thread/name/updated': ThreadNameUpdatedNotification
  'account/rateLimits/updated': AccountRateLimitsUpdatedNotification
  'mcpServer/startupStatus/updated': McpServerStatusUpdatedNotification
}

type ServerRequests = {
  'item/commandExecution/requestApproval': [CommandExecutionRequestApprovalParams, CommandExecutionRequestApprovalResponse]
  'item/fileChange/requestApproval': [FileChangeRequestApprovalParams, FileChangeRequestApprovalResponse]
  'item/tool/requestUserInput': [ToolRequestUserInputParams, ToolRequestUserInputResponse]
  'mcpServer/elicitation/request': [McpServerElicitationRequestParams, McpServerElicitationRequestResponse]
}

type Notification = { [M in keyof Notifications]: { method: M; params: Notifications[M] } }[keyof Notifications]
type ServerRequest = { [M in keyof ServerRequests]: { id: number | string; method: M; params: ServerRequests[M][0] } }[keyof ServerRequests]

/** The container is the sandbox, so `auto` lets Codex do anything; the others keep its own sandbox on */
const POLICIES: Record<ApprovalPolicy, { approvalPolicy: AskForApproval; sandbox: SandboxMode }> = {
  auto: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
  risky: { approvalPolicy: 'on-request', sandbox: 'workspace-write' },
  ask: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
}

/** Windows up to a day long are the short one (five hours); longer, the weekly one */
const SESSION_WINDOW_MOST_MINS = 24 * 60

/** Codex's usage windows, sorted into the short and the weekly one by how long each is */
export function codexLimits({ rateLimits, rateLimitsByLimitId }: Pick<GetAccountRateLimitsResponse, 'rateLimits' | 'rateLimitsByLimitId'>): LimitsReading {
  const snapshot = rateLimitsByLimitId?.codex ?? rateLimits
  const reading: LimitsReading = snapshot.planType ? { plan: snapshot.planType } : {}
  for (const [window, fallback] of [[snapshot.primary, 'session'], [snapshot.secondary, 'weekly']] as const) {
    if (!window) continue
    const kind = window.windowDurationMins === null ? fallback : window.windowDurationMins <= SESSION_WINDOW_MOST_MINS ? 'session' : 'weekly'
    reading[kind] ??= limitWindow(window, kind === 'session' ? 5 * 60 : 7 * 24 * 60)
  }
  if (!reading.session && !reading.weekly) reading.unavailable = 'Only a ChatGPT plan has usage limits, and Codex didn’t report any'
  return reading
}

/**
 * What Codex says of the plan with its requests: the windows it has, and nothing when it has none (a
 * model with a quota of its own is told of too, which isn't the plan's)
 */
export function codexRequestLimits({ rateLimits }: AccountRateLimitsUpdatedNotification): LimitsReading | undefined {
  if (rateLimits.limitId && rateLimits.limitId !== 'codex') return undefined
  const { plan, session, weekly } = codexLimits({ rateLimits, rateLimitsByLimitId: null })
  return session || weekly ? { ...(plan ? { plan } : {}), ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) } : undefined
}

/** `resetsAt` comes in epoch seconds */
const limitWindow = (window: RateLimitWindow, fallbackMinutes: number): LimitWindow => ({
  usedPercent: window.usedPercent,
  windowMinutes: window.windowDurationMins ?? fallbackMinutes,
  ...(window.resetsAt !== null ? { resetsAt: window.resetsAt * 1000 } : {}),
})

const PACKAGE = '@openai/codex'
const MODELS_TTL_MS = 5 * 60_000

/** Where Codex keeps its sign-in: $CODEX_HOME, as Codex itself reads it, or ~/.codex */
export const codexHome = () => process.env.CODEX_HOME || join(agentHome(), '.codex')

export class CodexHarness implements HarnessAdapter {
  public readonly id = 'codex'
  public readonly supports = { steer: true, approvals: true, resume: true }
  public readonly asks = true
  /** Codex compacts when asked, but can't be kept from it for a turn, nor says how long its cache lasts */
  public readonly compaction = { manual: true, skip: false, idle: false }

  private readonly installer: Installer
  private models: { at: number; list: ModelInfo[] } | null = null

  public constructor(installer: Installer) {
    this.installer = installer
  }

  /** Kept up to date from npm, at its latest: unless it's the machine's own, on the PATH */
  public readonly updates: UpdatableHarness = {
    package: PACKAGE,
    current: () => {
      const found = this.installer.resolve('codex', PACKAGE)
      if (found?.onPath) return { unmanaged: `It runs the codex on this machine’s PATH (${found.path}): update that one yourself` }
      return found?.version ? { version: found.version } : {}
    },
    pick: (versions, latest) => newestRelease(versions, latest),
  }

  public async probe(env: Record<string, string>): Promise<HarnessInfo> {
    const authed = Boolean(env.OPENAI_API_KEY || env.CODEX_API_KEY) || existsSync(join(codexHome(), 'auth.json'))
    const installed = this.installer.has('codex')
    // Not installed yet: start installing now, so it's ready by the time someone picks it
    if (!installed) void this.installer.command('codex', PACKAGE).catch((error) => console.warn(`Couldn’t install Codex: ${error.message}`))
    return { id: 'codex', installed, authed, models: installed && authed ? await this.listModels(env) : [], supports: this.supports }
  }

  /** With a ChatGPT account, by device code; the sign-in stays in this node's Codex home */
  public async login(): Promise<LoginFlow> {
    return startCodexLogin(await this.installer.command('codex', PACKAGE))
  }

  /** The ChatGPT plan's usage and whose account it is, from an app-server started just to ask */
  public async limits(env: Record<string, string>): Promise<LimitsReading> {
    if (!existsSync(join(codexHome(), 'auth.json'))) {
      return { unavailable: env.OPENAI_API_KEY || env.CODEX_API_KEY ? 'An API key has no plan limits' : 'Codex isn’t signed in' }
    }
    if (!this.installer.has('codex')) return { unavailable: 'Codex isn’t installed yet' }
    const server = await AppServer.start(await this.installer.command('codex', PACKAGE), { cwd: agentHome(), env: { ...process.env, ...env } })
    try {
      // Whose account it is only groups the reading with others, so not knowing doesn't fail it
      const [limits, account] = await Promise.all([
        server.request('account/rateLimits/read', undefined),
        server.request('account/read', { refreshToken: false }).catch(() => undefined),
      ])
      return { ...codexLimits(limits), ...(account?.userId ? { account: account.userId } : {}) }
    } finally {
      server.close()
    }
  }

  public start(options: StartOptions): HarnessSession {
    return new CodexSession(this.installer.command('codex', PACKAGE), options)
  }

  public async generateTitle(prompt: string, env: Record<string, string>, signal: AbortSignal, selected?: string): Promise<string | undefined> {
    const command = await this.installer.command('codex', PACKAGE)
    signal.throwIfAborted()
    const server = await AppServer.start(command, { cwd: agentHome(), env: { ...process.env, ...env } }, signal)
    try {
      const { data } = await server.request('model/list', {})
      const available = data.filter(model => !model.hidden)
      const model = selected
        ? available.find(model => model.id === selected)
        : ['luna', 'terra', 'sol'].map(name => available.find(model => model.id.endsWith(`-${name}`) || model.id === name)).find(Boolean)
      if (!model) return
      const { thread, model: actual } = await server.request('thread/start', {
        model: model.id, ephemeral: true, sandbox: 'read-only', approvalPolicy: 'untrusted',
        config: { project_doc_max_bytes: 0, web_search: 'disabled', features: { shell_tool: false, multi_agent: false } },
        baseInstructions: titleInstructions,
      })
      // Never send the prompt if the server substituted its default model.
      if (actual !== model.id && actual !== model.model) return
      let title: string | undefined
      const done = new Promise<string | undefined>(resolve => {
        server.onrequest = () => resolve(undefined)
        server.onnotification = event => {
          if (event.method === 'item/completed' && event.params.threadId === thread.id) {
            const { item } = event.params
            if (item.type === 'agentMessage') title = item.text.trim()
          }
          if (event.method === 'turn/completed' && event.params.threadId === thread.id) {
            resolve(event.params.turn.status === 'completed' ? title : undefined)
          }
        }
      })
      await server.request('turn/start', {
        threadId: thread.id, model: model.id, input: [{ type: 'text', text: prompt, text_elements: [] }],
        effort: model.supportedReasoningEfforts.find(option => option.reasoningEffort === 'low')?.reasoningEffort,
      })
      return await Promise.race([done, server.exited.then(() => undefined)])
    } finally {
      server.close()
    }
  }

  private async listModels(env: Record<string, string>): Promise<ModelInfo[]> {
    if (this.models && Date.now() - this.models.at < MODELS_TTL_MS) return this.models.list
    const server = await AppServer.start(await this.installer.command('codex', PACKAGE), { cwd: agentHome(), env: { ...process.env, ...env } })
    try {
      const { data } = await server.request('model/list', {})
      const list = data.filter((model) => !model.hidden).map((model): ModelInfo => ({
        id: model.id,
        label: model.displayName,
        efforts: model.supportedReasoningEfforts.map(({ reasoningEffort, description }) => ({
          id: reasoningEffort,
          label: reasoningEffort[0]!.toUpperCase() + reasoningEffort.slice(1),
          description,
        })),
        defaultEffort: model.defaultReasoningEffort,
      }))
      this.models = { at: Date.now(), list }
      return list
    } catch {
      return []
    } finally {
      server.close()
    }
  }
}

/** One app-server process: requests out, notifications and requests back */
class AppServer {
  public onnotification: (notification: Notification) => void = () => {}
  public onrequest: (request: ServerRequest) => void = () => {}
  public readonly exited: Promise<string>

  private readonly process: JsonlProcess
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (result: any) => void; reject: (error: Error) => void }>()

  private constructor(process: JsonlProcess) {
    this.process = process
    this.exited = process.exited
    process.onmessage = (message) => this.receive(message as Record<string, any>)
    void process.exited.then((stderr) => {
      for (const { reject } of this.pending.values()) reject(new Error(stderr || 'codex app-server exited'))
    })
  }

  static async start(argv: string[], options: { cwd: string; env: Record<string, string | undefined> }, signal?: AbortSignal): Promise<AppServer> {
    const server = new AppServer(new JsonlProcess([...argv, 'app-server'], options))
    if (signal) endWith(signal, () => server.close())
    await server.request('initialize', { clientInfo: { name: 'meshd', title: 'meshd', version: '0.1.0' }, capabilities: null }).catch(error => { server.close(); throw error })
    server.process.send({ method: 'initialized' })
    return server
  }

  public request<M extends keyof Requests>(method: M, params: Requests[M][0]): Promise<Requests[M][1]> {
    const id = this.nextId++
    this.process.send({ method, id, params })
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }))
  }

  public respond<M extends keyof ServerRequests>(request: Extract<ServerRequest, { method: M }>, result: ServerRequests[M][1]): void {
    this.process.send({ id: request.id, result })
  }

  public close(): void {
    this.process.kill()
  }

  private receive(message: Record<string, any>): void {
    const isResponse = 'id' in message && !('method' in message)
    if (isResponse) {
      const pending = this.pending.get(message.id)
      this.pending.delete(message.id)
      if (message.error) pending?.reject(new Error(message.error.message ?? 'Codex refused the request'))
      else pending?.resolve(message.result)
    } else if ('id' in message) {
      if (message.method in REQUEST_METHODS) this.onrequest(message as ServerRequest)
      // Anything else Codex asks has no answer here
      else this.process.send({ id: message.id, error: { code: -32601, message: `meshd doesn't handle ${message.method}` } })
    } else if (message.method) {
      this.onnotification(message as Notification)
    }
  }
}

const REQUEST_METHODS: Record<keyof ServerRequests, true> = {
  'item/commandExecution/requestApproval': true,
  'item/fileChange/requestApproval': true,
  'item/tool/requestUserInput': true,
  'mcpServer/elicitation/request': true,
}

/**
 * Codex offers its request_user_input tool (asking the user questions) only in plan mode unless this
 * feature is on. Our app can answer it in any mode, so it is. A Codex that doesn't know the feature ignores it
 */
const CONFIG = { 'features.default_mode_request_user_input': true }

/**
 * MCP servers as Codex's config has them, for the thread alone. Each under a key of its own, so they
 * join those in the user's config.toml rather than replacing them
 */
export const codexMcpServers = (servers: ReadyMcpServer[]) => Object.fromEntries(servers.map(({ name, transport }) => [`mcp_servers.${name}`, transport.type === 'stdio'
  ? { command: transport.command, args: transport.args ?? [], env: transport.env ?? {} }
  : { url: transport.url, http_headers: transport.headers ?? {} }]))

class CodexSession implements HarnessSession {
  public readonly events = new AsyncQueue<HarnessEvent>()
  public resumeToken: string | undefined

  private readonly ready: Promise<{ server: AppServer; threadId: string }>
  /** What ends its Codex, however far it has come: `ready` is only there once the conversation is open */
  private readonly closing = new AbortController()
  private readonly options: StartOptions
  private activeTurn: string | null = null
  private usage: Usage | undefined
  /** The thread's running totals: as they stood when the turn began, and now. A turn's usage is the difference */
  private totalAtTurnStart: TokenUsageBreakdown | null = null
  private total: TokenUsageBreakdown | null = null
  /** What the thread's model costs on OpenAI's API, to price its turns; undefined for another provider's model, or one we don't know */
  private price: Price | undefined
  /** The model the thread runs, as Codex says: its default when none was chosen */
  private model: string | undefined
  private plan: Item | null = null
  /** How full the context is, as last reported */
  private context: ContextUsage | undefined
  /** A compaction was asked for (`compact`): the next one is the user's */
  private compactAsked = false
  private readonly approvals = new Map<string, (decision: Decision) => void>()
  /** MCP tool calls under way: Codex doesn't say which one it's asking about, only its server and tool */
  private readonly mcpCalls = new Map<string, { server: string; tool: string }>()
  /** request_user_input calls waiting on the user, by request id */
  private readonly questions = new Map<string, (answers: QuestionAnswers) => void>()
  /**
   * Answers to secret questions: Codex may say them back in an item (its record of the tool's
   * output), which would put them in the log, so they're blanked out of every item
   */
  private readonly secrets = new Set<string>()

  public constructor(command: Promise<string[]>, options: StartOptions) {
    this.options = options
    this.resumeToken = options.resume
    this.ready = this.connect(command)
    this.ready.catch((error: Error) => {
      this.close()
      this.events.push({ type: 'turn.ended', status: 'failed', error: `Couldn’t start Codex: ${error.message}` })
      this.events.end()
    })
  }

  public send(input: UserInput[]): void {
    void this.ready.then(async ({ server, threadId }) => {
      const codexInput = input.map(toCodexInput)
      if (this.activeTurn) await server.request('turn/steer', { threadId, input: codexInput, expectedTurnId: this.activeTurn })
      else this.activeTurn = (await server.request('turn/start', { threadId, input: codexInput, model: this.options.model, effort: this.options.effort })).turn.id
    }).catch((error: Error) => this.events.push({ type: 'turn.ended', status: 'failed', error: error.message }))
  }

  /** Codex's compaction runs as a turn of its own, which it reports like any other */
  public compact(): void {
    this.compactAsked = true
    void this.ready
      .then(({ server, threadId }) => server.request('thread/compact/start', { threadId }))
      .catch((error: Error) => {
        this.compactAsked = false
        this.events.push({ type: 'turn.ended', status: 'failed', error: `Couldn’t compact: ${error.message}` })
      })
  }

  public async interrupt(): Promise<void> {
    const { server, threadId } = await this.ready
    if (this.activeTurn) await server.request('turn/interrupt', { threadId, turnId: this.activeTurn })
  }

  public respond(approvalId: string, decision: Decision): void {
    this.approvals.get(approvalId)?.(decision)
    this.approvals.delete(approvalId)
  }

  public answer(requestId: string, answers: QuestionAnswers): void {
    this.questions.get(requestId)?.(answers)
    this.questions.delete(requestId)
  }

  public close(): void {
    this.closing.abort()
  }

  private async connect(command: Promise<string[]>): Promise<{ server: AppServer; threadId: string }> {
    const { cwd, model, resume, approval, env, context, mcpServers, skills } = this.options
    const server = await AppServer.start(await command, { cwd, env: { ...process.env, ...env } }, this.closing.signal)
    server.onnotification = (notification) => this.receive(notification)
    server.onrequest = (request) => this.ask(server, request)
    void server.exited.then(() => this.events.end())

    if (skills) {
      // This app-server's alone, and before its thread starts, which reads them. A Codex from before it can be told does without
      await server.request('skills/extraRoots/set', { extraRoots: [join(skills, 'skills')] })
        .catch((error: Error) => console.warn(`Codex can’t take skills: ${error.message}`))
    }
    const settings = { cwd, model, ...POLICIES[approval], developerInstructions: context || null, config: { ...CONFIG, ...codexMcpServers(mcpServers ?? []) } }
    const { thread, model: running, modelProvider } = resume
      ? await server.request('thread/resume', { threadId: resume, ...settings, excludeTurns: true })
      : await server.request('thread/start', settings)
    this.resumeToken = thread.id
    // Priced by the model it actually runs (Codex's default when none was chosen), and only when it's
    // OpenAI's: another provider's model of the same name may cost something else. Older Codex may not say
    if (!modelProvider || modelProvider === 'openai') this.price = priceOf(running || model)
    this.model = running || model
    return { server, threadId: thread.id }
  }

  private receive(notification: Notification): void {
    switch (notification.method) {
      case 'turn/started':
        this.activeTurn = notification.params.turn.id
        this.usage = undefined
        this.totalAtTurnStart = this.total
        return this.events.push({ type: 'thread.activity', activity: 'requesting' })
      case 'turn/completed': {
        const { turn } = notification.params
        this.activeTurn = null
        if (this.plan) this.events.push({ type: 'item.completed', item: { ...this.plan, status: 'completed' } })
        this.plan = null
        const status = turn.status === 'inProgress' ? 'completed' : turn.status
        return this.events.push({ type: 'turn.ended', status, usage: this.usage, error: turn.error?.message })
      }
      case 'turn/plan/updated':
        return this.updatePlan(notification.params)
      case 'item/started': {
        if (notification.params.item.type === 'contextCompaction') return this.compaction(notification.params.item.id, false)
        const started = notification.params.item
        if (started.type === 'mcpToolCall') this.mcpCalls.set(started.id, { server: started.server, tool: started.tool })
        const item = this.withoutSecrets(toItem(started))
        if (!item) return
        const working = item.kind === 'command' || item.kind === 'tool_call' ? 'running_tool' : 'thinking'
        if (item.kind !== 'user_message') this.events.push({ type: 'thread.activity', activity: working })
        return this.events.push({ type: 'item.started', item })
      }
      case 'item/completed': {
        if (notification.params.item.type === 'contextCompaction') return this.compaction(notification.params.item.id, true)
        const item = this.withoutSecrets(toItem(notification.params.item))
        if (item) this.events.push({ type: 'item.completed', item })
        // Images an MCP tool returned (a screenshot), shown beside the call
        const done = notification.params.item
        this.mcpCalls.delete(done.id)
        if (done.type === 'mcpToolCall') for (const image of imagesIn(done.result?.content, done.id, done.tool)) this.events.push({ type: 'item.completed', item: image })
        return
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta':
        return this.events.push({ type: 'item.delta', itemId: notification.params.itemId, field: 'text', chunk: notification.params.delta })
      case 'item/commandExecution/outputDelta':
        return this.events.push({ type: 'item.delta', itemId: notification.params.itemId, field: 'output', chunk: notification.params.delta })
      case 'thread/name/updated': {
        const { threadName } = notification.params
        if (threadName) this.events.push({ type: 'title', title: threadName })
        return
      }
      case 'mcpServer/startupStatus/updated': {
        const { name, status, error } = notification.params
        // Only the vault's: those in Codex's own config are the user's to look after
        if (status === 'failed' && this.options.mcpServers?.some((server) => server.name === name)) {
          this.events.push({ type: 'item.completed', item: mcpNotice(name, error ?? 'it couldn’t be started, or reached') })
        }
        return
      }
      case 'account/rateLimits/updated': {
        const limits = codexRequestLimits(notification.params)
        if (limits) this.events.push({ type: 'limits', limits })
        return
      }
      case 'thread/tokenUsage/updated': {
        const { total, last, modelContextWindow } = notification.params.tokenUsage
        this.total = total
        const usage = turnUsage(total, this.totalAtTurnStart, this.price)
        this.usage = this.model ? { ...usage, models: { [this.model]: usage } } : usage
        // Its latest request: everything it sent, and what came back
        this.context = { tokens: last.totalTokens, ...(modelContextWindow ? { window: modelContextWindow } : {}) }
        this.events.push({ type: 'context', context: this.context })
      }
    }
  }

  /** Codex compacting the conversation: by itself as the context filled up, or because it was asked to */
  private compaction(id: string, done: boolean): void {
    const compaction = { trigger: this.compactAsked ? 'manual' as const : 'auto' as const, ...(this.context ? { before: this.context.tokens } : {}) }
    if (done) this.compactAsked = false
    else this.events.push({ type: 'thread.activity', activity: 'thinking' })
    this.events.push({
      type: done ? 'item.completed' : 'item.started',
      item: { id, kind: 'notice', level: 'info', code: 'compacted', compaction, status: done ? 'completed' : 'in_progress', text: done ? 'Compacted the conversation to free up context.' : 'Compacting the conversation…' },
    })
  }

  private withoutSecrets(item: Item | null): Item | null {
    if (!item || this.secrets.size === 0) return item
    let json = JSON.stringify(item)
    for (const secret of this.secrets) json = json.replaceAll(JSON.stringify(secret).slice(1, -1), '•••')
    return JSON.parse(json) as Item
  }

  /** Plans arrive as whole updates; they show as one plan item per turn, finished when the turn is */
  private updatePlan({ turnId, plan }: TurnPlanUpdatedNotification): void {
    const steps = plan.map(({ step, status }) => ({ text: step, status: status === 'completed' ? 'done' as const : status === 'inProgress' ? 'in_progress' as const : 'pending' as const }))
    const first = !this.plan
    this.plan = { id: `${turnId}:plan`, status: 'in_progress', kind: 'plan', steps }
    if (first) this.events.push({ type: 'item.started', item: this.plan })
  }

  /**
   * Codex asks before a command or edit its approval policy doesn't cover; the user answers through
   * `respond`. Or it asks the user questions (request_user_input), answered through `answer`
   */
  private ask(server: AppServer, request: ServerRequest): void {
    const approvalId = crypto.randomUUID()
    if (request.method === 'mcpServer/elicitation/request') return this.askMcp(server, request, approvalId)
    const { itemId } = request.params
    if (request.method === 'item/tool/requestUserInput') {
      const questions = request.params.questions.map(codexQuestion)
      this.questions.set(approvalId, (given) => {
        // (Not a very short one, which would blank out every word it's part of)
        for (const question of questions) if (question.secret) for (const value of given.answers[question.id] ?? []) if (value.length >= 4) this.secrets.add(value)
        // No answer at all: why, in place of each answer, so Codex doesn't take it for a skip
        const why = given.unanswered ? [describeAnswers(questions, given)] : undefined
        server.respond(request, { answers: Object.fromEntries(questions.map((question) => [question.id, { answers: why ?? given.answers[question.id] ?? [] }])) })
      })
      this.events.push({ type: 'question.asked', requestId: approvalId, itemId, questions })
    } else if (request.method === 'item/commandExecution/requestApproval') {
      const { command, cwd, reason } = request.params
      this.approvals.set(approvalId, (decision) => server.respond(request, { decision: decision === 'allow' ? 'accept' : 'decline' }))
      this.events.push({ type: 'approval.requested', approvalId, itemId, request: { tool: 'command', input: { command, cwd, reason } } })
    } else {
      const { reason } = request.params
      this.approvals.set(approvalId, (decision) => server.respond(request, { decision: decision === 'allow' ? 'accept' : 'decline' }))
      this.events.push({ type: 'approval.requested', approvalId, itemId, request: { tool: 'file_change', input: { reason } } })
    }
  }

  /**
   * Codex asks before an MCP tool call its policy doesn't cover. An MCP server can ask the user things
   * itself the same way (a form, a link to open), which there's no way to show: that's cancelled, and
   * the server goes on without
   */
  private askMcp(server: AppServer, request: Extract<ServerRequest, { method: 'mcpServer/elicitation/request' }>, approvalId: string): void {
    const { serverName } = request.params
    const respond = (action: McpServerElicitationRequestResponse['action']) =>
      server.respond(request, { action, content: action === 'accept' ? {} : null, _meta: null })
    const wanted = mcpApproval(request.params)
    if (!wanted) return respond('cancel')
    const call = [...this.mcpCalls].find(([, { server, tool }]) => server === serverName && tool === wanted.tool)?.[0]
    // Not said to have started: the approval still needs a step to show on
    const step = { id: approvalId, kind: 'tool_call' as const, name: wanted.tool, server: serverName, input: wanted.input }
    if (!call) this.events.push({ type: 'item.started', item: { ...step, status: 'in_progress' } })
    const itemId = call ?? step.id
    this.approvals.set(approvalId, (decision) => {
      respond(decision === 'allow' ? 'accept' : 'decline')
      if (!call) this.events.push({ type: 'item.completed', item: { ...step, status: decision === 'allow' ? 'completed' : 'failed' } })
    })
    this.events.push({ type: 'approval.requested', approvalId, itemId, request: { tool: `mcp__${serverName}__${wanted.tool}`, input: wanted.input } })
  }
}

/** What Codex wants approved, when it's an MCP tool call it's asking about: MCP's own way of asking the user, marked in its metadata */
export function mcpApproval({ _meta: meta }: McpServerElicitationRequestParams): { tool: string; input: unknown } | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta) || meta.codex_approval_kind !== 'mcp_tool_call') return undefined
  return { tool: typeof meta.tool_name === 'string' ? meta.tool_name : 'tool', input: meta.tool_params ?? {} }
}

/** One of request_user_input's questions. `isOther`: Codex takes an answer of the user's own as well as its options */
export function codexQuestion({ id, header, question, isOther, isSecret, options }: ToolRequestUserInputParams['questions'][number]): Question {
  const choices = (options ?? []).map(({ label, description }) => ({ label, ...(description ? { description } : {}) }))
  return {
    id, question, options: choices,
    ...(header ? { header } : {}),
    ...(choices.length > 0 && !isOther ? { noOther: true } : {}),
    ...(isSecret ? { secret: true } : {}),
  }
}

/** Codex's items, mapped onto the normalized kinds. Its own user messages are skipped: meshd records the input itself */
export function toItem(item: ThreadItem): Item | null {
  const base = { id: item.id, raw: item }
  const done = (status: string) => status === 'inProgress' ? 'in_progress' as const : status === 'completed' ? 'completed' as const : 'failed' as const
  switch (item.type) {
    case 'userMessage':
    case 'hookPrompt':
      return null
    case 'agentMessage':
      return { ...base, status: item.completedAtMs ? 'completed' : 'in_progress', kind: 'assistant_message', text: item.text }
    case 'reasoning':
      return {
        ...base, status: item.completedAtMs ? 'completed' : 'in_progress', kind: 'reasoning',
        text: item.content.join('\n') || undefined, summary: item.summary.join('\n') || undefined,
      }
    case 'commandExecution':
      return {
        ...base, status: done(item.status), kind: 'command', command: item.command, cwd: item.cwd,
        output: item.aggregatedOutput ?? undefined, exitCode: item.exitCode ?? undefined,
      }
    case 'fileChange':
      return {
        ...base, status: done(item.status), kind: 'file_change',
        changes: item.changes.map(({ path, kind, diff }) => ({ path, diff, op: kind.type === 'update' ? 'modify' as const : kind.type })),
      }
    case 'mcpToolCall':
      return {
        ...base, status: done(item.status), kind: 'tool_call', name: item.tool, server: item.server, input: item.arguments,
        output: item.error?.message ?? withoutImageData(item.result?.content), isError: Boolean(item.error),
        raw: { ...item, result: item.result && { ...item.result, content: withoutImageData(item.result.content) } },
      }
    case 'dynamicToolCall':
      return { ...base, status: done(item.status), kind: 'tool_call', name: item.tool, input: item.arguments, output: item.contentItems ?? undefined, isError: item.success === false }
    case 'webSearch':
      return { ...base, status: item.completedAtMs ? 'completed' : 'in_progress', kind: 'web_search', query: item.query, results: item.results ?? undefined }
    case 'collabAgentToolCall':
      return { ...base, status: 'completed', kind: 'subagent', description: item.prompt ?? item.tool }
    case 'imageGeneration': {
      // The picture itself comes as base64 in `result` (megabytes): kept out of the log, which gets the file Codex saved it to
      const { result: data, ...rest } = item as typeof item & { result?: string }
      const status = item.status === 'completed' ? 'completed' as const : item.failure || item.status === 'failed' ? 'failed' as const : 'in_progress' as const
      return {
        id: item.id, raw: rest, status, kind: 'image', source: 'generated', mimeType: 'image/png',
        path: item.savedPath ?? undefined,
        data: !item.savedPath && data ? data : undefined,
        caption: item.revisedPrompt ?? undefined,
        error: item.failure ? imageFailure(item.failure) : undefined,
      }
    }
    case 'imageView':
      return { ...base, status: 'completed', kind: 'image', source: 'viewed', path: item.path }
    case 'contextCompaction':
      return { ...base, status: 'completed', kind: 'notice', level: 'info', code: 'compacted', compaction: { trigger: 'auto' }, text: 'Compacted the conversation to free up context.' }
    default:
      // Unknown to us, but still shown, generically
      return { ...base, status: item.completedAtMs ? 'completed' : 'in_progress', kind: 'tool_call', name: item.type, input: item }
  }
}

function imageFailure(failure: { type: string; resetsAt?: number | null }): string {
  if (failure.type !== 'usageLimitExceeded') return 'The image couldn’t be made.'
  const resets = failure.resetsAt ? ` It resets ${new Date(failure.resetsAt * 1000).toLocaleString()}.` : ''
  return `The image generation limit is used up.${resets}`
}

function toCodexInput(input: UserInput): CodexInput {
  return input.type === 'text'
    ? { type: 'text', text: input.text, text_elements: [] }
    : { type: 'image', url: `data:${input.mimeType};base64,${input.data}` }
}

/**
 * What a turn used: the thread's totals now, less what they were when it began. Codex counts cached
 * input within input. Codex doesn't say what it cost, so it's priced from `price` when there is one
 */
export function turnUsage(total: TokenUsageBreakdown, before: TokenUsageBreakdown | null, price?: Price): Usage {
  const less = (key: keyof TokenUsageBreakdown) => Math.max(0, (total[key] ?? 0) - (before?.[key] ?? 0))
  const usage: Usage = {
    inputTokens: less('inputTokens'),
    outputTokens: less('outputTokens'),
    cacheReadTokens: less('cachedInputTokens'),
    cacheWriteTokens: less('cacheWriteInputTokens'),
  }
  if (price) usage.costUsd = costOf(usage, price)
  return usage
}
