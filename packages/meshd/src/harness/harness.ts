import type { ReadyMcpServer } from '../mcp'
import type { ApprovalPolicy, ApprovalRequest, BackgroundTask, ContextUsage, Decision, HarnessId, HarnessInfo, HarnessLimits, Item, LiveEvent, Question, QuestionAnswers, TurnStatus, Usage, UserInput } from '@patisserie/core'

/**
 * What an adapter reports while a harness runs: items, live deltas, approval requests, and the end
 * of each turn. Adapters only translate; Threads stamps turn ids, stores and broadcasts. A turn
 * starts with a `send`, or, when the harness starts one itself, with `turn.began`
 */
export type HarnessEvent =
  | { type: 'item.started' | 'item.completed'; item: Item }
  | { type: 'approval.requested'; approvalId: string; itemId: string; request: ApprovalRequest }
  /** The agent asks the user something and waits: the answer comes back through `answer`. `itemId`: the tool call asking */
  | { type: 'question.asked'; requestId: string; itemId?: string; questions: Question[] }
  | { type: 'turn.ended'; status: TurnStatus; usage?: Usage; error?: string }
  /** The harness named the thread (Claude Code's AI title, a Codex thread name). May come between turns */
  | { type: 'title'; title: string }
  /**
   * The harness started a turn with nothing sent (a background task it watches fired or finished).
   * Everything up to the next `turn.ended` belongs to it
   */
  | { type: 'turn.began' }
  /** What the agent has running in the background now, replacing what was said before. May come between turns */
  | { type: 'background'; tasks: BackgroundTask[] }
  /**
   * How full the context is now, replacing what was said before. May come between turns (a compaction),
   * and often during one: Threads decides what's worth recording
   */
  | { type: 'context'; context: ContextUsage }
  /**
   * How much of the plan is used, as the provider said with a request the agent just made. Costs
   * nothing to know, unlike `limits`. May have only one of the windows, and doesn't say whose plan it is
   */
  | { type: 'limits'; limits: LimitsReading }
  | LiveEvent

export type StartOptions = {
  /** A single title request, with tools and session persistence disabled where supported */
  titleOnly?: boolean
  cwd: string
  model?: string
  effort?: string
  /** A token from an earlier session, to pick the conversation back up */
  resume?: string
  approval: ApprovalPolicy
  /** Credentials and other environment for the harness process */
  env: Record<string, string>
  /** Extra context for the agent, such as which nodes it can reach over SSH */
  context: string
  /**
   * The MCP servers it gets besides the harness's own config, with the secrets in them. Never in the
   * harness's arguments, which anyone on the machine can read
   */
  mcpServers?: ReadyMcpServer[]
  /** The folder with the skills it gets (see SkillFolders), if there are any */
  skills?: string
}

/** A harness's subscription usage as its adapter reads it; whoever asked adds which harness, and when */
export type LimitsReading = Omit<HarnessLimits, 'harness' | 'at'>

export interface HarnessAdapter {
  /** Summarise a first prompt outside the conversation, using a separate model */
  generateTitle?(prompt: string, env: Record<string, string>, signal: AbortSignal, model?: string): Promise<string | undefined>
  readonly id: HarnessId
  readonly supports: HarnessInfo['supports']
  /** The harness has a tool of its own for asking the user questions (`question.asked`); one without is told about `meshd ask-user` */
  readonly asks?: boolean
  /**
   * What it lets the user do about compaction: compact now (`HarnessSession.compact`), skip compacting
   * by itself for a turn (`TurnOptions.autoCompact`), and be compacted while idle, before its cache runs
   * out (it then reports `cacheExpiresAt`, and compacts with `compact`). Absent: none of them
   */
  readonly compaction?: { manual: boolean; skip: boolean; idle: boolean }
  /** `env` is the credentials the harness would run with */
  probe(env: Record<string, string>): Promise<HarnessInfo>
  start(options: StartOptions): HarnessSession
  /** Sign in for the user, when the harness can be signed in from elsewhere */
  login?(): Promise<LoginFlow>
  /** How much of the subscription `env` (or this machine's own sign-in) is on is used, when the harness can say */
  limits?(env: Record<string, string>): Promise<LimitsReading>
  /**
   * Sign this node in just to read the plan's usage, when the credentials harnesses run with can't:
   * kept on the node, used for nothing else, and `finish` gives back no credentials
   */
  limitsLogin?(): Promise<LoginFlow>
  /** Kept up to date from npm between releases, when it comes from npm (see HarnessUpdates) */
  readonly updates?: UpdatableHarness
}

/**
 * A harness that HarnessUpdates keeps up to date: newer copies of its npm package go into the harness
 * folder's `versions/<harness id>/`, and the adapter runs the newest copy it has
 */
export interface UpdatableHarness {
  /** Its npm package */
  readonly package: string
  /**
   * The version threads start with now (none: not installed yet). `unmanaged`: why this node doesn't
   * update it (it runs the machine's own, say)
   */
  current(): { version?: string; unmanaged?: string }
  /** Of the package's versions on npm (and its `latest` tag), the one to update to, if it can run any */
  pick(versions: string[], latest: string | undefined): string | undefined
}

/**
 * A sign-in under way. The user opens `url` and either comes back with a code for `finish`, or, with
 * a device code (`userCode`), types that code in at `url` while `finish` waits for them to be done
 */
export interface LoginFlow {
  readonly url: string
  readonly userCode?: string
  /**
   * The credentials the sign-in produced, as environment variables. Empty when the harness keeps
   * its sign-in itself, on this node (Codex, in its home: $CODEX_HOME or ~/.codex)
   */
  finish(code?: string): Promise<Record<string, string>>
  cancel(): void
}

/** How a turn should go, beyond its input */
export type TurnOptions = {
  /** False: don't compact the conversation by itself during this turn, however full the context gets */
  autoCompact?: boolean
}

/** One running harness conversation. It outlives turns: each `send` while idle starts the next one */
export interface HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>
  /** Known once the harness has started */
  readonly resumeToken: string | undefined
  /** Sent while a turn runs, input steers it (and `options` don't apply) */
  send(input: UserInput[], options?: TurnOptions): void
  /**
   * Compact the conversation, as a turn of its own: it reports the compaction's notice, then
   * `turn.ended`. Only while idle, and only for an adapter whose `compaction` says `manual`
   */
  compact?(): void
  interrupt(): Promise<void>
  respond(approvalId: string, decision: Decision): void
  /** The user's answer to a question the harness asked (`question.asked`). Only for harnesses that ask */
  answer?(requestId: string, answers: QuestionAnswers): void
  close(): void
}
