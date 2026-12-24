import type { Pubkey } from './keys'
import type { LintFinding } from './lint'
import type { HarnessId } from './mesh'

/*
 * The normalized thread model every harness adapter emits: thread → turns → items, where each
 * item goes started → (live deltas) → completed. Started and completed items are durable and
 * numbered; deltas only stream, because the completed item carries the full content.
 */

/**
 * What the user sends. A file other than an image (a video, a PDF) is uploaded to the thread's folder
 * first (`fs.upload`) and travels as text telling the agent where it is (`fileInput`), with `file`
 * saying which file it is, for an app to show it rather than the text. A node or app from before
 * attachments sees, and passes on, only the text
 */
export type UserInput =
  | { type: 'text'; text: string; file?: AttachedFile }
  | { type: 'image'; mimeType: string; data: string }

/** A file the user attached, uploaded to the thread's folder */
export type AttachedFile = {
  /** Its name as the user had it */
  name: string
  mimeType: string
  /** Bytes */
  size: number
  /** Where it is, relative to the thread's folder (`.patisserie/attachments/<id>/<name>`) */
  path: string
}

/** Where attachments go in a thread's folder; git-ignored, by a .gitignore of their own */
export const ATTACHMENTS_FOLDER = '.patisserie/attachments'

/** An attached file as the agent is told of it */
export function fileInput(file: AttachedFile): UserInput {
  const kind = file.mimeType.startsWith('video/') ? 'a video' : file.mimeType.startsWith('audio/') ? 'a recording' : 'a file'
  const watch = file.mimeType.startsWith('video/')
    ? ' You can’t watch it directly: to see what’s in it, extract frames from it (with ffmpeg, say) and look at those.'
    : ''
  return {
    type: 'text',
    text: `[The user attached ${kind}, ${file.name} (${file.mimeType}, ${formatSize(file.size)}), saved at ${file.path} in your working folder.${watch}]`,
    file,
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

/** How much the agent may do without asking: never ask, ask for risky tools, or ask for everything */
export type ApprovalPolicy = 'auto' | 'risky' | 'ask'

/**
 * What the thread is doing right now. A turn goes `starting` (the harness process is starting) →
 * `requesting` (it has the prompt and is waiting for the model) → `thinking` / `running_tool` as the
 * agent works. A harness that is already running skips straight to `requesting`
 */
export type Activity = 'idle' | 'starting' | 'requesting' | 'thinking' | 'running_tool' | 'awaiting_approval'

export type TurnStatus = 'completed' | 'interrupted' | 'failed'

/** A thread started by another thread's agent (`meshd spawn-thread`), and where it reports back */
export type ThreadParent = {
  node: Pubkey
  threadId: string
  /** Tell the parent thread when a turn here ends, as a message to its agent. Off when it waits for the result itself */
  notify: boolean
}

/** A thread this one's agent started, as the parent records it */
export type ThreadChild = { node: Pubkey; threadId: string; title: string; createdAt: number }

export type ThreadMeta = {
  id: string
  title: string
  /**
   * Where the title came from: the first prompt (until the harness names the thread), the harness,
   * or the user. A user's title is never replaced. Absent on threads from before it was recorded
   */
  titleSource?: 'prompt' | 'harness' | 'user'
  cwd: string
  /** `cwd` is a folder of the thread's own, not one of the user's (see NewThread's `scratch`) */
  scratch?: boolean
  harness: HarnessId
  /** Sequence of the latest model settings, present when the owner supports switching on follow-ups */
  modelRevision?: number
  /** Harnesses this owner can hand the conversation to on a follow-up turn */
  switchableHarnesses?: HarnessId[]
  model?: string
  effort?: string
  approval: ApprovalPolicy
  /** The node hosting the thread, and its only writer */
  node: Pubkey
  /** Epoch ms */
  createdAt: number
  updatedAt: number
  /** Epoch ms of the latest user message, including one sent during a turn */
  lastUserMessageAt?: number
  headSeq: number
  activity: Activity
  lastTurn?: TurnStatus
  /** The latest assistant text, for thread lists */
  preview: string
  archived: boolean
  /** Started by another thread's agent */
  parent?: ThreadParent
  /** Threads this one's agent started, oldest first */
  children?: ThreadChild[]
  /** Tokens and cost of every turn so far, as the harness reported them */
  usage?: Usage
  /**
   * What the agent left running between turns (a background command, a monitor, a background
   * subagent), any of which may start a turn of its own when it has something to say. Empty or
   * absent: nothing. Absent from nodes from before it was reported
   */
  background?: BackgroundTask[]
  /**
   * How full the agent's context is, as its harness last said. Absent or null: it doesn't say (null once
   * a new session has said nothing yet), or a node from before
   */
  context?: ContextUsage | null
  /**
   * What can be done about compacting the thread's conversation, and what's planned. Absent or null:
   * nothing (its harness can't, or a node from before)
   */
  compaction?: Compaction | null
  /**
   * A message keeps the id it's sent with (`turn.send`'s `turnId`) as its item's id, and is taken once:
   * sent again, as the answer was lost on the way, it's only answered again. Absent from nodes from
   * before, where sending again might start the work twice
   */
  messageIds?: true
}

/**
 * How much of the model's context window the conversation takes, as the harness last measured it: the
 * system prompt, tools and conversation, as of its latest request
 */
export type ContextUsage = {
  tokens: number
  /** The most it can hold (the model's window, or a smaller one the harness keeps to). Absent: the harness doesn't say */
  window?: number
  /** The harness compacts the conversation by itself once it passes this many tokens. Absent: it doesn't, or doesn't say when */
  compactAt?: number
  /**
   * When the provider's prompt cache of this context runs out, if no request uses it first (epoch ms).
   * A turn after that reads the whole context in again at full price. Absent: not known
   */
  cacheExpiresAt?: number
}

/**
 * Compacting a thread: summarizing its conversation so far, to free up context. A harness compacts by
 * itself when the context fills up; these are the user's say in it
 */
export type Compaction = {
  /** It can be compacted now (`thread.compact`) */
  manual?: boolean
  /** Compacting by itself can be turned off for a turn (`turn.send`'s `autoCompact: false`) */
  skip?: boolean
  /**
   * Its node compacts it while it's idle, shortly before the prompt cache runs out, so the next message
   * doesn't read the whole conversation in again (see `plannedAt`)
   */
  idle?: boolean
  /** The user turned compacting while idle off for this thread (`thread.update`'s `idleCompaction`) */
  idleOff?: boolean
  /** Its node will compact it then (epoch ms), unless a turn starts first or the user says not to */
  plannedAt?: number
}

/** What a compaction did, on its notice */
export type CompactionResult = {
  /**
   * What started it: the harness, as the context filled up (`auto`); the user (`manual`); or the node,
   * before the prompt cache ran out (`idle`)
   */
  trigger: 'auto' | 'manual' | 'idle'
  /** Tokens in the context before, and after, when the harness says */
  before?: number
  after?: number
}

/** Something a thread's agent left running in the background */
export type BackgroundTask = {
  /** The harness's id for it */
  id: string
  /** What sort of task, in the harness's terms (Claude's `local_bash`, `monitor`, `local_agent`, …) */
  kind: string
  description: string
}

export type Usage = {
  inputTokens: number
  outputTokens: number
  /** Input read from, and written to, the provider's prompt cache, when it says */
  cacheReadTokens?: number
  cacheWriteTokens?: number
  costUsd?: number
  /**
   * The same, by the id of the model that used it: a turn's subagents may run on others than the
   * thread's. Absent when the harness doesn't say, and from nodes from before it was recorded. One of
   * those also gave Claude's `costUsd` as what the whole session had cost so far, rather than the turn
   */
  models?: Record<string, ModelUsage>
}

/** What one model used of a turn */
export type ModelUsage = Omit<Usage, 'models'>

/** Two usages added up */
export function addUsage(a: Usage | undefined, b: Usage): Usage {
  const sum = (x?: number, y?: number) => (x === undefined && y === undefined ? undefined : (x ?? 0) + (y ?? 0))
  const total: Usage = { inputTokens: (a?.inputTokens ?? 0) + b.inputTokens, outputTokens: (a?.outputTokens ?? 0) + b.outputTokens }
  const cacheReadTokens = sum(a?.cacheReadTokens, b.cacheReadTokens)
  const cacheWriteTokens = sum(a?.cacheWriteTokens, b.cacheWriteTokens)
  const costUsd = sum(a?.costUsd, b.costUsd)
  if (cacheReadTokens !== undefined) total.cacheReadTokens = cacheReadTokens
  if (cacheWriteTokens !== undefined) total.cacheWriteTokens = cacheWriteTokens
  if (costUsd !== undefined) total.costUsd = costUsd
  if (a?.models || b.models) {
    total.models = { ...a?.models }
    for (const [model, usage] of Object.entries(b.models ?? {})) total.models[model] = addUsage(total.models[model], usage)
  }
  return total
}

export type ApprovalRequest = { tool: string; input: unknown }
export type Decision = 'allow' | 'deny'

type ItemBase = {
  id: string
  status: 'in_progress' | 'completed' | 'failed'
  parentItemId?: string
  /** The provider's original payload, so unknown kinds can still be shown */
  raw?: unknown
}

export type FileChange = { path: string; op: 'add' | 'modify' | 'delete'; diff?: string }

export type Item = ItemBase & (
  | { kind: 'user_message'; content: UserInput[] }
  | { kind: 'assistant_message'; text: string }
  | { kind: 'reasoning'; text?: string; summary?: string }
  | { kind: 'command'; command: string; cwd?: string; output?: string; exitCode?: number }
  | { kind: 'file_change'; changes: FileChange[] }
  | { kind: 'tool_call'; name: string; server?: string; input: unknown; output?: unknown; isError?: boolean }
  | { kind: 'web_search'; query: string; results?: unknown }
  | { kind: 'plan'; steps: { text: string; status: 'pending' | 'in_progress' | 'done' }[] }
  | { kind: 'subagent'; description: string }
  /**
   * Something meshd tells the user. `code` says which, for an app that shows it its own way; one from
   * before it (or that doesn't know the code) shows `text`
   */
  | { kind: 'notice'; level: 'info' | 'warn' | 'error'; text: string; code?: NoticeCode; compaction?: CompactionResult; lint?: LintFinding[] }
  | ({ kind: 'image' } & ImageItem)
)

/**
 * A notice an app may show its own way. `container_rebuilt`: the thread's container was lost (removed,
 * say), so its server started a new one and gave it the conversation; what was in the old one outside
 * the thread's folder is gone. `compacted`: the conversation was compacted (`compaction` says how); in
 * progress while it's being compacted, and failed if it couldn't be. `lint`: what linting found in the
 * lines the turn added (`lint` has the first of them, `text` says how many there were), or why it couldn't
 */
export type NoticeCode = 'container_rebuilt' | 'compacted' | 'lint'

/**
 * A page the agent made to show the user (`meshd show-page`): a chart, an interactive demo, a mockup.
 * A copy of its HTML is kept as a file on the thread's node and read with `fs.read`, like an image's,
 * and the app shows it in a sandboxed frame of its own. It travels as a tool call of meshd's
 * (`pageCall`), so an app from before pages shows it as a step; `pageOf` reads one
 */
export type PageItem = {
  /** The copy on the thread's node */
  path: string
  /** What the page is called: its <title>, or what the agent named it */
  title?: string
  /**
   * The file the agent showed. Showing the same file again shows a new version of the same page: the
   * app groups a thread's pages by it, and the latest one stands for them all. Absent from nodes before versions
   */
  source?: string
}

/**
 * The most a page's state (`page.state`) may take, as JSON. It's what the page needs to come back as
 * the user left it, and what the agent is told of their use of it: a few numbers and choices, not data
 */
export const PAGE_STATE_MAX = 16 * 1024

const PAGE_SERVER = 'meshd'
const PAGE_TOOL = 'show-page'

/** A page shown, as the item recorded for it */
export function pageCall(id: string, page: PageItem): Item {
  return { id, kind: 'tool_call', status: 'completed', server: PAGE_SERVER, name: PAGE_TOOL, input: page, output: 'Shown in the conversation' }
}

/** The page an item shows, if it's one */
export function pageOf(item: Item): PageItem | undefined {
  if (item.kind !== 'tool_call' || item.server !== PAGE_SERVER || item.name !== PAGE_TOOL) return undefined
  const { path, title, source } = (item.input ?? {}) as Partial<PageItem>
  if (typeof path !== 'string') return undefined
  return { path, ...(typeof title === 'string' && title ? { title } : {}), ...(typeof source === 'string' && source ? { source } : {}) }
}

/**
 * A question the agent asks the user (Claude's AskUserQuestion, Codex's request_user_input, or
 * `meshd ask-user`), usually with answers to pick from
 */
export type Question = {
  /** What its answer is keyed by */
  id: string
  /** A short label for it, such as "Library" */
  header?: string
  question: string
  /** Answers to pick from. None: the user writes one */
  options: QuestionOption[]
  /** More than one option may be picked */
  multiSelect?: boolean
  /** Only the options will do: the user can't write an answer of their own */
  noOther?: boolean
  /** The answer is a secret (a password): it goes to the agent, never into the thread's log */
  secret?: boolean
}

export type QuestionOption = {
  label: string
  /** What picking it means */
  description?: string
  /** Markdown shown while it's picked or pointed at: a mockup, a snippet, to compare the options by */
  preview?: string
}

/**
 * How the user answered a question, by question id: the options they picked and anything they wrote
 * themselves (empty: they skipped that one). `unanswered`: they didn't answer at all. They dismissed
 * it, wrote to the agent in chat instead, or the agent stopped waiting (its turn ended)
 */
export type QuestionAnswers = {
  answers: Record<string, string[]>
  unanswered?: 'dismissed' | 'replied_in_chat' | 'expired'
}

/**
 * An image the agent made (Codex's image generation), looked at (a file it opened), or got back from a
 * tool (a screenshot). Stored as a file on the thread's node and read with `fs.read`, so the event log
 * holds a path, not the picture. `data` only passes from a harness adapter to Threads, which saves it
 */
export type ImageItem = {
  source: 'generated' | 'viewed' | 'tool'
  /** The file on the thread's node */
  path?: string
  mimeType?: string
  /** Base64, from an adapter only: never stored or sent */
  data?: string
  /** What it was made from (the revised prompt), or the tool it came from */
  caption?: string
  /** Why there's no image */
  error?: string
}

export type ThreadEvent =
  | { type: 'thread.created'; thread: ThreadMeta }
  | { type: 'thread.updated'; patch: Partial<ThreadMeta> }
  /**
   * `origin: 'harness'`: the agent started this turn itself, with no message (a background task it
   * was watching fired or finished); `input` is empty and `by` is the thread's node. `origin:
   * 'compact'`: a turn that only compacts the conversation, asked for by `by` (the user, or the node
   * itself while the thread was idle); `input` is empty. Absent: a turn someone sent
   */
  | { type: 'turn.started'; turnId: string; input: UserInput[]; basedOn: number; by: Pubkey; origin?: 'harness' | 'compact' }
  | { type: 'turn.completed'; turnId: string; status: TurnStatus; usage?: Usage; error?: string; checkpoint?: { before: string; after: string } }
  | { type: 'item.started'; turnId: string; item: Item }
  | { type: 'item.completed'; turnId: string; item: Item }
  | { type: 'approval.requested'; turnId: string; approvalId: string; itemId: string; request: ApprovalRequest }
  | { type: 'approval.resolved'; approvalId: string; decision: Decision; by: Pubkey }
  /**
   * The agent asked for a secret it doesn't have (`meshd request-secret`). The user gives it with
   * `secret.provide`; it never goes in the log, only that it was given. `turnId`: the turn it came in,
   * if one was running
   */
  | { type: 'secret.requested'; requestId: string; name: string; reason: string; turnId?: string }
  | { type: 'secret.resolved'; requestId: string; name: string; provided: boolean; by: Pubkey }
  /**
   * The agent asked the user something and waits for the answer (`question.answer`). `itemId`: the
   * tool call that asks, when the harness has one (Claude's AskUserQuestion), which the question is
   * shown in place of. `turnId`: the turn it came in, if one was running
   */
  | { type: 'question.asked'; requestId: string; questions: Question[]; itemId?: string; turnId?: string }
  /** The answer, as the agent got it, except that a secret question's answer isn't kept */
  | ({ type: 'question.answered'; requestId: string; by: Pubkey } & QuestionAnswers)
  /**
   * What a page the agent showed (`itemId`, a `pageCall`) saved of how the user left it
   * (`window.patisserie.setState`): it comes back that way, on any device, and the agent is told of it
   * with the next message it gets. Only the latest of each page counts
   */
  | { type: 'page.state'; itemId: string; state: unknown; by: Pubkey }

/** A durable event as stored: numbered per thread */
export type Envelope<T = ThreadEvent> = { seq: number; threadId: string; ts: number } & T

/** Ephemeral: streamed live, never stored */
export type LiveEvent =
  /** `field` is the item property the chunk extends: `text` for messages and reasoning, `output` for commands */
  | { type: 'item.delta'; itemId: string; field: 'text' | 'output'; chunk: string }
  | { type: 'thread.activity'; activity: Activity }

/** How much of a thread's `preview` goes to an app: it shows a line or three */
const PREVIEW_LENGTH = 400

/**
 * A thread's summary as an app has it: the preview cut to what it shows, where the thread's own is the
 * agent's whole reply. (A container says what its threads' are, so a missing one mustn't matter)
 */
export const briefly = (meta: ThreadMeta): ThreadMeta =>
  meta.preview?.length > PREVIEW_LENGTH ? { ...meta, preview: `${meta.preview.slice(0, PREVIEW_LENGTH)}…` } : meta

/*
 * The `events:<threadId>` channel. The subscriber opens it and sends `{ sinceSeq }`; the node replays
 * durable events after that seq, sends a snapshot of items still in progress, then streams live.
 * Closing the channel unsubscribes.
 */
export type Subscribe = {
  sinceSeq: number
  /**
   * The subscriber takes events in batches: a binary message is a JSON array of them, in order, compressed
   * (zlib's format, `deflate` to a browser's DecompressionStream). What it's missing comes that way when
   * there's much of it, and everything else as ever. A node from before batches sends each on its own
   */
  batches?: true
}
export type StreamMessage = Envelope | LiveEvent | { type: 'snapshot'; items: Item[]; activity: Activity }

export const eventsChannel = (threadId: string) => `events:${threadId}`

/**
 * The `threads` channel: a node's threads, live, for the thread list. On opening, a `threads` message
 * with every thread for each node the stream covers (the node itself, and an orchestrator's children);
 * then a `thread` message whenever one changes. Nothing is sent to it; reopen it to start over.
 */
export const THREADS_CHANNEL = 'threads'
/**
 * The same, for an app that was following before: it says how far it got (`ThreadsSince`), and gets what
 * has changed since rather than every thread again, with the news in one message (`ThreadsNews`), then
 * more as things change. Every thread, when the server has restarted since, or it's new here. The first
 * is compressed when there's much of it (a binary message, in zlib's format). A server from before
 * this (without the `threads-since` capability) closes it without a word
 */
export const THREADS_SINCE_CHANNEL = 'threads-since'
/** `cursor`: from the latest news that had one */
export type ThreadsSince = { cursor?: string }
export type ThreadsNews = { messages: ThreadsMessage[]; cursor?: string }
/**
 * Opened by a spawned child to its parent, which keeps what it hears and answers for the child's
 * threads from then on (see `ChildMessage`)
 */
export const CHILD_THREADS_CHANNEL = 'child-threads'
/**
 * `folder`, for a node that is a server's container: the server's folder it works in. Its threads'
 * `cwd` is the path inside the container (/workspace); this is where that is on the server, for
 * grouping threads by folder and starting new ones there. Absent from servers before it was sent
 */
export type ThreadsMessage =
  | { type: 'threads'; node: Pubkey; threads: ThreadMeta[]; folder?: string; deleted?: DeletedThread[] }
  | { type: 'thread'; node: Pubkey; meta: ThreadMeta; folder?: string }

/**
 * A thread that was deleted: all that's kept of it, for good, so a device that wasn't there when it
 * went drops its copy rather than keeping a stale one. Sent in `threads` messages: every deletion
 * when the channel opens, then each as it happens (in a `threads` message with no threads, which a
 * client from before deletions were sent takes as nothing new)
 */
export type DeletedThread = { id: string; deletedAt: number }

const QUIET_PATCH = new Set<string>(['context', 'compaction'] satisfies (keyof ThreadMeta)[])

/** How each durable event changes a thread's summary. The node keeps its ThreadMeta this way; clients follow along */
export function summarize(meta: ThreadMeta, event: Envelope): ThreadMeta {
  const next = { ...meta, headSeq: event.seq, updatedAt: event.ts }
  switch (event.type) {
    case 'thread.created': return { ...event.thread, headSeq: event.seq, updatedAt: event.ts }
    // How full the context is, and what's planned for it, isn't news of the thread: it doesn't move it up the list
    case 'thread.updated': return Object.keys(event.patch).every((key) => QUIET_PATCH.has(key))
      ? { ...meta, headSeq: event.seq, ...event.patch }
      : { ...next, ...event.patch }
    case 'turn.started': return { ...next, activity: 'thinking' }
    case 'turn.completed': return { ...next, activity: 'idle', lastTurn: event.status, ...(event.usage ? { usage: addUsage(meta.usage, event.usage) } : {}) }
    case 'approval.requested': return { ...next, activity: 'awaiting_approval' }
    // One that comes once its turn is over (another device answered late) starts nothing up again
    case 'approval.resolved': return meta.activity === 'idle' ? next : { ...next, activity: 'running_tool' }
    // Asked between turns, the thread waits on no one: only a running turn waits for the answer
    case 'secret.requested': return meta.activity === 'idle' ? next : { ...next, activity: 'awaiting_approval' }
    case 'secret.resolved': return meta.activity === 'awaiting_approval' ? { ...next, activity: 'running_tool' } : next
    case 'question.asked': return meta.activity === 'idle' ? next : { ...next, activity: 'awaiting_approval' }
    case 'question.answered': return meta.activity === 'awaiting_approval' ? { ...next, activity: 'running_tool' } : next
    case 'item.completed':
      if (event.item.kind === 'user_message') return { ...next, lastUserMessageAt: event.ts }
      return event.item.kind === 'assistant_message' ? { ...next, preview: event.item.text } : next
    // Using a page isn't news of the thread: it doesn't move it up the list
    case 'page.state': return { ...meta, headSeq: event.seq }
    default: return next
  }
}

/*
 * The `child-threads` channel. The child sends its threads, all of them on opening and then each
 * change (ThreadsMessage). The parent answers `sync`: the last seq it holds of each thread. The child
 * then sends every durable event after those, a snapshot of each thread's live state, `synced`, and
 * from then on every event as it happens, durable or live. So the parent holds each thread whole, and
 * a client gets a thread's list, history and live stream from the parent, whether or not the child
 * is up. A child from before `sync` never answers it: its parent then passes clients through to it
 */
export type ToChild =
  | { type: 'sync'; heads: Record<string, number> }
  /** Sent only on request by a child that understands signed mesh records */
  | { type: 'mesh'; events: import('./nostr').Event[] }
export type ChildMessage =
  | (ThreadsMessage & { mesh?: true })
  | { type: 'event'; event: Envelope }
  | { type: 'live'; threadId: string; event: LiveEvent }
  | { type: 'snapshot'; threadId: string; items: Item[]; activity: Activity }
  /** What the provider said of the plan's limits, with a request the child just made. A parent from before it ignores it */
  | { type: 'limits'; limits: import('./api').HarnessLimits }
  | { type: 'synced' }
