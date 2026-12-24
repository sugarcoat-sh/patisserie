import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import type {
  AccountInfo, CanUseTool, ModelInfo as SdkModelInfo, Options, PermissionMode, Query,
  SDKAssistantMessage, SDKMessage, SDKPartialAssistantMessage, SDKRateLimitInfo, SDKResultMessage, SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk'

import {
  addUsage,
  type Activity, type ApprovalPolicy, type BackgroundTask, type CompactionResult, type ContextUsage, type Decision, type HarnessInfo, type Item, type LimitWindow, type ModelInfo, type ModelUsage, type Question, type QuestionAnswers, type Usage, type UserInput,
} from '@patisserie/core'

import { AsyncQueue } from '../async-queue'
import { mcpNotice, type ReadyMcpServer } from '../mcp'
import { sleep, which } from '../platform'
import { describeAnswers } from '../threads/questions'
import { agentHome, asThreadUser, threadUser } from '../thread-user'
import { startClaudeLogin } from './claude-login'
import type { HarnessAdapter, HarnessEvent, HarnessSession, LimitsReading, LoginFlow, StartOptions, TurnOptions, UpdatableHarness } from './harness'
import { imagesIn, isImagePath } from './images'
import { ModelList } from './model-list'
import { compareVersions, isMusl, newestRelease, packageVersion, sameRange, type HarnessVersions } from './versions'

type ClaudeSdk = typeof import('@anthropic-ai/claude-agent-sdk')
type PermissionResult = Awaited<ReturnType<CanUseTool>>

const SDK = '@anthropic-ai/claude-agent-sdk'

/** A copy of the Agent SDK (which ships Claude Code): its version, and its entry point */
export type SdkCopy = { version: string; entry: string; where: 'meshd' | 'harnesses' | 'updated' }

/** The SDK's entry point, and its version, as npm resolves it from `base` (a file there, or a package.json) */
function sdkFrom(base: string, where: SdkCopy['where']): SdkCopy | undefined {
  try {
    const entry = createRequire(base).resolve(SDK)
    const version = packageVersion(dirname(entry))
    return version ? { version, entry, where } : undefined
  } catch {
    return undefined
  }
}

/**
 * The copies of the Agent SDK this node could run, newest first: the one beside meshd (the images
 * install it with the bundle), the one in the harness folder (the desktop app installs it there only
 * when Claude is one of the harnesses picked), and any installed since to keep up (see
 * HarnessUpdates). Only those in the same range as the one this release came with, which meshd is
 * built against: a newer range may not work the same. None: this node doesn't offer Claude
 */
export function sdkCopies(harnessDir: string | undefined, versions: HarnessVersions | undefined): SdkCopy[] {
  const shipped = [
    sdkFrom(import.meta.url, 'meshd'),
    harnessDir ? sdkFrom(join(harnessDir, 'package.json'), 'harnesses') : undefined,
  ].filter((copy) => copy !== undefined)
  const baseline = shipped[0]?.version
  if (!baseline) return []
  const updated = (versions?.installed('claude') ?? [])
    .map((copy) => sdkFrom(join(copy.root, 'package.json'), 'updated'))
    .filter((copy) => copy !== undefined)
  // Ties go to the one shipped, which comes first
  return [...shipped, ...updated]
    .filter((copy) => sameRange(baseline, copy.version))
    .sort((a, b) => compareVersions(b.version, a.version))
}

/** Each SDK copy loaded once: a module, once imported, stays */
const loadedSdks = new Map<string, Promise<ClaudeSdk>>()

function loadSdk(entry: string): Promise<ClaudeSdk> {
  let loading = loadedSdks.get(entry)
  if (!loading) {
    loading = (import(pathToFileURL(entry).href) as Promise<ClaudeSdk>).catch((error: unknown) => {
      loadedSdks.delete(entry)
      throw error
    })
    loadedSdks.set(entry, loading)
  }
  return loading
}

type ContentBlock = SDKAssistantMessage['message']['content'][number]
type ToolUseBlock = Extract<ContentBlock, { type: 'tool_use' }>
type StreamEvent = SDKPartialAssistantMessage['event']
type UserContent = SDKUserMessage['message']['content']
type TextKind = 'text' | 'thinking'

const level = (id: string, label: string, description: string) => ({ id, label, description })
const OFF = level('off', 'Off', 'Answers straight away without thinking first. Fastest.')
const LOW = level('low', 'Low', 'Quick answers with a little thinking. Best for simple edits and questions.')
const MEDIUM = level('medium', 'Medium', 'Balanced thinking for most tasks.')
const HIGH = level('high', 'High', 'Thinks longer before acting. Best for tricky bugs and bigger changes.')
const XHIGH = level('xhigh', 'Extra high', 'Thinks longer still. Best for hard, long-running work.')
const MAX = level('max', 'Max', 'Thinks as long as it needs. Slowest; for the hardest problems.')
const EFFORTS: Record<string, ModelInfo['efforts'][number]> = { low: LOW, medium: MEDIUM, high: HIGH, xhigh: XHIGH, max: MAX }

/** The models this release knows: offered beside those Claude Code lists, and alone when it can’t say (see `listModels`) */
const MODELS: ModelInfo[] = [
  { id: 'claude-opus-5-6', label: 'Opus 5.6', efforts: [LOW, MEDIUM, HIGH, MAX], defaultEffort: 'high' },
  { id: 'claude-opus-5-5', label: 'Opus 5.5', efforts: [LOW, MEDIUM, HIGH, MAX], defaultEffort: 'high' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts: [OFF, LOW, MEDIUM, HIGH], defaultEffort: 'medium' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: [OFF, LOW, MEDIUM], defaultEffort: 'off' },
]

/** Where a thread starts, by model family, since Claude Code doesn't say */
const DEFAULT_EFFORTS: Record<string, string> = { fable: 'high', mythos: 'high', opus: 'high', sonnet: 'medium', haiku: 'low' }

/**
 * A model as Claude Code lists it. Newer Claude Code also says whether thinking can be turned off,
 * which its types don't have yet
 */
type ClaudeModel = SdkModelInfo & { supportsThinkingOff?: boolean }

/** `claude-opus-5-6` → "Opus 5.6"; undefined for an id that isn't shaped like that */
function modelLabel(id: string): string | undefined {
  const match = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/.exec(id)
  if (!match) return undefined
  const [, family, major, minor] = match
  return `${family![0]!.toUpperCase()}${family!.slice(1)} ${major}${minor ? `.${minor}` : ''}`
}

/**
 * The models Claude Code offers, as the picker shows them. Claude Code lists aliases ("opus", and
 * "default" for whichever it recommends), each with the model it stands for now: threads are given
 * that model, so they keep to it when the alias moves on, and the "default" row is dropped when it's
 * one of the others
 */
export function claudeModels(listed: ClaudeModel[]): ModelInfo[] {
  const rows = [...listed.filter((model) => model.value !== 'default'), ...listed.filter((model) => model.value === 'default')]
  const models = new Map<string, ModelInfo>()
  for (const model of rows) {
    const id = model.resolvedModel || model.value
    if (models.has(id)) continue
    const known = MODELS.find((info) => info.id === id)
    const canTurnOff = model.supportsThinkingOff ?? known?.efforts.some((effort) => effort.id === 'off') ?? false
    const levels = model.supportsEffort === false ? [] : (model.supportedEffortLevels ?? []).flatMap((effort) => EFFORTS[effort] ?? [])
    // Off alone is no choice, and would be where its threads start: without levels, Claude Code decides
    const efforts = canTurnOff && levels.length ? [OFF, ...levels] : levels
    const family = /^claude-([a-z]+)-/.exec(id)?.[1] ?? model.value
    const preferred = [known?.defaultEffort, DEFAULT_EFFORTS[family], 'high', 'medium']
    const defaultEffort = preferred.find((effort) => efforts.some((level) => level.id === effort)) ?? efforts[0]?.id ?? ''
    models.set(id, { id, label: modelLabel(id) ?? model.displayName, efforts, defaultEffort })
  }
  return [...models.values()]
}

/**
 * The models listed, then those this release knows that aren't. Claude Code lists only the model each
 * alias stands for now, but still runs the others: threads on the one before keep their efforts, and
 * a model newer than this Claude Code can be picked
 */
export function withKnownModels(listed: ModelInfo[]): ModelInfo[] {
  return [...listed, ...MODELS.filter((known) => !listed.some((model) => model.id === known.id))]
}

const MODELS_TIMEOUT_MS = 30_000

/**
 * The models a Claude Code started just to ask offers. It needs no sign-in and never calls the
 * model; the account's settings are left out, as for `/usage`
 */
async function askModels(sdk: ClaudeSdk, env: Record<string, string | undefined>): Promise<ModelInfo[]> {
  const input = new AsyncQueue<SDKUserMessage>()
  const query = sdk.query({ prompt: input, options: { cwd: agentHome(), env, settingSources: [], ...spawnAsThreadUser() } })
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Claude Code took too long to list its models')), MODELS_TIMEOUT_MS)
  })
  try {
    const models = claudeModels(await Promise.race([query.supportedModels(), timeout]))
    if (!models.length) throw new Error('Claude Code listed no models')
    return withKnownModels(models)
  } finally {
    clearTimeout(timer)
    input.end()
    query.close()
  }
}

/**
 * How a turn ended, from Claude Code's result message. An API error (not signed in, out of credit,
 * overloaded) still comes as subtype "success", with `is_error` set and the error text in `result`
 */
export function turnEnded(message: SDKResultMessage, interrupting: boolean, usage: Usage): Extract<HarnessEvent, { type: 'turn.ended' }> {
  if (interrupting) return { type: 'turn.ended', status: 'interrupted', usage }
  if (message.subtype !== 'success') {
    return { type: 'turn.ended', status: 'failed', usage, error: message.errors.join('\n') || message.subtype.replace(/^error_/, '').replaceAll('_', ' ') }
  }
  if (message.is_error) return { type: 'turn.ended', status: 'failed', usage, error: message.result || 'Claude reported an error' }
  return { type: 'turn.ended', status: 'completed', usage }
}

/** What a session has used so far, by model, as Claude Code counts it */
type SessionModels = SDKResultMessage['modelUsage']

/** `claude-opus-5-6[1m]` is the same model, with a longer context */
const modelId = (key: string, { canonicalModel }: SessionModels[string]) => canonicalModel || key.replace(/\[[^\]]*\]$/, '')

/**
 * What each turn used, from Claude Code's results. They carry what the whole session has used by then
 * (`total_cost_usd`, `modelUsage`), which goes on from where it was when a session is resumed, so a
 * turn's is what was added since the one before. Its subagents are in there too, by the model they ran
 */
export class ClaudeSpending {
  /** As of the last result. Undefined: the session was resumed, and what it had used by then isn't known */
  private before: SessionModels | undefined

  public constructor(resumed: boolean) {
    this.before = resumed ? undefined : {}
  }

  /** What a resumed session had used already */
  public resumedAt(models: SessionModels): void {
    this.before ??= models
  }

  public turn(message: SDKResultMessage): Usage {
    // The conversation's own requests in this turn: without its subagents, but never more than the turn's
    const own: Usage = {
      inputTokens: message.usage.input_tokens,
      outputTokens: message.usage.output_tokens,
      cacheReadTokens: message.usage.cache_read_input_tokens ?? 0,
      cacheWriteTokens: message.usage.cache_creation_input_tokens ?? 0,
    }
    const now = message.modelUsage
    // It ended before it could count (Claude Code crashed, say)
    if (!now || Object.keys(now).length === 0) return own
    const known = this.before
    this.before = now
    // What it cost can't be told from what the turns before it did
    if (!known) return own
    // Less than before: the session started over (`/clear`), and counts from nothing again
    const startedOver = Object.entries(known).some(([key, { costUSD }]) => costUSD > (now[key]?.costUSD ?? 0) + 1e-9)
    let turn: Usage | undefined
    for (const [key, model] of Object.entries(now)) {
      const then = startedOver ? undefined : known[key]
      const used: ModelUsage = {
        inputTokens: Math.max(0, model.inputTokens - (then?.inputTokens ?? 0)),
        outputTokens: Math.max(0, model.outputTokens - (then?.outputTokens ?? 0)),
        cacheReadTokens: Math.max(0, model.cacheReadInputTokens - (then?.cacheReadInputTokens ?? 0)),
        cacheWriteTokens: Math.max(0, model.cacheCreationInputTokens - (then?.cacheCreationInputTokens ?? 0)),
        costUsd: Math.max(0, model.costUSD - (then?.costUSD ?? 0)),
      }
      if (Object.values(used).some((amount) => amount > 0)) turn = addUsage(turn, { ...used, models: { [modelId(key, model)]: used } })
    }
    return turn ?? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, models: {} }
  }
}

/**
 * The plan's windows as they are after a request, which Claude Code passes on when they've changed
 * (it has them from the response). Newer Claude Code says both; its types don't have that yet. Older
 * says only the one that matters most, and only when it's running out
 */
export function claudeRequestLimits(info: SDKRateLimitInfo & { unifiedWindows?: Partial<Record<string, { utilization: number; resetsAt: number }>> }): LimitsReading | undefined {
  const window = (name: 'five_hour' | 'seven_day', windowMinutes: number): LimitWindow | undefined => {
    const said = info.unifiedWindows?.[name] ?? (info.rateLimitType === name ? info : undefined)
    if (typeof said?.utilization !== 'number') return undefined
    // Shares of one, and epoch seconds
    return { usedPercent: Math.round(said.utilization * 1000) / 10, windowMinutes, ...(said.resetsAt ? { resetsAt: said.resetsAt * 1000 } : {}) }
  }
  const session = window('five_hour', 5 * 60)
  const weekly = window('seven_day', 7 * 24 * 60)
  return session || weekly ? { ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) } : undefined
}

type UsageReport = Awaited<ReturnType<Query['usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET']>>
type UsageWindow = NonNullable<NonNullable<UsageReport['rate_limits']>['five_hour']>

const LIMITS_TIMEOUT_MS = 30_000

/** A claude.ai usage window, when it says how much is used */
function limitWindow(window: UsageWindow | null | undefined, windowMinutes: number): LimitWindow | undefined {
  if (typeof window?.utilization !== 'number') return undefined
  const resetsAt = window.resets_at ? Date.parse(window.resets_at) : NaN
  // The finer number is only for show: at the limit, it can be a little under
  const usedPercent = window.utilization >= 100 ? window.utilization : window.utilization_precise ?? window.utilization
  return { usedPercent, windowMinutes, ...(Number.isFinite(resetsAt) ? { resetsAt } : {}) }
}

/** What Claude Code's `/usage` says of the plan's five-hour and weekly windows */
export function claudeLimits(report: UsageReport): LimitsReading {
  const plan = report.subscription_type ?? undefined
  if (!report.rate_limits_available || !report.rate_limits) {
    return {
      ...(plan ? { plan } : {}),
      // A token from `claude setup-token` may only run the model, not read the account's usage
      unavailable: plan ? 'Claude didn’t say how much of the plan is used' : 'Only a claude.ai subscription has usage limits, and this sign-in can’t read them',
    }
  }
  const session = limitWindow(report.rate_limits.five_hour, 5 * 60)
  const weekly = limitWindow(report.rate_limits.seven_day, 7 * 24 * 60)
  return { ...(plan ? { plan } : {}), ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) }
}

/**
 * Who a sign-in belongs to, for telling servers on one account from others: the claude.ai account
 * (its email) and organization, hashed, since the app only needs to compare them. Absent when Claude
 * doesn't say, as for a token that can only run the model
 */
export function claudeAccount(info: AccountInfo | undefined): string | undefined {
  if (!info?.email) return undefined
  return createHash('sha256').update(`${info.email.toLowerCase()}\n${info.organization ?? ''}`).digest('hex').slice(0, 32)
}

/** Every way Claude might be signed in through the environment, so a reading uses only the one it's given */
function withoutCredentials(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const { CLAUDE_CODE_OAUTH_TOKEN: _token, ANTHROPIC_API_KEY: _key, ANTHROPIC_AUTH_TOKEN: _auth, CLAUDECODE: _nested, ...rest } = env
  return rest
}

/** `/usage`, from a Claude Code started just to ask it, with the environment `env` */
async function askUsage(sdk: ClaudeSdk, env: Record<string, string | undefined>): Promise<LimitsReading> {
  const input = new AsyncQueue<SDKUserMessage>()
  const query = sdk.query({ prompt: input, options: { cwd: agentHome(), env, settingSources: [], ...spawnAsThreadUser() } })
  try {
    // The SDK says this may change; one without it just can't say
    if (typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return { unavailable: 'This Claude Code can’t report plan usage' }
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Claude Code took too long to report plan usage')), LIMITS_TIMEOUT_MS)
    })
    try {
      // Whose account it is only groups the reading with others, so not knowing doesn't fail it
      const [report, info] = await Promise.race([Promise.all([
        query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }),
        query.accountInfo().catch(() => undefined),
      ]), timeout])
      const account = claudeAccount(info)
      return { ...claudeLimits(report), ...(account ? { account } : {}) }
    } finally {
      clearTimeout(timer)
    }
  } finally {
    input.end()
    query.close()
  }
}

const PERMISSION_MODES = { auto: 'bypassPermissions', risky: 'acceptEdits', ask: 'default' } satisfies Record<ApprovalPolicy, PermissionMode>

/**
 * Claude Code signed in on this machine itself (`claude login`): in ~/.claude/.credentials.json, or
 * on macOS in the login keychain ("Claude Code-credentials"; looking it up doesn't read the secret,
 * so there's no keychain prompt). Not for an orchestrator whose threads run in containers
 * (MESHD_RUNTIME docker or apple): they can't see either, and need a token in the vault.
 */
function signedInHere(): boolean {
  const runtime = process.env.MESHD_RUNTIME
  if (runtime === 'docker' || runtime === 'apple') return false
  if (existsSync(join(agentHome(), '.claude', '.credentials.json'))) return true
  if (process.platform !== 'darwin') return false
  const now = Date.now()
  if (keychainChecked && now - keychainChecked.at < KEYCHAIN_CHECK_MS) return keychainChecked.found
  let found = false
  try {
    execFileSync('security', ['find-generic-password', '-s', 'Claude Code-credentials'], { stdio: 'ignore', timeout: 5_000 })
    found = true
  } catch {
    // Not there (or no keychain)
  }
  keychainChecked = { at: now, found }
  return found
}

const KEYCHAIN_CHECK_MS = 30_000
let keychainChecked: { at: number; found: boolean } | null = null

/** Claude Code, driven through the Agent SDK (which ships the CLI itself) */
export class ClaudeHarness implements HarnessAdapter {
  public readonly id = 'claude'
  public readonly supports = { steer: true, approvals: true, resume: true }
  public readonly asks = true
  public readonly compaction = { manual: true, skip: true, idle: true }
  private readonly harnessDir: string | undefined
  private readonly limitsDir: string | undefined
  private readonly versions: HarnessVersions | undefined
  private readonly models = new ModelList(async ({ copy }, env) => askModels(await loadSdk(copy), { ...process.env, ...env }))

  /**
   * `harnessDir`: where to look for the SDK when it isn't installed beside meshd. `limitsDir`: where
   * this node keeps a Claude sign-in of its own, for reading the plan's usage (see `limits`).
   * `versions`: copies of the SDK installed since, to keep up (see HarnessUpdates)
   */
  public constructor(harnessDir?: string, { limitsDir, versions }: { limitsDir?: string; versions?: HarnessVersions } = {}) {
    this.harnessDir = harnessDir
    this.limitsDir = limitsDir
    this.versions = versions
  }

  /** Kept up to date from npm within the SDK's range that this release of meshd is built against */
  public readonly updates: UpdatableHarness = {
    package: SDK,
    current: (): { version?: string } => {
      const copy = sdkCopies(this.harnessDir, this.versions)[0]
      return copy ? { version: copy.version } : {}
    },
    pick: (versions: string[], latest: string | undefined): string | undefined => {
      const baseline = sdkCopies(this.harnessDir, undefined)[0]?.version
      return baseline ? newestRelease(versions, latest, (version) => sameRange(baseline, version)) : undefined
    },
  }

  public async probe(env: Record<string, string>): Promise<HarnessInfo> {
    const installed = sdkCopies(this.harnessDir, this.versions).length > 0
    const signedIn = Boolean(env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_API_KEY) || signedInHere()
    return {
      id: 'claude',
      installed,
      authed: signedIn,
      models: installed && signedIn ? await this.listModels(env) : MODELS,
      supports: this.supports,
    }
  }

  public start(options: StartOptions): HarnessSession {
    return new ClaudeSession(this.load(), options)
  }

  public async login(): Promise<LoginFlow> {
    return startClaudeLogin(claudeExecutable(this.newest()))
  }

  /**
   * The plan's usage, as `/usage` shows it: a Claude Code that's started, asked, and closed, with
   * no prompt, so the model is never called and none of the plan is spent asking. Asked with each
   * sign-in this server has, until one can say: its own sign-in for usage, the token harnesses run
   * with, then Claude Code signed in on the machine. A token from `setup-token` can't (it may only
   * run the model), and Claude prefers a token to anything else, so each is asked on its own
   */
  public async limits(env: Record<string, string>): Promise<LimitsReading> {
    const base = withoutCredentials({ ...process.env, ...env })
    const token = env.CLAUDE_CODE_OAUTH_TOKEN || process.env.CLAUDE_CODE_OAUTH_TOKEN
    const signIns: Record<string, string | undefined>[] = [
      ...(this.limitsDir && existsSync(this.limitsDir) ? [{ ...base, CLAUDE_CONFIG_DIR: this.limitsDir }] : []),
      ...(token ? [{ ...base, CLAUDE_CODE_OAUTH_TOKEN: token }] : []),
      ...(signedInHere() ? [base] : []),
    ]
    const canSignIn = this.limitsDir ? { canSignIn: true } : {}
    if (!signIns.length) {
      const apiKey = env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_API_KEY
      return { unavailable: apiKey ? 'An API key has no plan limits' : 'Claude isn’t signed in', ...canSignIn }
    }
    const sdk = await this.load()
    let reading: LimitsReading | undefined
    for (const signIn of signIns) {
      reading = await askUsage(sdk, signIn).catch((error: Error): LimitsReading => ({ unavailable: `Couldn’t read the plan’s usage: ${error.message}` }))
      if (reading.session || reading.weekly) return reading
    }
    return {
      ...reading,
      ...(this.limitsDir ? { unavailable: 'Claude’s sign-in here can run Claude but not read the plan’s usage. Sign in to show it.' } : {}),
      ...canSignIn,
    }
  }

  /** A sign-in of this server's own, kept for reading usage (see `limits`) */
  public limitsLogin(): Promise<LoginFlow> {
    if (!this.limitsDir) throw new Error('This node has nowhere to keep a sign-in')
    return startClaudeLogin(claudeExecutable(this.newest()), { limitsDir: this.limitsDir })
  }

  /**
   * The newest SDK here, looked for each time: one installed since a session started is the next
   * one's. Waits for an update under way that it should run (see HarnessVersions.settled)
   */
  private async load(): Promise<ClaudeSdk> {
    await this.versions?.settled()
    const copy = this.newest()
    if (!copy) throw new Error('The Claude Agent SDK isn’t installed here')
    return loadSdk(copy.entry)
  }

  /**
   * The models Claude Code offers, asked of the newest copy of the SDK, so a model it adds shows up
   * once the SDK updates, without a release of meshd. An install under way isn't waited for, as a
   * session does: the node's info shouldn't wait on it. The list depends on the account, so it's
   * kept for the credentials it was asked with (see ModelList). Until it can say, the models this
   * release knew
   */
  private async listModels(env: Record<string, string>): Promise<ModelInfo[]> {
    const copy = this.newest()
    if (!copy) return MODELS
    const account = JSON.stringify([env.CLAUDE_CODE_OAUTH_TOKEN, env.ANTHROPIC_API_KEY])
    return await this.models.get({ account, copy: copy.entry }, env) ?? MODELS
  }

  private newest(): SdkCopy | undefined {
    return sdkCopies(this.harnessDir, this.versions)[0]
  }
}

/**
 * The CLI the SDK ships for this platform (one package per platform; only the matching one
 * installs), beside the copy of the SDK that runs, else one on the PATH. On Linux, the one for this
 * C library first: a folder a server shares with its containers may have both
 */
function claudeExecutable(copy: SdkCopy | undefined): string {
  const platform = `${process.platform}-${process.arch}`
  const names = process.platform !== 'linux' ? [platform] : isMusl() ? [`${platform}-musl`, platform] : [platform, `${platform}-musl`]
  for (const name of copy ? names : []) {
    try {
      return createRequire(copy!.entry).resolve(`${SDK}-${name}/claude`)
    } catch {
      // Not this one
    }
  }
  const onPath = which('claude')
  if (!onPath) throw new Error('Can’t find the Claude Code CLI')
  return onPath
}

/**
 * Claude Code as the thread user (see thread-user.ts), when there is one: the SDK starts it, so
 * through its hook. Without one, the SDK starts it as usual
 */
function spawnAsThreadUser(): Pick<Options, 'spawnClaudeCodeProcess'> {
  if (!threadUser()) return {}
  return {
    spawnClaudeCodeProcess: ({ command, args, cwd, env, signal }) =>
      spawn(command, args, { ...asThreadUser({ cwd, env }), signal, stdio: ['pipe', 'pipe', 'ignore'] }) as ReturnType<NonNullable<Options['spawnClaudeCodeProcess']>>,
  }
}

/** When to look for Claude Code's title after a turn ends: at once, then while it may still be writing it */
const TITLE_LOOKUPS_MS = [500, 5_000, 20_000]

class ClaudeSession implements HarnessSession {
  public readonly events = new AsyncQueue<HarnessEvent>()
  public resumeToken: string | undefined

  private readonly input = new AsyncQueue<SDKUserMessage>()
  /** The SDK's query, once the SDK has loaded */
  private readonly query: Promise<Query>
  private readonly sdk: Promise<ClaudeSdk>
  private readonly turns = new ClaudeTurns()
  private readonly approvals = new Map<string, (decision: Decision) => void>()
  /** AskUserQuestion calls waiting on the user, by request id */
  private readonly questions = new Map<string, (answers: QuestionAnswers) => void>()
  private readonly approval: ApprovalPolicy
  private readonly cwd: string
  /** The vault's MCP servers it was started with, but for those the user was told aren't there */
  private readonly mcpServers: Set<string>
  private title: string | undefined
  private closed = false
  /** Compacting by itself is off for the turn running (`TurnOptions.autoCompact`) */
  private autoCompactOff = false
  /**
   * Input waits behind a change of settings (turning compacting off for its turn), so the turn starts
   * with it in force
   */
  private settled: Promise<unknown> = Promise.resolve()
  /** What a resumed session had used already is known, or won't be */
  private readonly counted: Promise<void>

  public constructor(sdk: Promise<ClaudeSdk>, options: StartOptions) {
    this.resumeToken = options.resume
    this.approval = options.approval
    this.cwd = options.cwd
    this.mcpServers = new Set(options.mcpServers?.map((server) => server.name))
    this.sdk = sdk
    this.turns.cacheTtlMs = cacheTtlFor(options.env)
    this.turns.spending = new ClaudeSpending(Boolean(options.resume))
    this.query = sdk.then((loaded) => loaded.query({ prompt: this.input, options: this.queryOptions(options) }))
    this.counted = options.resume ? this.countBefore() : Promise.resolve()
    void this.pump()
  }

  public send(input: UserInput[], options?: TurnOptions): void {
    this.turns.sent()
    // Options come only with a turn's first input, never a steer
    if (options) this.setAutoCompact(options.autoCompact !== false)
    this.push(input.map(toContentBlock))
  }

  /** Claude Code's `/compact`: a turn that only compacts the conversation */
  public compact(): void {
    this.turns.sent()
    this.turns.compactRequested()
    this.setAutoCompact(true)
    this.push([{ type: 'text', text: '/compact' }])
  }

  private push(content: ReturnType<typeof toContentBlock>[]): void {
    const message: SDKUserMessage = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
    this.settled = this.settled.then(() => this.input.push(message))
  }

  /**
   * Turn Claude Code's compacting by itself off for a turn, or back on, in the session's own flag
   * settings (null puts back what its settings files say)
   */
  private setAutoCompact(on: boolean): void {
    if (this.autoCompactOff === !on) return
    this.autoCompactOff = !on
    this.settled = this.settled
      .then(() => this.query)
      .then((query) => query.applyFlagSettings({ autoCompactEnabled: on ? null : false }))
      .catch((error: Error) => console.warn(`Couldn’t turn Claude’s auto-compaction ${on ? 'back on' : 'off'}: ${error.message}`))
  }

  public async interrupt(): Promise<void> {
    this.turns.interrupting = true
    await (await this.query).interrupt()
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
    this.closed = true
    this.input.end()
    this.query.then((query) => query.close(), () => {})
  }

  private queryOptions({ cwd, model, effort, resume, approval, env, context, titleOnly, mcpServers, skills }: StartOptions): Options {
    return {
      cwd,
      model,
      resume,
      // Turns can start and end without us (a background task wakes the agent); this has Claude Code say when
      env: { ...process.env, ...env, CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1' },
      // meshd compacts an idle conversation itself, when it says it will (see Threads), so Claude Code doesn't on its own
      settings: { idleCompaction: false },
      ...spawnAsThreadUser(),
      includePartialMessages: true,
      settingSources: titleOnly ? [] : ['user', 'project', 'local'],
      ...(mcpServers?.length ? { mcpServers: claudeMcpServers(mcpServers), mcpServersDelivery: 'initialize' as const } : {}),
      ...(skills ? { plugins: [{ type: 'local' as const, path: skills }] } : {}),
      ...(titleOnly && { tools: [], persistSession: false, maxTurns: 1, strictMcpConfig: true }),
      systemPrompt: titleOnly ? context : { type: 'preset', preset: 'claude_code', append: context || undefined },
      permissionMode: PERMISSION_MODES[approval],
      allowDangerouslySkipPermissions: approval === 'auto',
      // Always: AskUserQuestion comes through here whatever the policy, since only the user can answer it
      canUseTool: this.ask,
      ...(effort === 'off' ? { thinking: { type: 'disabled' } } : effort ? { effort: effort as Options['effort'] } : {}),
    }
  }

  /**
   * Ask Claude Code what the session it resumes had used so far, as its results go on counting from
   * there (see ClaudeSpending). Asked before its first turn, and not waited for until that ends
   */
  private async countBefore(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const query = await this.query
      if (typeof query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET !== 'function') return
      const late = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), LIMITS_TIMEOUT_MS)
      })
      const report = await Promise.race([query.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET({ skipBehaviors: true }), late])
      if (report) this.turns.spending.resumedAt(report.session.model_usage)
    } catch {
      // It can't say: the next turn goes without its cost, rather than with every earlier turn's in it
    } finally {
      clearTimeout(timer)
    }
  }

  private async pump(): Promise<void> {
    try {
      for await (const message of await this.query) {
        if (message.type === 'result') await this.counted
        if (message.type === 'system' && message.subtype === 'init') {
          this.resumeToken = message.session_id
          // The CLI is up and has the prompt; nothing back from the model yet
          this.events.push({ type: 'thread.activity', activity: 'requesting' })
          for (const { name, status } of message.mcp_servers ?? []) this.notStarted(name, status)
        }
        if (message.type === 'result') {
          void this.lookUpTitle()
          void this.measureContext()
        }
        for (const event of this.turns.handle(message)) {
          this.events.push(event)
          // A turn we turned compacting off for is over: back on, for whatever wakes the agent next
          if (event.type === 'turn.ended') this.setAutoCompact(true)
        }
      }
    } catch (error) {
      this.events.push({ type: 'turn.ended', status: 'failed', error: error instanceof Error ? error.message : String(error) })
    } finally {
      this.events.end()
    }
  }

  /** Say so, once, when one of the vault's MCP servers didn't start (its own config's are the user's to look after) */
  private notStarted(name: string, status: string): void {
    if (!this.mcpServers.has(name) || (status !== 'failed' && status !== 'needs-auth')) return
    this.mcpServers.delete(name)
    this.events.push({ type: 'item.completed', item: mcpNotice(name, status === 'failed' ? 'it couldn’t be started, or reached' : 'it wants a sign-in, or its token wasn’t accepted') })
  }

  /**
   * How full the context is, as Claude Code's `/context` sees it (from its latest request, with no
   * token counting): the window it compacts against and when it would. Asked after each result
   */
  private async measureContext(): Promise<void> {
    const query = await this.query
    if (typeof query.getContextUsage !== 'function') return
    const usage = await query.getContextUsage({ detail: 'summary' }).catch(() => undefined)
    if (!usage || this.closed) return
    const event = this.turns.measured({
      tokens: usage.totalTokens,
      window: usage.rawMaxTokens || undefined,
      // While a turn has it off, it still compacts there otherwise
      compactAt: usage.isAutoCompactEnabled || this.autoCompactOff ? usage.autoCompactThreshold : undefined,
      keepCompactAt: this.autoCompactOff,
    })
    if (event) this.events.push(event)
  }

  /**
   * Claude Code names a session itself (its AI title) a little after the first turn, in the session
   * file; the SDK reports it as `customTitle`. Look after each turn, again shortly after if not there yet
   */
  private async lookUpTitle(): Promise<void> {
    for (const delay of TITLE_LOOKUPS_MS) {
      await sleep(delay)
      if (this.closed || !this.resumeToken) return
      const info = await (await this.sdk).getSessionInfo(this.resumeToken, { dir: this.cwd }).catch(() => undefined)
      const title = info?.customTitle ?? (info?.summary && info.summary !== info.firstPrompt ? info.summary : undefined)
      if (!title) continue
      if (title !== this.title) {
        this.title = title
        this.events.push({ type: 'title', title })
      }
      return
    }
  }

  /**
   * Claude asks before a tool the approval policy doesn't cover; the user answers through `respond`.
   * AskUserQuestion comes here too, under any policy: a question for the user, answered through `answer`.
   * With `auto`, nothing else should: what does anyway is refused, as it was before this was set
   */
  private ask: CanUseTool = (tool, input, { toolUseID }) => {
    if (tool === ASK_TOOL) return this.question(input, toolUseID)
    if (this.approval === 'auto') return Promise.resolve({ behavior: 'deny', message: 'This thread runs without asking the user, and this needs their say-so.' })
    return this.approve(tool, input, toolUseID)
  }

  private approve = (tool: string, input: Record<string, unknown>, toolUseID: string): Promise<PermissionResult> => new Promise((resolve) => {
    const approvalId = crypto.randomUUID()
    this.approvals.set(approvalId, (decision) => resolve(decision === 'allow'
      ? { behavior: 'allow', updatedInput: input }
      : { behavior: 'deny', message: 'The user denied this.' }))
    this.events.push({ type: 'approval.requested', approvalId, itemId: toolUseID, request: { tool, input } })
  })

  /** AskUserQuestion: the questions go to the user, and the answers back into the tool's input, keyed by question */
  private question(input: Record<string, unknown>, toolUseID: string): Promise<PermissionResult> {
    return new Promise((resolve) => {
      const requestId = crypto.randomUUID()
      const questions = claudeQuestions(input)
      this.questions.set(requestId, (answers) => resolve(claudeAnswer(input, questions, answers)))
      this.events.push({ type: 'question.asked', requestId, itemId: toolUseID, questions })
    })
  }
}

/** MCP servers as the SDK takes them */
const claudeMcpServers = (servers: ReadyMcpServer[]): NonNullable<Options['mcpServers']> =>
  Object.fromEntries(servers.map(({ name, transport }) => [name, transport]))

/** Claude Code's tool for asking the user questions */
const ASK_TOOL = 'AskUserQuestion'

/** AskUserQuestion's questions. Claude keys answers by the question itself, so that's the id */
export function claudeQuestions(input: Record<string, unknown>): Question[] {
  const asked = Array.isArray(input.questions) ? input.questions as Record<string, unknown>[] : []
  return asked.filter((question) => typeof question?.question === 'string').map((question) => ({
    id: question.question as string,
    question: question.question as string,
    ...(typeof question.header === 'string' && question.header ? { header: question.header } : {}),
    options: (Array.isArray(question.options) ? question.options as Record<string, unknown>[] : [])
      .filter((option) => typeof option?.label === 'string')
      .map((option) => ({
        label: option.label as string,
        ...(typeof option.description === 'string' && option.description ? { description: option.description } : {}),
        ...(typeof option.preview === 'string' && option.preview ? { preview: option.preview } : {}),
      })),
    ...(question.multiSelect === true ? { multiSelect: true } : {}),
  }))
}

/**
 * What Claude gets back: the answers in the tool's input (a multiple choice comma-separated, a skipped
 * question "[No preference]", which Claude reads as no answer). No answer at all refuses the tool,
 * saying why
 */
export function claudeAnswer(input: Record<string, unknown>, questions: Question[], answers: QuestionAnswers): PermissionResult {
  if (answers.unanswered) return { behavior: 'deny', message: describeAnswers(questions, answers) }
  const answered = Object.fromEntries(questions.map((question) => [question.id, (answers.answers[question.id] ?? []).join(', ') || '[No preference]']))
  return { behavior: 'allow', updatedInput: { ...input, answers: answered } }
}

type TurnEnded = Extract<HarnessEvent, { type: 'turn.ended' }>

/**
 * Where Claude's turns begin and end, around the items the Translator makes. Most turns start with
 * a `send`, but the agent can start one itself: a background command or monitor it left running
 * fires or finishes, and Claude Code wakes it to deal with that, with nothing sent. That turn is
 * `turn.began`, so it's kept like any other rather than lost between turns.
 *
 * Claude Code says when it's working (`session_state_changed`, with
 * CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS): `running` while it's idle is a turn of its own, and `idle`
 * is when a turn is over, which may be after more than one result (background agents finishing).
 * One that doesn't say ends each turn at its result, and anything after that starts a new one
 */
export class ClaudeTurns {
  /** Set when we ask Claude to stop: the turn it stops is interrupted, whatever its result says */
  public interrupting = false
  private readonly translator = new Translator()
  private inTurn = false
  /** Claude Code reports its state: turns end when it's idle again, not at their result */
  private reportsState = false
  /** The turn's ending, from its result, held until Claude Code is idle */
  private ending: TurnEnded | undefined
  /** Notices that came while no turn ran, for the turn they start (or the next) */
  private held: HarnessEvent[] = []
  /** Tells what each turn used from Claude Code's running count */
  public spending = new ClaudeSpending(false)
  /** Tasks that have run in the background: their ends are worth a notice; a foreground subagent's aren't */
  private readonly backgrounded = new Set<string>()
  /**
   * How long Claude's prompt cache keeps the conversation: an hour on a Claude subscription, five
   * minutes on an API key, unless what its requests write says otherwise
   */
  public cacheTtlMs = HOUR_MS
  /** How full the context is, as last measured */
  private context: ContextUsage | undefined
  /** The compaction under way: its notice, as started */
  private compacting: Item | undefined
  /** The next compaction is the one asked for (`/compact`), whatever Claude Code calls it */
  private manualCompaction = false

  /** Input went to Claude: a turn starts, unless one is running already (it steers that) */
  public sent(): void {
    this.inTurn = true
  }

  /** The input sent is `/compact` */
  public compactRequested(): void {
    this.manualCompaction = true
  }

  /**
   * The context as Claude Code measures it (`getContextUsage`), with when its cache runs out. While
   * compacting by itself is off for a turn, `keepCompactAt` keeps when it would compact otherwise
   */
  public measured({ keepCompactAt, ...measured }: ContextUsage & { keepCompactAt?: boolean }): HarnessEvent | undefined {
    const compactAt = measured.compactAt ?? (keepCompactAt ? this.context?.compactAt : undefined)
    return this.setContext({ ...measured, ...(compactAt ? { compactAt } : {}), ...this.cacheExpiry() })
  }

  public handle(message: SDKMessage): HarnessEvent[] {
    if (message.type === 'system') return this.fromSystem(message)
    if (message.type === 'result') {
      const ended = turnEnded(message, this.interrupting, this.spending.turn(message))
      this.interrupting = false
      if (!this.reportsState) {
        this.ended()
        return [ended]
      }
      // More than one result in a turn (background agents reporting in): it ends as the last one did, having used all of them
      this.ending = this.ending?.usage && ended.usage ? { ...ended, usage: addUsage(this.ending.usage, ended.usage) } : ended
      return []
    }
    if (message.type === 'rate_limit_event') {
      const limits = claudeRequestLimits(message.rate_limit_info)
      return limits ? [{ type: 'limits', limits }] : []
    }
    // The conversation's own requests (not its subagents') say how full its context is
    const context = message.type === 'assistant' && message.parent_tool_use_id === null ? this.fromRequest(message.message) : undefined
    const events = this.translator.translate(message)
    // Claude working with nothing sent, from a Claude Code that doesn't report its state
    const all = this.inTurn || events.length === 0 ? events : [...this.begin(), ...events]
    return context ? [context, ...all] : all
  }

  /**
   * The context after one of the conversation's own requests (not a subagent's): everything it sent,
   * cached or not, and what came back. Its cache writes say how long the cache keeps it
   */
  private fromRequest(response: SDKAssistantMessage['message']): HarnessEvent | undefined {
    const { usage } = response
    if (!usage) return undefined
    const written = usage.cache_creation
    if (written?.ephemeral_1h_input_tokens) this.cacheTtlMs = HOUR_MS
    else if (written?.ephemeral_5m_input_tokens) this.cacheTtlMs = 5 * MINUTE_MS
    const tokens = usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + usage.output_tokens
    return this.setContext({ ...this.context, tokens, ...this.cacheExpiry() })
  }

  private cacheExpiry(): Pick<ContextUsage, 'cacheExpiresAt'> {
    return { cacheExpiresAt: Date.now() + this.cacheTtlMs }
  }

  /** A new measure of the context, if it's news */
  private setContext(context: ContextUsage): HarnessEvent | undefined {
    const before = this.context
    this.context = context
    if (before && JSON.stringify({ ...before, cacheExpiresAt: 0 }) === JSON.stringify({ ...context, cacheExpiresAt: 0 }) && (context.cacheExpiresAt ?? 0) - (before.cacheExpiresAt ?? 0) < MINUTE_MS) return undefined
    return { type: 'context', context }
  }

  /** Something to show in the conversation: in the turn running, else held for the next */
  private shown(...events: HarnessEvent[]): HarnessEvent[] {
    if (this.inTurn) return events
    this.held.push(...events)
    return []
  }

  /** Claude Code began compacting the conversation: by itself as the context filled up, or for `/compact` */
  private compactionStarted(uuid: string): HarnessEvent[] {
    if (this.compacting) return []
    const compaction: CompactionResult = { trigger: this.manualCompaction ? 'manual' : 'auto', ...(this.context ? { before: this.context.tokens } : {}) }
    this.compacting = { id: `compact:${uuid}`, kind: 'notice', level: 'info', code: 'compacted', text: 'Compacting the conversation…', compaction, status: 'in_progress' }
    return this.shown(activity('thinking'), { type: 'item.started', item: this.compacting })
  }

  /** It's done: what it left of the context. `failed`: why it couldn't */
  private compactionEnded(uuid: string, outcome: { failed: string } | { before: number; after?: number; trigger: 'manual' | 'auto' }): HarnessEvent[] {
    const started = this.compacting
    const trigger = this.manualCompaction ? 'manual' : 'trigger' in outcome ? outcome.trigger : started?.kind === 'notice' ? started.compaction?.trigger ?? 'auto' : 'auto'
    this.compacting = undefined
    this.manualCompaction = false
    const id = started?.id ?? `compact:${uuid}`
    if ('failed' in outcome) {
      const text = `Couldn’t compact the conversation${outcome.failed ? `: ${outcome.failed}` : ''}`
      return this.shown({ type: 'item.completed', item: { id, kind: 'notice', level: 'warn', code: 'compacted', text, compaction: { trigger }, status: 'failed' } })
    }
    const { before, after } = outcome
    const text = after === undefined ? 'Compacted the conversation' : `Compacted the conversation from ${tokenCount(before)} to ${tokenCount(after)} tokens`
    const done: HarnessEvent = { type: 'item.completed', item: { id, kind: 'notice', level: 'info', code: 'compacted', text, compaction: { trigger, before, ...(after === undefined ? {} : { after }) }, status: 'completed' } }
    // What's left of the context: the summary, and what it kept (the window and when it compacts stay)
    const context = after === undefined ? undefined : this.setContext({ ...this.context, tokens: after })
    return [...(context ? [context] : []), ...this.shown(done)]
  }

  private fromSystem(message: Extract<SDKMessage, { type: 'system' }>): HarnessEvent[] {
    switch (message.subtype) {
      case 'status':
        if (message.status === 'compacting') return this.compactionStarted(message.uuid)
        if (message.compact_result === 'failed') return this.compactionEnded(message.uuid, { failed: message.compact_error ?? '' })
        return []
      case 'compact_boundary': {
        const { pre_tokens: before, post_tokens: after, trigger } = message.compact_metadata
        return this.compactionEnded(message.uuid, { before, after, trigger })
      }
      case 'session_state_changed': {
        this.reportsState = true
        if (message.state === 'running') return this.inTurn ? [] : this.begin()
        if (message.state !== 'idle' || !this.ending) return []
        const ended = this.ending
        this.ending = undefined
        this.ended()
        return [ended]
      }
      case 'background_tasks_changed': {
        // Ambient tasks (watchers Claude Code starts for itself) aren't the agent's doing
        const tasks: BackgroundTask[] = message.tasks
          .filter((task) => !task.ambient)
          .map((task) => ({ id: task.task_id, kind: task.task_type, description: task.description }))
        for (const task of tasks) this.backgrounded.add(task.id)
        return [{ type: 'background', tasks }]
      }
      case 'task_started':
        if (message.is_backgrounded) this.backgrounded.add(message.task_id)
        return []
      case 'task_updated':
        if (message.patch.is_backgrounded) this.backgrounded.add(message.task_id)
        return []
      case 'task_notification': {
        if (!this.backgrounded.has(message.task_id) || message.ambient || message.skip_transcript) return []
        this.backgrounded.delete(message.task_id)
        return this.shown({ type: 'item.completed', item: taskNotice(message) })
      }
      default:
        return []
    }
  }

  /** A turn is over: so is any compaction in it that never said it ended (the turn's end ends it, for the app) */
  private ended(): void {
    this.inTurn = false
    this.compacting = undefined
    this.manualCompaction = false
  }

  private begin(): HarnessEvent[] {
    this.inTurn = true
    const held = this.held
    this.held = []
    return [{ type: 'turn.began' }, ...held]
  }
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/**
 * How long Claude's prompt cache keeps the conversation, until its requests say: as Claude Code
 * decides it, from CLAUDE_CODE_PROMPT_CACHE_TTL, else an hour on a subscription and five minutes on an
 * API key (Claude Code prefers a subscription's token when it has both)
 */
export function cacheTtlFor(env: Record<string, string | undefined>): number {
  const set = env.CLAUDE_CODE_PROMPT_CACHE_TTL ?? process.env.CLAUDE_CODE_PROMPT_CACHE_TTL
  if (set === '1h') return HOUR_MS
  if (set === '5m') return 5 * MINUTE_MS
  const apiKey = env.ANTHROPIC_API_KEY ?? process.env.ANTHROPIC_API_KEY
  const token = env.CLAUDE_CODE_OAUTH_TOKEN ?? process.env.CLAUDE_CODE_OAUTH_TOKEN
  return apiKey && !token ? 5 * MINUTE_MS : HOUR_MS
}

/** "182k", "1.2M": a number of tokens, for a line in the conversation */
function tokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return String(tokens)
}

/** A background task ended: a line in the conversation, since the agent may be about to act on it */
function taskNotice(message: Extract<SDKMessage, { subtype: 'task_notification' }>): Item {
  const ended = { completed: 'finished', failed: 'failed', stopped: 'was stopped' }[message.status]
  return {
    id: `task:${message.task_id}:${message.run_id ?? message.uuid}`,
    kind: 'notice',
    level: message.status === 'failed' ? 'warn' : 'info',
    text: message.summary || `A background task ${ended}`,
    status: 'completed',
  }
}

/**
 * Turns Claude's messages into normalized items. Text and thinking stream block by block, then
 * arrive whole in an assistant message; tool calls arrive whole, and their results come back later
 * in a user message. The translator keeps just enough state to pair those up.
 */
class Translator {
  private messageId = ''
  /** Item ids of the streaming message's blocks, by block index */
  private readonly streamingBlocks = new Map<number, string>()
  /** Streamed text and thinking items awaiting their whole block, per message and kind, oldest first */
  private readonly awaitingWhole = new Map<string, string[]>()
  /** Tool calls awaiting their results */
  private readonly toolCalls = new Map<string, Item>()

  public translate(message: SDKMessage): HarnessEvent[] {
    switch (message.type) {
      case 'stream_event': return this.fromStream(message.event, message.parent_tool_use_id)
      case 'assistant': return message.message.content.flatMap((block) => this.fromBlock(message.message.id, block, message.parent_tool_use_id))
      case 'user': return this.fromToolResults(message.message.content)
      default: return []
    }
  }

  private fromStream(event: StreamEvent, parent: string | null): HarnessEvent[] {
    switch (event.type) {
      case 'message_start':
        this.messageId = event.message.id
        this.streamingBlocks.clear()
        return []
      case 'content_block_start': {
        const block = event.content_block
        if (block.type === 'tool_use') return [activity('running_tool')]
        if (block.type !== 'text' && block.type !== 'thinking') return []
        const id = `${this.messageId}:${event.index}`
        this.streamingBlocks.set(event.index, id)
        this.awaiting(this.messageId, block.type).push(id)
        return [activity('thinking'), { type: 'item.started', item: textItem(id, block.type, '', parent) }]
      }
      case 'content_block_delta': {
        const itemId = this.streamingBlocks.get(event.index)
        const { delta } = event
        const chunk = delta.type === 'text_delta' ? delta.text : delta.type === 'thinking_delta' ? delta.thinking : ''
        return itemId && chunk ? [{ type: 'item.delta', itemId, field: 'text', chunk }] : []
      }
      default:
        return []
    }
  }

  private fromBlock(messageId: string, block: ContentBlock, parent: string | null): HarnessEvent[] {
    if (block.type === 'text' || block.type === 'thinking') {
      const queue = this.awaiting(messageId, block.type)
      const id = queue.shift() ?? `${messageId}:${block.type}:${crypto.randomUUID()}`
      if (queue.length === 0) this.awaitingWhole.delete(`${messageId}:${block.type}`)
      const item = textItem(id, block.type, block.type === 'text' ? block.text : block.thinking, parent)
      return [{ type: 'item.completed', item: { ...item, status: 'completed' } }]
    }
    if (block.type === 'tool_use') {
      const item = toolItem(block, parent)
      this.toolCalls.set(block.id, item)
      return [{ type: 'item.started', item }]
    }
    return []
  }

  private fromToolResults(content: UserContent): HarnessEvent[] {
    if (typeof content === 'string') return []
    return content.flatMap((block): HarnessEvent[] => {
      if (block.type !== 'tool_result') return []
      const item = this.toolCalls.get(block.tool_use_id)
      if (!item) return []
      this.toolCalls.delete(block.tool_use_id)
      const done: HarnessEvent = { type: 'item.completed', item: withResult(item, resultText(block.content), block.is_error ?? false) }
      return [done, ...this.imagesFrom(item, block.content, block.is_error ?? false)]
    })
  }

  /**
   * Images a tool gave the agent: an image file it read (shown from the file, not the copy in the
   * result), or ones a tool sent back, such as a screenshot
   */
  private imagesFrom(item: Item, content: unknown, isError: boolean): HarnessEvent[] {
    if (isError) return []
    const raw = item.raw as ToolUseBlock | undefined
    const path = raw?.name === 'Read' ? String((raw.input as { file_path?: string }).file_path ?? '') : ''
    if (path && isImagePath(path)) {
      return [{ type: 'item.completed', item: { id: `${item.id}:image`, status: 'completed', parentItemId: item.parentItemId, kind: 'image', source: 'viewed', path } }]
    }
    const caption = item.kind === 'tool_call' ? item.name : raw?.name ?? ''
    return imagesIn(content, item.id, caption, item.parentItemId).map((image) => ({ type: 'item.completed', item: image }))
  }

  private awaiting(messageId: string, kind: TextKind): string[] {
    const key = `${messageId}:${kind}`
    if (!this.awaitingWhole.has(key)) this.awaitingWhole.set(key, [])
    return this.awaitingWhole.get(key)!
  }
}

const activity = (activity: Activity): HarnessEvent => ({ type: 'thread.activity', activity })

const textItem = (id: string, kind: TextKind, text: string, parent: string | null): Item => ({
  id,
  status: 'in_progress',
  parentItemId: parent ?? undefined,
  ...(kind === 'text' ? { kind: 'assistant_message', text } : { kind: 'reasoning', text }),
})

/** Claude's tools, mapped onto the normalized kinds. Anything unrecognised is a generic tool call */
function toolItem(block: ToolUseBlock, parent: string | null): Item {
  const input = block.input as Record<string, any>
  const base = { id: block.id, status: 'in_progress', parentItemId: parent ?? undefined, raw: block } as const
  switch (block.name) {
    case 'Bash':
      return { ...base, kind: 'command', command: String(input.command ?? '') }
    case 'Write':
      return { ...base, kind: 'file_change', changes: [{ path: String(input.file_path), op: 'add' }] }
    case 'Edit':
    case 'MultiEdit':
    case 'NotebookEdit':
      return { ...base, kind: 'file_change', changes: [{ path: String(input.file_path ?? input.notebook_path), op: 'modify' }] }
    case 'TodoWrite':
      return {
        ...base,
        kind: 'plan',
        steps: (input.todos ?? []).map((todo: { content: string; status: string }) => ({
          text: todo.content,
          status: todo.status === 'completed' ? 'done' : todo.status === 'in_progress' ? 'in_progress' : 'pending',
        })),
      }
    case 'Task':
    case 'Agent':
      return { ...base, kind: 'subagent', description: String(input.description ?? '') }
    case 'WebSearch':
      return { ...base, kind: 'web_search', query: String(input.query ?? '') }
    default: {
      const [, server, name] = /^mcp__(.+?)__(.+)$/.exec(block.name) ?? []
      return { ...base, kind: 'tool_call', name: name ?? block.name, server, input: block.input }
    }
  }
}

function withResult(item: Item, output: string, isError: boolean): Item {
  const status = isError ? 'failed' : 'completed'
  switch (item.kind) {
    case 'command': return { ...item, status, output }
    case 'tool_call': return { ...item, status, output, isError }
    case 'web_search': return { ...item, status, results: output }
    default: return { ...item, status }
  }
}

function resultText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((part: { type: string; text?: string }) => (part.type === 'text' ? part.text : `[${part.type}]`)).join('\n')
}

function toContentBlock(input: UserInput) {
  return input.type === 'text'
    ? { type: 'text' as const, text: input.text }
    : { type: 'image' as const, source: { type: 'base64' as const, media_type: input.mimeType as 'image/png', data: input.data } }
}
