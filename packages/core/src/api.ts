import type { Pubkey } from './keys'
import type { Capability, Delegation, HarnessId } from './mesh'
import type { ApprovalPolicy, Decision, Envelope, FileChange, QuestionAnswers, ThreadMeta, ThreadParent, TurnStatus, UserInput } from './events'
import type { CleanupReason } from './cleanup'
import type { TurnUsage } from './usage'
import type { McpServer } from './mcp'
import type { LintMode, LintRules, LintStatus } from './lint'
import type { FoundSkill, Skill, SkillFile } from './skills'
import type { HomeFile, Secret } from './vault'

/*
 * The RPC surface a node serves on its `control` channel. A method is only served when the
 * caller's place in the mesh allows it; see meshd's handlers for who may call what.
 */

export type EffortLevel = { id: string; label: string; description: string }

export type ModelInfo = {
  id: string
  label: string
  /** Least to most */
  efforts: EffortLevel[]
  defaultEffort: string
}

export type HarnessInfo = {
  id: HarnessId
  installed: boolean
  authed: boolean
  /** Whether the app can sign it in through this node (see `harness.login`) */
  canLogin?: boolean
  models: ModelInfo[]
  supports: { steer: boolean; approvals: boolean; resume: boolean }
}

/** What the vault holds for agents besides their environment, as nodes are given it. Absent parts: from before them */
export type AgentSetup = {
  secrets?: Secret[]
  files?: HomeFile[]
  mcpServers?: McpServer[]
  skills?: Skill[]
}

export type PeerInfo = {
  name: string
  version: string
  capabilities: Capability[]
  harnesses: HarnessInfo[]
  /** Where new threads start by default */
  workspace: string
  /** The names of the credentials it holds (never their values), so an admin knows whether to push the vault */
  credentials: string[]
  /** The names of the vault secrets it holds (`secrets` capability); absent from nodes from before them */
  secrets?: string[]
  /** The paths of the vault's home files it holds (`files` capability); absent from nodes from before them */
  files?: string[]
  /**
   * Which version of the vault it holds, as `creds.push` said, so an admin whose vault is newer knows to
   * push it even when only a value changed; 0 when it doesn't know. Absent from nodes from before it, and
   * from thread containers, which get theirs from their server
   */
  vaultRevision?: number
  /**
   * Which version of the vault its MCP servers and skills are from (`skillsRevision` of `creds.push`): 0
   * when it has had none, as after an update from before them. Absent where `vaultRevision` is, and from
   * nodes from before them
   */
  skillsRevision?: number
  /**
   * The threads it starts run in containers of their own (Docker, Apple's), so they get the vault's
   * home files. False or absent: they run on the machine itself, as the user, and never do
   */
  isolated?: boolean
}

/**
 * A harness sign-in, run by a node on the app's behalf: the user opens `url`, signs in, and pastes
 * the code the page shows back into the app.
 */
/**
 * A sign-in started on a node: open `url`, then either bring back the code it shows
 * (`harness.login.finish` with `code`), or type `userCode` in there and call
 * `harness.login.finish` without one, which answers once the sign-in is done
 */
export type HarnessLogin = { loginId: string; url: string; userCode?: string }

export type Hello = { version: string; capabilities: Capability[] }

/** One of a subscription's usage windows, as the harness's provider reports it */
export type LimitWindow = {
  /** How much of it is used, 0–100 */
  usedPercent: number
  /** How long the window is, in minutes (300 for five hours, 10080 for a week) */
  windowMinutes: number
  /** Epoch ms when it starts over, when the provider says (it may not before anything is used) */
  resetsAt?: number
}

/**
 * How much of a harness's subscription is used (`harness.limits`): the short window (five hours)
 * and the weekly one. Only for a subscription sign-in (Claude's claude.ai plans, Codex with a ChatGPT
 * account); an API key has no such limits, and says why in `unavailable`
 */
export type HarnessLimits = {
  harness: HarnessId
  /** Epoch ms when it was read */
  at: number
  /** The plan, when the provider says: "max", "pro", "plus"… */
  plan?: string
  /**
   * Who the plan belongs to, as an opaque id that's the same on every server signed in to that
   * account, so their readings are shown as one. Absent when the provider doesn't say, and from
   * nodes from before it
   */
  account?: string
  session?: LimitWindow
  weekly?: LimitWindow
  /** Why there are no windows: not signed in with a subscription, or they couldn't be read */
  unavailable?: string
  /**
   * The node can be signed in just to read the usage (`harness.login` with `purpose: 'limits'`),
   * keeping that sign-in itself. Absent from nodes from before it could
   */
  canSignIn?: boolean
}

/**
 * How much of a window was used, as it was seen from `at` until `until` (the last time it was still so).
 * `resetsAt` says which window: a later one is the next
 */
export type LimitPoint = { at: number; until: number; usedPercent: number; resetsAt?: number }

/** How a subscription's windows filled up over time, oldest first (`harness.limits.history`). `account` as in HarnessLimits */
export type LimitsHistory = { harness: HarnessId; account?: string; session: LimitPoint[]; weekly: LimitPoint[] }

/**
 * Turns a node has recorded, oldest first, from `usage.turns`. `cursor` is where the next call picks up;
 * one lower than the `after` asked for means the node started over (its state was reset), and
 * everything is to be asked for again
 */
export type UsageTurns = { turns: TurnUsage[]; cursor: number }

/**
 * The `usage` channel, on a node with the `usage-live` capability, for admins: how much of each plan is
 * used and what the turns used, as `harness.limits`, `harness.limits.history` and `usage.turns` say it,
 * sent each time it changes. An app says once how much it has (`UsageSince`), and gets what it's
 * missing, then the news as it comes (`UsageNews`). A message is compressed when it's long (binary, in
 * zlib's format)
 */
export const USAGE_CHANNEL = 'usage'
/** `history`: the `since` of `harness.limits.history`. `turns`: the cursor the latest turns came with. Without them, everything */
export type UsageSince = { history?: number; turns?: string }
export type UsageNews = {
  /** The latest reading of every harness there is one of */
  limits?: HarnessLimits[]
  /** What changed of how the windows filled up. A point still going comes again, with its new `until` */
  history?: LimitsHistory[]
  /** Turns recorded since. `all`: every one there is, in place of any the app has */
  turns?: { turns: TurnUsage[]; cursor: string; all?: true }
}

/** What a server found of the records it signed on the relays, and (unless a dry run) what it asked them to drop */
export type NostrCleanup = {
  dryRun: boolean
  /** Seconds */
  at: number
  /** Records this server signed that nothing uses any more, one per slot */
  records: { tag: string; reason: CleanupReason; bytes: number; relays: number }[]
  /** Records it signed that are still in use */
  kept: { records: number; bytes: number }
  /** Relays that couldn't be read in full: they may hold more than is listed. Deletion requests still go to them */
  unread: string[]
  /** After a real run: per relay, how many deletion requests it took, and how many of the records it still holds */
  relays?: { url: string; requested: number; remaining: number; error?: string }[]
  /** Where the original events were kept before asking relays to drop them */
  archive?: string
}

export type FsEntry = { name: string; kind: 'dir' | 'file'; isGitRepo?: boolean }

export type NewThread = {
  /** Client-generated, so a retried create is harmless */
  threadId: string
  /** The folder it works in, as the node names it. Empty with `scratch`, for the node to pick */
  cwd: string
  /**
   * No folder of the user's: the thread works in an empty folder of its own (a container's own
   * /workspace, nothing mounted into it), to answer questions or to work through the nodes it's
   * linked to. Only for nodes with the `scratch` capability: one from before it uses `cwd`
   */
  scratch?: boolean
  harness: HarnessId
  model?: string
  effort?: string
  approval: ApprovalPolicy
  /** The first turn starts with the thread */
  input: UserInput[]
  /** Started by another thread's agent */
  parent?: ThreadParent
}

/** The model and reasoning effort chosen for a follow-up turn with an optional destination harness */
export type TurnModel = { harness?: HarnessId; model: string; effort: string }

/**
 * A thread taken up again in a new container, its old one lost: its history as its server kept it,
 * and the message that found it gone, to start the first turn there with. The child it lands on keeps
 * the history as it was (same seqs, so its server's copy carries on from where it was) and starts a
 * new harness session, told the conversation so far
 */
export type RestoredThread = {
  /** Every durable event of the thread, in order, from `thread.created` */
  events: Envelope[]
  /** The turn the message starts */
  turnId: string
  by: Pubkey
  /** Lost with the old container: anything outside the thread's folder; for a thread with no folder, all of it */
  scratch?: boolean
}

/**
 * What a child asks its parent for to start with (`thread.boot`): its first thread, or with
 * `restore`, a thread taken up from a lost container (`input` is then the message that found it gone)
 */
export type BootThread = NewThread & { restore?: RestoredThread }

/** What a thread's agent asks for with `meshd spawn-thread`: the node it lands on picks the folder when none is given */
export type DelegatedThread = Omit<NewThread, 'cwd'> & { cwd?: string }

export type SpawnedChild = {
  node: Pubkey
  threadId: string
  state: 'starting' | 'running' | 'exited'
  /** The host folder it works in, when the runtime knows */
  folder?: string
  /** It has no host folder: it works in one of its own (see NewThread's `scratch`) */
  scratch?: boolean
}

/** A file's contents, for the app's file viewer */
/**
 * A server updating itself from the release feed, without pulling a new image: it installs the new
 * meshd beside its state and restarts onto it (see apps/orchestrator: the launcher and the updater)
 */
export type UpdateStatus = {
  /** The release running now */
  current: string
  /** The newest release, as last checked */
  latest?: string
  /** `latest` is newer than `current` */
  available: boolean
  /** Installs new releases by itself */
  auto: boolean
  /**
   * checking, downloading, installing: under way. waiting: installed, restarting once no thread here
   * is working. restarting: about to. failed: see `error`
   */
  state: 'idle' | 'checking' | 'downloading' | 'installing' | 'waiting' | 'restarting' | 'failed'
  /** Epoch ms of the last check */
  checkedAt?: number
  error?: string
  /** Why `latest` needs a new image instead (it's built for a different Node.js) */
  needsImage?: string
}

/**
 * A harness CLI a server keeps up to date itself, from npm, between releases (the `harness-updates`
 * capability): Claude Code (in the Agent SDK it ships with) and Codex
 */
export type HarnessVersion = {
  harness: HarnessId
  /** The version threads start with now. Absent: it isn't installed yet (Codex installs on first use) */
  current?: string
  /** The newest it can update to, as last checked: for Claude, the newest this release of meshd works with */
  latest?: string
  /** `latest` is newer than `current` */
  available: boolean
  /** Why this server doesn't update it itself (a codex on the PATH is the machine's own) */
  unmanaged?: string
}

/** Where a server is at with keeping its harness CLIs up to date (`harness.updates.*`) */
export type HarnessUpdateStatus = {
  harnesses: HarnessVersion[]
  /** Installs new versions by itself */
  auto: boolean
  /** checking, installing: under way. failed: see `error` */
  state: 'idle' | 'checking' | 'installing' | 'failed'
  /** Epoch ms of the last check */
  checkedAt?: number
  error?: string
}

export type FileContent = {
  path: string
  size: number
  /** Epoch ms */
  modifiedAt: number
  /** Text up to the limit asked for; absent for a binary file */
  text?: string
  /** For a binary file, or text past the limit: base64, up to the limit */
  base64?: string
  truncated: boolean
  binary: boolean
  /**
   * Where the bytes start, as asked (`fs.read`'s `offset`). Absent from nodes before reading from an
   * offset, which read from the start whatever was asked
   */
  offset?: number
}


export type SendResult = { ok: true } | { error: 'stale'; headSeq: number } | { error: 'turn_ended' }

/**
 * Where a device takes notifications: its browser's push subscription (Web Push). Each device makes a
 * key pair of its own to be sent them with, so whoever has this can notify that device and no other.
 * Everything is base64url: the keys as raw bytes (a P-256 point is 65, its private key 32)
 */
export type PushTarget = {
  endpoint: string
  /** What messages are encrypted for the device with */
  p256dh: string
  auth: string
  /** What shows its push service that they're from someone it gave this to */
  vapid: { publicKey: string; privateKey: string }
}

/** A notification, as the app's service worker gets it. `threadId`: the thread it's of, which it opens */
export type PushMessage = { title: string; body: string; threadId?: string }

export type Api = {
  /** Any member: who are you, and what are you allowed to do? */
  'peer.hello': (params: Hello) => Hello & { grants: Delegation[] }
  'peer.info': () => PeerInfo
  /** Any member: are you there? Answered at once, where `peer.info` may ask every harness about itself first. A node from before it says it has no such method, which will do */
  'peer.ping': () => null
  /** `threadId`: on the node that thread runs on (one of this server's containers, say), rather than this one */
  'fs.list': (params: { path: string; hidden?: boolean; threadId?: string }) => { path: string; entries: FsEntry[] }
  /**
   * Read a file (admins). `limit` bytes at most (default 1 MB, at most 8 MB), from `offset` (to read a
   * big one, a video say, in pieces). `threadId`: as for `fs.list`
   */
  'fs.read': (params: { path: string; limit?: number; offset?: number; threadId?: string }) => FileContent
  /**
   * Upload a file the user attached (admins), in pieces of base64 in order, `offset` 0 first: it's
   * written to `ATTACHMENTS_FOLDER/<id>/<name>` in `folder`, which is git-ignored. Answers where it is,
   * relative to `folder`. `threadId`: as for `fs.list`, `folder` the thread's as its node names it.
   * A node from before attachments answers "method not found"
   */
  'fs.upload': (params: { folder: string; id: string; name: string; offset: number; base64: string; threadId?: string }) => { path: string; size: number }
  /** Make one folder inside an existing one; returns its full path */
  'fs.mkdir': (params: { path: string }) => { path: string }

  /*
   * A server with the `children` capability answers for its containers' threads as for its own: the
   * thread methods, `events:<threadId>` and `fs.*` with a `threadId` reach a thread wherever it runs.
   * Archiving one is kept by the server, and passed on to the container when it's next up
   */
  /** This node's own threads (a server's containers' are on the `threads` channel) */
  'thread.list': (params: { updatedSince?: number }) => ThreadMeta[]
  'thread.create': (params: NewThread) => ThreadMeta
  /**
   * `idleCompaction`: whether the thread is compacted while idle, before its prompt cache runs out
   * (`on`, `off`), or not this time (`skip`: what's planned is called off, and the next idle spell
   * plans again). Only for a thread whose `compaction` says `idle`; a node from before ignores it
   */
  'thread.update': (params: { threadId: string; title?: string; archived?: boolean; idleCompaction?: 'on' | 'off' | 'skip' }) => ThreadMeta
  /**
   * Delete a thread for good: its history goes, and a record that it was deleted stays, which every
   * device following the server is sent. A thread in a container of its own has the container
   * removed. Deleting one that's already gone is fine
   */
  'thread.delete': (params: { threadId: string }) => void
  'thread.diff': (params: { threadId: string; turnId?: string }) => { files: FileChange[] }
  /**
   * Start a thread for another thread's agent. Admins, nodes linked to this one, and this node's
   * children may ask. Lands in a container of its own when this node can start them
   */
  'thread.delegate': (params: DelegatedThread) => { node: Pubkey; threadId: string }
  /** A thread's summary and latest reply. Admins, or the node of the thread that started it */
  'thread.read': (params: { threadId: string }) => { meta: ThreadMeta; result: string }
  /**
   * More for a thread to do, from the agent of the thread that started it (`meshd send-thread`).
   * Admins, or the node of the thread that started it. It steers the running turn when the harness
   * can take that, else starts the next turn or queues behind it. `notify`: the turn it lands in
   * reports back when it ends (off when the sender waits for the reply itself). Answers the thread's
   * head as the message arrived: once it's idle past that, the reply is in. A node from before this
   * answers "method not found"
   */
  'thread.message': (params: { threadId: string; text: string; notify: boolean }) => { headSeq: number }
  /** From a thread started by one of ours, to the node of the thread that started it: a turn there ended */
  'thread.childDone': (params: { threadId: string; child: string; status: TurnStatus; result: string }) => void
  /**
   * A child's first thread, when it was too big to start the child with (a pasted image, a long
   * paste): only that child may ask, and only its parent answers
   */
  'thread.boot': (params: Record<string, never>) => BootThread

  /**
   * `autoCompact: false`: the harness doesn't compact the conversation by itself during the turn this
   * starts, even as its context fills (only for a thread whose `compaction` says `skip`; it's ignored
   * when steering). A node from before ignores it
   */
  'turn.send': (params: { threadId: string; turnId: string; input: UserInput[]; basedOn: number; mode: 'steer' | 'queue'; selection?: TurnModel; autoCompact?: boolean }) => SendResult
  'turn.interrupt': (params: { threadId: string }) => void
  /**
   * Compact the thread's conversation now, in a turn of its own (`turn.started` with `origin:
   * 'compact'`). Only between turns, for a thread whose `compaction` says `manual`. A node from before
   * answers "method not found"
   */
  'thread.compact': (params: { threadId: string }) => void
  'approval.respond': (params: { threadId: string; approvalId: string; decision: Decision }) => void

  /** Needs the `spawn` capability and a spawn grant. The folder is a path on the spawner's host */
  'spawn.thread': (params: NewThread & { image?: string }) => SpawnedChild
  'spawn.list': () => SpawnedChild[]
  'spawn.stop': (params: { node: Pubkey }) => void

  /**
   * Admins, or a child's own parent: replace the credentials (environment variables) this node hands
   * to harnesses and children. A node passes them on to the children it spawned. `revision`: which
   * version of the vault they are (a later one is higher), absent from apps from before it.
   *
   * What's absent stays as it was. So does a skill without its `files`, when the node has them (by `hash`):
   * the app may not have read them from the relays yet. `skillsRevision`: `revision`, once every skill came with its files
   */
  'creds.push': (params: AgentSetup & { env: Record<string, string>; revision?: number; skillsRevision?: number }) => void
  /**
   * A child of ours, starting up: the credentials, secrets and home files it should have, which it gets from us
   * rather than in its container's environment (where its agent would see them)
   */
  'creds.pull': (params: Record<string, never>) => AgentSetup & { env: Record<string, string>; secrets: Secret[] }
  /**
   * Admins (`skills` capability): the skills in a git repository, at `ref` (a branch, tag or commit; its
   * default branch when absent). `commit`: the commit they were read at, for `skills.read`
   */
  'skills.find': (params: { repo: string; ref?: string }) => { commit: string; skills: FoundSkill[] }
  /** Admins: the files of one skill `skills.find` found, by its folder in the repository */
  'skills.read': (params: { repo: string; commit: string; path: string }) => { files: SkillFile[] }
  /**
   * Admins: answer a thread's agent asking for a secret (`secret.requested`). `value` absent declines.
   * The secret goes to the thread's node only: not into its log, nor to other devices
   */
  'secret.provide': (params: { threadId: string; requestId: string; value?: string }) => void
  /**
   * Admins: answer a question the thread's agent asked (`question.asked`), or say why there's no
   * answer (`unanswered`: `dismissed`). A node from before questions answers "method not found"
   */
  'question.answer': (params: { threadId: string; requestId: string } & QuestionAnswers) => void
  /**
   * Admins: what a page the agent showed (`itemId`) saves of how the user left it, recorded as
   * `page.state` (at most PAGE_STATE_MAX as JSON). A node from before page state answers "method not found"
   */
  'page.state': (params: { threadId: string; itemId: string; state: unknown }) => void
  /**
   * Admins only: start signing a harness in. The credentials it ends with go to the caller, for the
   * vault. With `purpose: 'limits'` (only where `harness.limits` says `canSignIn`), the node keeps the
   * sign-in itself, to read the plan's usage, and `harness.login.finish` gives back no credentials
   */
  'harness.login': (params: { harness: HarnessId; purpose?: 'limits' }) => HarnessLogin
  'harness.login.finish': (params: { loginId: string; code?: string }) => { env: Record<string, string> }
  'harness.login.cancel': (params: { loginId: string }) => void
  /**
   * Admins only, on a node with the `limits` capability: how much of each signed-in harness's
   * subscription is used. Answers at once with the latest it has, which its agents' own requests keep
   * up, and reads it again behind that when it's a while old (`fresh` waits for that). Nodes from
   * before the `limits-history` capability start the harness to ask, at most once a minute.
   * `harness` narrows it to one
   */
  'harness.limits': (params: { harness?: HarnessId; fresh?: boolean }) => HarnessLimits[]
  /**
   * Admins only, on a node with the `limits-history` capability: how those windows filled up over the
   * last weeks. With `since` (epoch ms), only what was seen from then on: a point still going then
   * comes again, with its new `until`
   */
  'harness.limits.history': (params: { since?: number }) => LimitsHistory[]
  /**
   * Admins only, on a node with the `usage` capability: what every turn of the threads it answers for
   * (its own and its children's) used, kept by the node so every device sees the same, and kept after
   * a thread is deleted. Only those recorded after `after`, a cursor from an earlier answer
   */
  'usage.turns': (params: { after?: number }) => UsageTurns
  /** Admins only: re-read the mesh from the relays */
  'mesh.refresh': () => void
  /**
   * Notify the calling device there when a thread is done or needs the user, instead of anywhere it said
   * before; or, null, no more. For servers with the `push` capability, as are the two below
   */
  'push.subscribe': (params: { target: PushTarget | null }) => void
  /**
   * The user is using the app in this window of the calling device (`active`), with this thread in front
   * of them: they aren't notified of that one. Said again every 20 seconds while it's so
   */
  'push.presence': (params: { window: string; active: boolean; threadId?: string }) => void
  /** Send the calling device a notification now. Fails with why its push service wouldn't take it */
  'push.test': () => void
  /**
   * Admins only, on a server with the `clear-data` capability: give back the disk space that deleted
   * threads left taken, and cut its threads' logs to their last part. No thread loses anything. Says
   * how many bytes it freed
   */
  'data.clear': () => { freed: number }
  /**
   * Admins only, on a server with the `nostr-cleanup` capability: find the records it signed that
   * nothing uses any more (a gone thread container's node, links and keys), and unless `dryRun`,
   * keep a copy and ask every relay to delete them (NIP-09)
   */
  'nostr.cleanup': (params: { dryRun?: boolean }) => NostrCleanup

  /** A server that updates itself (the `update` capability): where it's at */
  'update.status': () => UpdateStatus
  /** Look for a newer release now */
  'update.check': () => UpdateStatus
  /** Install the newest release, then restart onto it once no thread here is working */
  'update.apply': () => UpdateStatus
  /** Install new releases as they come out, or not */
  'update.configure': (params: { auto: boolean }) => UpdateStatus

  /**
   * A server that keeps its harness CLIs up to date itself (the `harness-updates` capability): which
   * versions its threads run, and the newest out. Its thread containers follow it when they next start
   */
  'harness.updates.status': () => HarnessUpdateStatus
  /** Look for new versions now */
  'harness.updates.check': () => HarnessUpdateStatus
  /** Install the new versions: answers straight away, and `harness.updates.status` follows it */
  'harness.updates.apply': () => HarnessUpdateStatus
  /** Install new versions as they come out, or only when asked */
  'harness.updates.configure': (params: { auto: boolean }) => HarnessUpdateStatus
  /**
   * A thread container of this server asking which versions of the harness CLIs the server runs, to
   * run the same (installing them first if it must). Only the server's own containers
   */
  'harness.versions': (params: Record<string, never>) => Partial<Record<HarnessId, string>>
  /** Admins only, on a server with the `lint` capability: how linting is set up there */
  'lint.status': () => LintStatus
  /** Lint what turns write on this server, or not, from the next turn that ends */
  'lint.configure': (params: { mode: LintMode }) => LintStatus
  /**
   * A thread container of this server asking for the rules to lint with, as a turn starts and ends.
   * `have`: the hash of those it holds, which aren't sent again. Only the server's own containers. A
   * server from before linting answers "method not found", which is as good as off
   */
  'lint.rules': (params: { have?: string }) => LintRules
  /**
   * From a child to its spawner, on behalf of its agent: let me SSH into `target`. Inside the
   * spawner's own links it is granted at once; otherwise it waits for an admin.
   */
  'link.request': (params: { target: Pubkey; reason: string }) => { status: 'linked' | 'pending' }
}
