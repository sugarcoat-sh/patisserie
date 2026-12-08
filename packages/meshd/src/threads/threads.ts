import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import {
  PAGE_STATE_MAX, RpcError, SECRET_NAME, pageCall, pageOf, summarize,
  type BackgroundTask, type Channel, type ChildMessage, type Decision, type DeletedThread, type Envelope, type FileChange, type Item, type LiveEvent, type NewThread, type Pubkey,
  type Question, type QuestionAnswers, type RestoredThread, type SendResult, type StreamMessage, type Subscribe, type ThreadChild, type ThreadEvent, type ThreadMeta, type TurnModel, type TurnStatus, type UserInput,
} from '@patisserie/core'

import type { Credentials } from '../credentials'
import { giveToThreadUser } from '../thread-user'
import type { HarnessAdapter, HarnessEvent, HarnessSession } from '../harness/harness'
import type { HomeFiles } from '../home-files'
import type { Secrets } from '../secrets'
import type { Checkpoints } from './checkpoints'
import type { EventLog } from './event-log'
import { PAGE_MAX_BYTES, pageTitle, type ShownPage } from './pages'
import { recap } from './recap'
import { ASK_WAIT_MS, cleanAnswers, describeAnswers, parseAskArgs, withoutSecrets } from './questions'

export type ThreadsDeps = {
  log: EventLog
  checkpoints: Checkpoints
  harnesses: HarnessAdapter[]
  credentials: Credentials
  /** This node, the host and only writer of every thread here */
  node: Pubkey
  /** What the agent should know about its surroundings, read whenever a harness starts */
  context: () => string
  /** A turn ended (after it's recorded): for a thread another thread started, to report back */
  onTurnEnded?: (meta: ThreadMeta, status: TurnStatus, turnId: string) => void
  /** Every durable event, once it's recorded, with the thread's summary after it */
  onRecorded?: (meta: ThreadMeta, event: Envelope) => void
  /** Where images a harness passed inline are saved, one folder per thread, so the log holds their path */
  imageDir?: string
  /**
   * Where a thread with no folder of the user's (`scratch`) works when it isn't told where: a folder
   * of its own in here, removed with the thread
   */
  scratchDir?: string
  /** The secrets each thread's agent gets, and asks for */
  secrets?: Secrets
  /** The vault's home files, written before each harness starts: only in a container of its own */
  files?: HomeFiles
  /** Where pages the agent shows (`meshd show-page`) are copied, one folder per thread, so the log holds their path */
  pageDir?: string
  /** What an agent whose harness has no question tool of its own is told about `meshd ask-user` */
  askContext?: string
}

/** How long `meshd request-secret` waits for the user before saying it's still waiting: inside a harness's usual command timeout (Claude Code's is 2 minutes) */
export const SECRET_WAIT_MS = 100_000

type Turn = { selection?: TurnModel; turnId: string; input: UserInput[]; by: Pubkey }

const changesModel = (selection: TurnModel | undefined, meta: ThreadMeta): selection is TurnModel =>
  !!selection && ((selection.harness !== undefined && selection.harness !== meta.harness) || selection.model !== meta.model || selection.effort !== meta.effort)

/** A question the agent waits on the user to answer, and where the answer goes: its harness, or a `meshd ask-user` */
type Asked = { threadId: string; questions: Question[]; deliver: (answers: QuestionAnswers) => void }

/**
 * A `meshd ask-user` question's answer, for the command: it may have stopped waiting (harnesses time
 * commands out) before the answer came, and is run again with `--wait` to pick it up
 */
type Mailbox = { threadId: string; questions: Question[]; answers?: QuestionAnswers; waiters: Set<(answers: QuestionAnswers) => void> }

/** What the agent of a thread with no folder of the user's is told about where it is */
const SCRATCH_CONTEXT = [
  'This thread has no project folder: your working directory is an empty folder of your own, kept with the thread and not shared with anyone.',
  'Answer from what you know, or do the work where it lives, on the machines you can reach (over ssh, or by starting threads there).',
  'Clone or download what you need into your folder when it helps.',
].join(' ')

/** The folder a thread's vault secrets are picked by: none for a scratch folder, which is no folder of the user's */
const folderOf = (meta: ThreadMeta): string | undefined => (meta.scratch ? undefined : meta.cwd)

/** A thread as meshd holds it in memory */
type Thread = {
  meta: ThreadMeta
  session: HarnessSession | null
  /** The credentials the session started with; when they change, the next turn starts a fresh one */
  sessionEnv: Record<string, string> | null
  sessionGeneration?: number
  turn: { id: string; before?: string; starting?: boolean } | null
  queued: Turn[]
  /** Items still streaming, for subscribers who join partway through one */
  inProgress: Map<string, Item>
  subscribers: Set<Channel>
  /** Deleted: nothing more is recorded of it, whatever its harness still says on its way out */
  deleted?: boolean
  /** The pages its agent showed, read from the log when first needed (`pagesOf`) */
  pages?: Pages
  /** The conversation so far, for the next turn's agent: a thread restored in a new session (see `restore`) */
  recap?: string
}

/** A page the agent showed, as the thread keeps it: what it's called and which version of its file it is */
type ShownRecord = { title?: string; source?: string; version: number }

/**
 * A thread's pages, by item id; what the user left any of them in (`page.state`) since the agent last
 * heard, which it's told with the next message it gets; and what each saved last, as JSON
 */
type Pages = { shown: Map<string, ShownRecord>; states: Map<string, unknown>; last: Map<string, string> }

/**
 * Every thread hosted on this node: runs their turns through a harness, writes their event log,
 * and streams to subscribers. The node is each thread's only writer, so there is nothing to merge.
 */
export class Threads {
  private readonly deps: ThreadsDeps
  private readonly threads = new Map<string, Thread>()
  private readonly watchers = new Set<(meta: ThreadMeta) => void>()
  private readonly deletionWatchers = new Set<(deleted: DeletedThread) => void>()
  /** Threads deleted here, kept as a record */
  private readonly deletedThreads = new Map<string, DeletedThread>()
  /** Every thread's stream at once (the parent, keeping a copy) */
  private readonly followers = new Set<(message: ChildMessage) => void>()
  /**
   * Questions agents wait on, by request id. Only in memory: one asked before a restart has no one
   * waiting for its answer any more, and its turn has ended
   */
  private readonly asked = new Map<string, Asked>()
  private readonly mailboxes = new Map<string, Mailbox>()

  private constructor(deps: ThreadsDeps) {
    this.deps = deps
  }

  /**
   * Load threads from the log. A turn cut short by a restart is recorded as failed, and whatever
   * ran in the background went with the harness
   */
  static open(deps: ThreadsDeps): Threads {
    const threads = new Threads(deps)
    for (const deleted of deps.log.deleted()) threads.deletedThreads.set(deleted.id, deleted)
    const switchableHarnesses = deps.harnesses.map(({ id }) => id)
    for (const meta of deps.log.threads()) {
      const thread = threads.hold({ ...meta, activity: 'idle' })
      if (JSON.stringify(meta.switchableHarnesses) !== JSON.stringify(switchableHarnesses)) {
        threads.append(thread, { type: 'thread.updated', patch: { switchableHarnesses, modelRevision: meta.modelRevision ?? meta.headSeq + 1, updatedAt: meta.updatedAt } })
      }
      const unfinished = deps.log.unfinishedTurn(meta.id)
      if (unfinished) threads.append(thread, { type: 'turn.completed', turnId: unfinished, status: 'failed', error: 'meshd restarted during this turn' })
      threads.setBackground(thread, [])
    }
    return threads
  }

  public has(threadId: string): boolean {
    return this.threads.has(threadId)
  }

  public list(updatedSince = 0): ThreadMeta[] {
    return [...this.threads.values()].map(({ meta }) => meta).filter((meta) => meta.updatedAt > updatedSince)
  }

  /** Create a thread and start its first turn. Creating one that exists returns it, so retries are harmless */
  public create(request: NewThread, by: Pubkey): ThreadMeta {
    const existing = this.threads.get(request.threadId)
    if (existing) return existing.meta
    if (this.deletedThreads.has(request.threadId)) throw RpcError.invalid('That thread was deleted')
    this.adapter(request.harness)
    const cwd = request.scratch && !request.cwd ? this.scratchFolder(request.threadId) : request.cwd
    if (!cwd) throw RpcError.invalid('Pick a folder for the thread to work in')

    const now = Date.now()
    const thread = this.hold({
      id: request.threadId,
      title: titleFrom(request.input),
      titleSource: 'prompt',
      cwd,
      ...(request.scratch ? { scratch: true } : {}),
      harness: request.harness,
      modelRevision: 1,
      switchableHarnesses: this.deps.harnesses.map(({ id }) => id),
      model: request.model,
      effort: request.effort,
      approval: request.approval,
      node: this.deps.node,
      createdAt: now,
      updatedAt: now,
      headSeq: 0,
      activity: 'idle',
      preview: '',
      archived: false,
      ...(request.parent ? { parent: request.parent } : {}),
    })
    this.append(thread, { type: 'thread.created', thread: thread.meta })
    void this.startTurn(thread, { turnId: crypto.randomUUID(), input: request.input, by })
    return thread.meta
  }

  /**
   * Take up a thread whose container was lost, from its server's copy of its history: kept as it was
   * (same seqs, so the server's copy carries on), a turn the loss cut short recorded as failed, and its
   * first turn here started with the message that found it gone. Its old harness session went with the
   * container, so the agent starts a new one, told the conversation so far. Restoring one that's here
   * returns it, so a container that restarts takes it up once
   */
  public restore(request: NewThread & { restore: RestoredThread }): ThreadMeta {
    const existing = this.threads.get(request.threadId)
    if (existing) return existing.meta
    if (this.deletedThreads.has(request.threadId)) throw RpcError.invalid('That thread was deleted')
    this.adapter(request.harness)
    const { events, turnId, by } = request.restore
    const [created] = events
    if (created?.type !== 'thread.created' || events.some((event) => event.threadId !== request.threadId)) {
      throw RpcError.invalid('A restored thread’s history starts with its creation')
    }
    const cwd = request.scratch && !request.cwd ? this.scratchFolder(request.threadId) : request.cwd
    if (!cwd) throw RpcError.invalid('Pick a folder for the thread to work in')

    let meta: ThreadMeta = created.thread
    for (const event of events) {
      this.deps.log.insert(event)
      meta = summarize(meta, event)
    }
    const thread = this.hold({ ...meta, cwd, node: this.deps.node, activity: 'idle' })
    this.deps.log.saveThread(thread.meta)
    // Whatever it had running went with the container
    this.setBackground(thread, [])
    const unfinished = this.deps.log.unfinishedTurn(request.threadId)
    if (unfinished) this.append(thread, { type: 'turn.completed', turnId: unfinished, status: 'failed', error: 'The thread’s container was lost during this turn' })

    this.append(thread, { type: 'thread.updated', patch: {
      harness: request.harness, switchableHarnesses: this.deps.harnesses.map(({ id }) => id),
      node: this.deps.node, cwd, modelRevision: thread.meta.headSeq + 1,
      model: request.model ?? meta.model, effort: request.effort ?? meta.effort,
    } })
    const lost = request.scratch
      ? 'The folder it worked in went with the old container, so anything it made there is gone.'
      : 'Files in the thread’s folder are as they were; anything the agent kept outside it, like installed tools, its home folder or tasks it left running, is gone.'
    const said = recap(events)
    thread.recap = [
      `(meshd: this thread’s container was lost, so it was rebuilt and you’re starting a new session. ${request.scratch ? 'Your working directory is new and empty: what you made in the old one is gone.' : 'The files in your working directory are as they were, but anything outside it (installed packages, your home folder, background tasks) is gone.'}`,
      said ? ` The conversation so far, for context:\n\n<conversation>\n${said}\n</conversation>\n\nThe user’s new message follows.)` : ')',
    ].join('')
    void this.startTurn(thread, { turnId, input: request.input, by })
    // After the message that found it gone (startTurn records it before it first waits on anything)
    const text = `This thread’s container was lost, so a new one was started and given the conversation so far. ${lost}`
    this.append(thread, { type: 'item.completed', turnId, item: { id: crypto.randomUUID(), kind: 'notice', level: 'warn', code: 'container_rebuilt', text, status: 'completed' } })
    return thread.meta
  }

  public update(threadId: string, changes: Pick<Partial<ThreadMeta>, 'title' | 'archived'>): ThreadMeta {
    const thread = this.get(threadId)
    const patch: Partial<ThreadMeta> = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined))
    if (patch.title !== undefined) patch.titleSource = 'user'
    this.append(thread, { type: 'thread.updated', patch })
    if (changes.archived && !thread.turn) this.closeSession(thread)
    return thread.meta
  }

  /**
   * Delete a thread: its harness stops, its history and images go, and a record that it was deleted
   * stays. Deleting one that's already gone does nothing
   */
  public delete(threadId: string): void {
    const thread = this.threads.get(threadId)
    if (!thread) {
      if (!this.deletedThreads.has(threadId)) throw RpcError.notFound(`No thread ${threadId} on this node`)
      return
    }
    thread.deleted = true
    thread.queued = []
    this.threads.delete(threadId)
    this.closeSession(thread)
    for (const channel of thread.subscribers) channel.close()
    const deleted = { id: threadId, deletedAt: Date.now() }
    this.deps.log.deleteThread(threadId, deleted.deletedAt)
    this.deletedThreads.set(threadId, deleted)
    if (this.deps.imageDir) rmSync(join(this.deps.imageDir, threadId), { recursive: true, force: true })
    if (this.deps.pageDir) rmSync(join(this.deps.pageDir, folderName(threadId)), { recursive: true, force: true })
    this.forgetQuestions(threadId)
    // Its scratch folder is the thread's alone, so it goes with it (one it was given, a container's
    // /workspace, stays). Only ever one made by scratchFolder, whose id was checked
    if (thread.meta.scratch && this.deps.scratchDir && thread.meta.cwd === join(this.deps.scratchDir, threadId)) rmSync(thread.meta.cwd, { recursive: true, force: true })
    this.deps.secrets?.forget(threadId)
    for (const watcher of this.deletionWatchers) watcher(deleted)
  }

  /** Threads deleted here */
  public deleted(): DeletedThread[] {
    return [...this.deletedThreads.values()]
  }

  /** Called with each thread deleted here; returns a stop */
  public watchDeletions(listener: (deleted: DeletedThread) => void): () => void {
    this.deletionWatchers.add(listener)
    return () => void this.deletionWatchers.delete(listener)
  }

  /**
   * Optimistic concurrency: `steer` joins the running turn, so it fails once that turn has ended;
   * `queue` starts the next turn, so it fails if the thread moved on since the sender last looked.
   */
  public send({ threadId, turnId, input, by, basedOn, mode, selection }: Turn & { threadId: string; basedOn: number; mode: 'steer' | 'queue' }): SendResult {
    const thread = this.get(threadId)
    // Someone using a page meanwhile isn't the thread moving on: that the message would be news to the agent is
    if (mode === 'queue' && basedOn !== thread.meta.headSeq && (basedOn > thread.meta.headSeq || !this.deps.log.since(threadId, basedOn).every((event) => event.type === 'page.state'))) {
      return { error: 'stale', headSeq: thread.meta.headSeq }
    }
    if (selection) {
      const harness = selection.harness ?? thread.meta.harness
      this.adapter(harness)
      selection = { ...selection, harness }
    }
    // Writing to the agent while it waits on a question answers it: the agent stops waiting and reads
    // the message instead (an app from before questions can't answer them any other way)
    if (thread.turn) this.settleQuestions(thread, 'replied_in_chat', by)
    if (mode === 'steer') {
      if (!thread.turn) return { error: 'turn_ended' }
      // A different model needs a fresh turn. Let the current turn finish before resuming the conversation.
      if (!thread.turn.starting && !changesModel(selection, thread.meta) && thread.session && this.adapter(thread.meta.harness).supports.steer) {
        this.append(thread, userMessage(thread.turn.id, input))
        thread.session.send(this.withPageStates(thread, input))
        return { ok: true }
      }
    }

    const turn = { turnId, input, by, selection }
    if (thread.turn) thread.queued.push(turn)
    else void this.startTurn(thread, turn)
    return { ok: true }
  }

  /** A thread's summary, if it's here */
  public meta(threadId: string): ThreadMeta | undefined {
    return this.threads.get(threadId)?.meta
  }

  /** Note a thread this one's agent started, so the app can show it and its reports are let in */
  public addChild(threadId: string, child: ThreadChild): void {
    const thread = this.get(threadId)
    const children = [...(thread.meta.children ?? []).filter((existing) => existing.threadId !== child.threadId), child]
    this.append(thread, { type: 'thread.updated', patch: { children } })
  }

  /**
   * Tell the agent something without the user (a thread it started has finished, or the thread that
   * started it has more to do): steers the running turn when the harness can take that, else starts
   * the next turn, or queues behind it. Returns the turn it lands in. `answers`: it's from someone who
   * could answer the agent's questions (the thread that started this one), so like a message from the
   * user it answers any it waits on: a thread started to work unwatched can't be left waiting on a
   * user who isn't there
   */
  public notify(threadId: string, text: string, by: Pubkey, { answers = false }: { answers?: boolean } = {}): string {
    const thread = this.get(threadId)
    const input: UserInput[] = [{ type: 'text', text }]
    if (answers && thread.turn) this.settleQuestions(thread, 'replied_in_chat', by)
    if (thread.turn && !thread.turn.starting && this.adapter(thread.meta.harness).supports.steer && thread.session) {
      this.append(thread, userMessage(thread.turn.id, input))
      thread.session.send(this.withPageStates(thread, input))
      return thread.turn.id
    }
    const turn = { turnId: crypto.randomUUID(), input, by }
    if (thread.turn) thread.queued.push(turn)
    else void this.startTurn(thread, turn)
    return turn.turnId
  }

  public async interrupt(threadId: string): Promise<void> {
    const thread = this.get(threadId)
    thread.queued = []
    await thread.session?.interrupt()
  }

  public respond(threadId: string, approvalId: string, decision: Decision, by: Pubkey): void {
    const thread = this.get(threadId)
    thread.session?.respond(approvalId, decision)
    this.append(thread, { type: 'approval.resolved', approvalId, decision, by })
  }

  /**
   * The thread's agent needs a secret (`meshd request-secret`): the file it's in, when the thread has
   * it. Otherwise the user is asked (once: asking again while they haven't answered waits for the same
   * answer), and this waits for them a while. Rejects when they decline, or haven't answered yet
   */
  public async requestSecret(threadId: string, name: string, reason: string): Promise<string> {
    const secrets = this.deps.secrets
    if (!secrets) throw new Error('This node doesn’t take secrets')
    if (!SECRET_NAME.test(name)) throw new Error(`${JSON.stringify(name)} can’t be a secret’s name: use letters, digits, _, . and -`)
    const thread = this.get(threadId)
    const path = secrets.pathOf(threadId, folderOf(thread.meta), name)
    if (path) return path
    if (!this.openRequests(threadId).some((request) => request.name === name)) {
      this.append(thread, { type: 'secret.requested', requestId: crypto.randomUUID(), name, reason, ...(thread.turn ? { turnId: thread.turn.id } : {}) })
    }
    const answer = await secrets.wait(threadId, name, SECRET_WAIT_MS)
    if (answer === null) throw new Error(`The user declined to give ${name}. Carry on without it, or ask them in chat why it’s needed.`)
    if (answer === undefined) throw new Error(`Still waiting for the user to give ${name}. Run the same command again to keep waiting.`)
    return answer
  }

  /** The user's answer to a request for a secret: the value, or none to decline. Only that it was answered is recorded */
  public provideSecret(threadId: string, requestId: string, value: string | undefined, by: Pubkey): void {
    const secrets = this.deps.secrets
    if (!secrets) throw RpcError.invalid('This node doesn’t take secrets')
    const thread = this.get(threadId)
    const request = this.openRequests(threadId).find((candidate) => candidate.requestId === requestId)
    if (!request) throw RpcError.invalid('That request was answered already')
    if (value) secrets.give(threadId, request.name, value)
    else secrets.decline(threadId, request.name)
    this.append(thread, { type: 'secret.resolved', requestId, name: request.name, provided: Boolean(value), by })
  }

  /**
   * The user's answer to a question the agent asked. Only while the agent still waits for it: one from
   * a turn that has since ended (or from before a restart) can't be answered
   */
  public answerQuestion(threadId: string, requestId: string, given: QuestionAnswers, by: Pubkey): void {
    const thread = this.get(threadId)
    const asked = this.asked.get(requestId)
    if (!asked || asked.threadId !== threadId) {
      // Still open in the log (asked before a restart, between turns, which no turn's end closed): it's closed now
      if (this.isOpenQuestion(threadId, requestId)) this.append(thread, { type: 'question.answered', requestId, answers: {}, unanswered: 'expired', by: this.deps.node })
      throw RpcError.invalid('The agent isn’t waiting for that answer any more')
    }
    this.settle(thread, requestId, asked, cleanAnswers(asked.questions, given), by)
  }

  /**
   * `meshd ask-user`: ask the user, and wait a while for the answer, in words for the agent. Rejects
   * when the user hasn't answered yet; the same request (`--wait <id>`) picks the answer up later
   */
  public async askUser(threadId: string, argv: string[]): Promise<string> {
    const thread = this.get(threadId)
    const args = parseAskArgs(argv)
    const requestId = 'wait' in args ? args.wait : crypto.randomUUID()
    let mailbox = this.mailboxes.get(requestId)
    if ('wait' in args) {
      if (!mailbox || mailbox.threadId !== threadId) throw new Error(`No question ${requestId} is waiting for an answer. Ask it again`)
    } else {
      // Between turns too (a command the agent left running in the background asks): it's a message of its own
      const box: Mailbox = { threadId, questions: [args.question], waiters: new Set() }
      this.mailboxes.set(requestId, mailbox = box)
      this.ask(thread, requestId, box.questions, undefined, (answers) => {
        box.answers = answers
        for (const waiter of box.waiters) waiter(answers)
      })
    }
    const answers = mailbox.answers ?? await waitForAnswer(mailbox, ASK_WAIT_MS)
    if (!answers) throw new Error(`Still waiting for the user to answer. Run ask-user again with \`--wait ${requestId}\` to keep waiting.`)
    this.mailboxes.delete(requestId)
    return describeAnswers(mailbox.questions, answers)
  }

  /**
   * `meshd show-page`: show the user a page in the conversation, as part of the turn running now. The
   * command read it (as the agent), so this never opens the agent's file itself
   */
  public showPage(threadId: string, { file, title, html }: ShownPage): string {
    const thread = this.get(threadId)
    const turn = thread.turn
    if (!turn) throw new Error('Show a page while you’re working on a turn')
    if (!this.deps.pageDir) throw new Error('This node can’t show pages')
    if (Buffer.byteLength(html) > PAGE_MAX_BYTES) throw new Error(`A page can be at most ${PAGE_MAX_BYTES / 1024 / 1024} MB`)
    const id = crypto.randomUUID()
    const folder = join(this.deps.pageDir, folderName(threadId))
    const path = join(folder, `${id}.html`)
    mkdirSync(folder, { recursive: true })
    writeFileSync(path, html)
    const version = [...this.pagesOf(thread).shown.values()].filter((shown) => shown.source === file).length + 1
    // Appending records it in `pages` (see `notePage`)
    this.append(thread, { type: 'item.completed', turnId: turn.id, item: pageCall(id, { path, title: title ?? pageTitle(html) ?? basename(file), source: file }) })
    return version === 1
      ? 'The page is showing in the conversation. To change it, edit the same file and show it again: that shows a new version of it.'
      : `Version ${version} of the page is showing in the conversation, in place of the earlier ones (the user can still go back to them).`
  }

  /**
   * What a page the agent showed saves of how the user left it (`window.patisserie.setState`). Kept in
   * the log, so it comes back that way on any device, and told to the agent with the next message
   */
  public savePageState(threadId: string, itemId: string, state: unknown, by: Pubkey): void {
    const thread = this.get(threadId)
    const pages = this.pagesOf(thread)
    if (!pages.shown.has(itemId)) throw RpcError.invalid('That isn’t a page of this thread')
    const json = JSON.stringify(state ?? null)
    if (json.length > PAGE_STATE_MAX) throw RpcError.invalid(`A page can save at most ${PAGE_STATE_MAX / 1024} KB`)
    // The same again (from another device, say) is nothing new
    if (pages.last.get(itemId) === json) return
    this.append(thread, { type: 'page.state', itemId, state: JSON.parse(json) as unknown, by })
  }

  /**
   * A thread's pages, read from its log the first time they're needed, then kept up as they're
   * recorded (`notePage`). What was saved since the last turn began, the agent hasn't heard of (after
   * a restart it may have, if it was told mid-turn: it's told again, rather than not at all)
   */
  private pagesOf(thread: Thread): Pages {
    if (thread.pages) return thread.pages
    thread.pages = { shown: new Map(), states: new Map(), last: new Map() }
    for (const event of this.deps.log.since(thread.meta.id, 0)) {
      if (event.type === 'turn.started') thread.pages.states.clear()
      else this.notePage(thread.pages, event)
    }
    return thread.pages
  }

  /** Keep a thread's pages up with an event recorded */
  private notePage(pages: Pages, event: ThreadEvent): void {
    if (event.type === 'page.state') {
      pages.states.set(event.itemId, event.state)
      pages.last.set(event.itemId, JSON.stringify(event.state ?? null))
    }
    if (event.type !== 'item.completed') return
    const page = pageOf(event.item)
    if (!page) return
    const version = page.source ? [...pages.shown.values()].filter((shown) => shown.source === page.source).length + 1 : 1
    pages.shown.set(event.item.id, { title: page.title, source: page.source, version })
  }

  /**
   * The input for the agent, with what the user left pages in since it last heard: it's told, after
   * what they wrote, in meshd's words. Only the log holds the user's message as they wrote it
   */
  private withPageStates(thread: Thread, input: UserInput[]): UserInput[] {
    const pages = this.pagesOf(thread)
    if (pages.states.size === 0) return input
    const lines = [...pages.states].map(([itemId, state]) => {
      const shown = pages.shown.get(itemId)
      const name = shown?.title ? `“${shown.title}”` : 'a page'
      const which = shown?.source ? ` (${shown.source}, version ${shown.version})` : ''
      return `- ${name}${which}: ${JSON.stringify(state)}`
    })
    pages.states.clear()
    return [...input, { type: 'text', text: `(meshd: the user used pages you showed them. What each saved, as they left it:\n${lines.join('\n')})` }]
  }

  /** Whether the log has a question asked and not answered */
  private isOpenQuestion(threadId: string, requestId: string): boolean {
    let open = false
    for (const event of this.deps.log.since(threadId, 0)) {
      if (event.type === 'question.asked' && event.requestId === requestId) open = true
      if (event.type === 'question.answered' && event.requestId === requestId) open = false
    }
    return open
  }

  /** Requests for secrets the user hasn't answered yet, from the log, so they outlive a restart */
  private openRequests(threadId: string): Extract<ThreadEvent, { type: 'secret.requested' }>[] {
    const open = new Map<string, Extract<ThreadEvent, { type: 'secret.requested' }>>()
    for (const event of this.deps.log.since(threadId, 0)) {
      if (event.type === 'secret.requested') open.set(event.requestId, event)
      if (event.type === 'secret.resolved') open.delete(event.requestId)
    }
    return [...open.values()]
  }

  /** What a turn changed, or the whole thread when no turn is given */
  public async diff(threadId: string, turnId?: string): Promise<FileChange[]> {
    const thread = this.get(threadId)
    const checkpoints = this.deps.log.since(threadId, 0)
      .flatMap((event) => event.type === 'turn.completed' && event.checkpoint && (!turnId || event.turnId === turnId) ? [event.checkpoint] : [])
    const [first, last] = [checkpoints[0], checkpoints.at(-1)]
    if (!first || !last) return []
    return this.deps.checkpoints.diff(thread.meta.cwd, first.before, last.after)
  }

  /** Called with a thread's summary whenever it changes (or a thread is created); returns a stop */
  public watch(listener: (meta: ThreadMeta) => void): () => void {
    this.watchers.add(listener)
    return () => void this.watchers.delete(listener)
  }

  /** Serve an `events:<threadId>` channel: replay from the seq the subscriber sends, then stream live */
  public subscribe(threadId: string, channel: Channel): void {
    const thread = this.threads.get(threadId)
    if (!thread) return channel.close()

    channel.onmessage = (data) => {
      const { sinceSeq } = JSON.parse(String(data)) as Subscribe
      // Replay and join in one synchronous step, so no event can slip between them
      for (const event of this.deps.log.since(threadId, sinceSeq)) void channel.send(JSON.stringify(event))
      void channel.send(JSON.stringify({ type: 'snapshot', items: [...thread.inProgress.values()], activity: thread.meta.activity } satisfies StreamMessage))
      thread.subscribers.add(channel)
    }
    void channel.closed.then(() => thread.subscribers.delete(channel))
  }

  /**
   * Every thread's stream, for the parent that keeps them: each thread's durable events after the seq
   * `heads` says it holds (all of them for a thread it doesn't), a snapshot of what's in progress, then
   * every event of every thread, new ones included, as it happens. Returns a stop
   */
  public follow(heads: Record<string, number>, send: (message: ChildMessage) => void): () => void {
    // Replay and join in one synchronous step, so no event can slip between them
    for (const thread of this.threads.values()) {
      const threadId = thread.meta.id
      for (const event of this.deps.log.since(threadId, heads[threadId] ?? 0)) send({ type: 'event', event })
      send({ type: 'snapshot', threadId, items: [...thread.inProgress.values()], activity: thread.meta.activity })
    }
    this.followers.add(send)
    return () => void this.followers.delete(send)
  }

  public stop(): void {
    for (const thread of this.threads.values()) this.closeSession(thread)
  }

  private async startTurn(thread: Thread, { turnId, input, by, selection }: Turn): Promise<void> {
    if (thread.deleted) return
    // Claim the turn before anything awaits, so a send that arrives meanwhile queues behind it
    thread.turn = { id: turnId, starting: true }
    const switching = changesModel(selection, thread.meta)
    const handoff = selection?.harness && selection.harness !== thread.meta.harness
    const background = thread.session ? thread.meta.background?.length ?? 0 : 0
    if (handoff) {
      // Detach before any await: late events from the old process must never restore its token.
      this.closeSession(thread)
      this.deps.log.saveResumeToken(thread.meta.id, null)
    }
    let said = thread.recap
    if (!said && !thread.session && thread.meta.lastTurn && !this.deps.log.resumeToken(thread.meta.id)) {
      // Read before appending this message. A restart or a failed handoff without a native token
      // can reconstruct the same context from the log on the next send.
      const previous = recap(this.deps.log.since(thread.meta.id, 0))
      if (previous) said = `(meshd: you are continuing this thread in a new harness session in the same working directory. The prior conversation follows as context.\n\n<conversation>\n${previous}\n</conversation>\n\nThe user’s new message follows.)`
    }
    if (switching) {
      this.append(thread, { type: 'thread.updated', patch: {
        harness: selection.harness ?? thread.meta.harness, model: selection.model,
        effort: selection.effort, modelRevision: thread.meta.headSeq + 1,
      } })
    }
    this.append(thread, { type: 'turn.started', turnId, input, basedOn: thread.meta.headSeq, by })
    this.append(thread, userMessage(turnId, input))
    thread.turn.before = await this.checkpoint(thread, `${turnId}/before`)
    if (thread.deleted || thread.turn?.id !== turnId) return
    // A model or credential change reaches the harness in a new process that resumes the conversation.
    // What the old one had running in the background stops with it, which the agent should know
    if (switching || thread.sessionEnv !== this.deps.credentials.env || thread.sessionGeneration !== this.deps.credentials.generation) {
      const stopped = handoff ? background : (thread.meta.background?.length ?? 0)
      this.closeSession(thread)
      if (stopped > 0) {
        const text = `The agent was restarted ${switching ? 'to change model settings' : 'with new credentials'}, which stopped ${stopped === 1 ? 'the task' : `the ${stopped} tasks`} it had running in the background.`
        this.append(thread, { type: 'item.completed', turnId, item: { id: crypto.randomUUID(), kind: 'notice', level: 'warn', text, status: 'completed' } })
        input = [...input, { type: 'text', text: `(meshd: ${text})` }]
      }
    }
    thread.turn.starting = false
    // A running harness takes the prompt straight away; a new one says `requesting` once it's up
    this.live(thread, { type: 'thread.activity', activity: thread.session ? 'requesting' : 'starting' })
    thread.recap = undefined
    this.session(thread).send(this.withPageStates(thread, said ? [{ type: 'text', text: said }, ...input] : input))
  }

  /**
   * The harness started a turn itself, with nothing sent: a background task it was watching fired or
   * finished. It's kept like any other turn, by this node, with no input
   */
  private async beginHarnessTurn(thread: Thread): Promise<void> {
    if (thread.deleted || thread.turn) return
    const turnId = crypto.randomUUID()
    thread.turn = { id: turnId }
    this.append(thread, { type: 'turn.started', turnId, input: [], basedOn: thread.meta.headSeq, by: this.deps.node, origin: 'harness' })
    thread.turn.before = await this.checkpoint(thread, `${turnId}/before`)
  }

  /** What the agent has running in the background, recorded when it changes */
  private setBackground(thread: Thread, tasks: BackgroundTask[]): void {
    const before = thread.meta.background ?? []
    if (before.length === 0 && tasks.length === 0) return
    if (JSON.stringify(before) === JSON.stringify(tasks)) return
    this.append(thread, { type: 'thread.updated', patch: { background: tasks } })
  }

  private async endTurn(thread: Thread, { status, usage, error }: Extract<HarnessEvent, { type: 'turn.ended' }>): Promise<void> {
    const turn = thread.turn
    if (!turn) return
    const after = turn.before && await this.checkpoint(thread, `${turn.id}/after`)
    if (thread.deleted) return
    const checkpoint = turn.before && after ? { before: turn.before, after } : undefined
    // Nothing waits on a question once its turn is over (it was stopped, or the harness went). An
    // answer to `meshd ask-user` that came after the command stopped waiting, and wasn't picked up,
    // goes to the agent as the next message, rather than nowhere
    this.settleQuestions(thread, 'expired', this.deps.node)
    const late = [...this.mailboxes.values()].filter((box) => box.threadId === thread.meta.id && box.answers && !box.answers.unanswered)
    this.forgetQuestions(thread.meta.id)
    this.append(thread, { type: 'turn.completed', turnId: turn.id, status, usage, error, checkpoint })
    thread.turn = null
    for (const box of late) {
      const text = `(meshd: the answer to the question you asked with ask-user, “${box.questions[0]?.question ?? ''}”, came after you stopped waiting. ${describeAnswers(box.questions, box.answers!)})`
      thread.queued.unshift({ turnId: crypto.randomUUID(), input: [{ type: 'text', text }], by: this.deps.node })
    }
    try {
      this.deps.onTurnEnded?.(thread.meta, status, turn.id)
    } catch (error) {
      console.warn('Reporting the end of a turn failed:', error instanceof Error ? error.message : error)
    }

    const next = thread.queued.shift()
    if (next) void this.startTurn(thread, next)
  }

  /** The thread's harness session, started (or resumed) on first use */
  private session(thread: Thread): HarnessSession {
    if (thread.session) return thread.session
    const { id, harness, cwd, model, effort, approval } = thread.meta
    thread.sessionEnv = this.deps.credentials.env
    thread.sessionGeneration = this.deps.credentials.generation
    // A scratch folder exists from the first time it's needed, and again if something removed it
    if (thread.meta.scratch) {
      mkdirSync(cwd, { recursive: true })
      giveToThreadUser(cwd)
    }
    // Its secrets, as files: named in its environment, never in it
    const secrets = this.deps.secrets?.prepare(id, folderOf(thread.meta))
    // Its config, whatever the harness: the vault's files, in this container's home folder
    this.deps.files?.write()
    thread.session = this.adapter(harness).start({
      cwd, model, effort, approval,
      resume: this.deps.log.resumeToken(id),
      // The thread's id, so the commands its agent runs (`meshd spawn-thread`) know which thread asks
      env: { ...thread.sessionEnv, ...secrets?.env, MESHD_THREAD_ID: id },
      context: [
        this.deps.context(),
        thread.meta.scratch ? SCRATCH_CONTEXT : '',
        secrets?.context,
        this.adapter(harness).asks ? '' : this.deps.askContext,
      ].filter(Boolean).join('\n\n'),
    })
    void this.pump(thread, thread.session)
    return thread.session
  }

  /** Feed a session's events into the thread until the harness exits */
  private async pump(thread: Thread, session: HarnessSession): Promise<void> {
    let savedToken = this.deps.log.resumeToken(thread.meta.id)
    for await (const event of session.events) {
      if (thread.session !== session) continue
      if (session.resumeToken && session.resumeToken !== savedToken) {
        savedToken = session.resumeToken
        this.deps.log.saveResumeToken(thread.meta.id, savedToken)
      }
      // A name can come once the turn is over; it belongs to the thread, not a turn
      if (event.type === 'title') {
        this.retitle(thread, event.title)
        continue
      }
      if (event.type === 'background') {
        this.setBackground(thread, event.tasks)
        continue
      }
      // A turn the harness started itself; while one of ours runs, what it does belongs to that one
      if (event.type === 'turn.began') {
        await this.beginHarnessTurn(thread)
        continue
      }
      const turn = thread.turn
      // A question with no turn to belong to: no one is told, so the harness mustn't wait for an answer
      if (!turn && event.type === 'question.asked') session.answer?.(event.requestId, { answers: {}, unanswered: 'expired' })
      // Nothing from a replaced session belongs to the turn now running
      if (!turn) continue
      switch (event.type) {
        case 'item.delta':
        case 'thread.activity':
          this.live(thread, event)
          break
        case 'turn.ended':
          await this.endTurn(thread, event)
          break
        case 'question.asked':
          this.ask(thread, event.requestId, event.questions, event.itemId, (answers) => session.answer?.(event.requestId, answers))
          break
        default:
          this.append(thread, event.type === 'approval.requested'
            ? { ...event, turnId: turn.id }
            : { ...event, turnId: turn.id, item: this.saveImage(thread.meta.id, event.item) })
      }
    }
    // The harness exited. A turn in flight failed; the next send starts a fresh session that resumes.
    // A session closed to make way for a new one has nothing to do with the turn now running
    if (thread.session !== session) return
    thread.session = null
    this.setBackground(thread, [])
    if (thread.turn) await this.endTurn(thread, { type: 'turn.ended', status: 'failed', error: 'The harness stopped unexpectedly' })
  }

  /** An image item's inline data, written to a file it then points to; without somewhere to save it, dropped */
  private saveImage(threadId: string, item: Item): Item {
    if (item.kind !== 'image' || !item.data) return item
    const { data, ...rest } = item
    if (!this.deps.imageDir) return { ...rest, error: rest.error ?? 'The image wasn’t kept.' }
    const folder = join(this.deps.imageDir, threadId)
    const path = join(folder, `${item.id.replace(/[^\w.-]/g, '_')}.${extensionOf(item.mimeType)}`)
    try {
      mkdirSync(folder, { recursive: true })
      writeFileSync(path, Buffer.from(data, 'base64'))
      return { ...rest, path }
    } catch (error) {
      return { ...rest, error: `The image couldn’t be saved: ${(error as Error).message}` }
    }
  }

  /** Record a question the agent asks, and where its answer goes */
  private ask(thread: Thread, requestId: string, questions: Question[], itemId: string | undefined, deliver: Asked['deliver']): void {
    this.asked.set(requestId, { threadId: thread.meta.id, questions, deliver })
    this.append(thread, { type: 'question.asked', requestId, questions, ...(itemId ? { itemId } : {}), ...(thread.turn ? { turnId: thread.turn.id } : {}) })
  }

  /** Answer a question: to whoever waits on it, and in the log (but not a secret answer) */
  private settle(thread: Thread, requestId: string, asked: Asked, answers: QuestionAnswers, by: Pubkey): void {
    this.asked.delete(requestId)
    asked.deliver(answers)
    this.append(thread, { type: 'question.answered', requestId, ...withoutSecrets(asked.questions, answers), by })
  }

  /** Every question the thread's agent waits on, left unanswered */
  private settleQuestions(thread: Thread, unanswered: NonNullable<QuestionAnswers['unanswered']>, by: Pubkey): void {
    for (const [requestId, asked] of this.asked) {
      if (asked.threadId === thread.meta.id) this.settle(thread, requestId, asked, { answers: {}, unanswered }, by)
    }
  }

  private forgetQuestions(threadId: string): void {
    for (const [requestId, asked] of this.asked) if (asked.threadId === threadId) this.asked.delete(requestId)
    for (const [requestId, mailbox] of this.mailboxes) if (mailbox.threadId === threadId) this.mailboxes.delete(requestId)
  }

  /** The harness's name for the thread replaces the first prompt, but never a title the user gave it */
  private retitle(thread: Thread, title: string): void {
    const trimmed = title.trim()
    if (!trimmed || thread.meta.titleSource === 'user' || trimmed === thread.meta.title) return
    this.append(thread, { type: 'thread.updated', patch: { title: trimmed, titleSource: 'harness' } })
  }

  private append(thread: Thread, event: ThreadEvent): void {
    if (thread.deleted) return
    // Read the pages before a turn begins, if they haven't been: what the user left them in before it is for this turn's agent
    if (event.type === 'turn.started') this.pagesOf(thread)
    const envelope = this.deps.log.append(thread.meta.id, thread.meta.headSeq + 1, event)
    thread.meta = summarize(thread.meta, envelope)
    if (thread.pages) this.notePage(thread.pages, event)
    this.deps.log.saveThread(thread.meta)
    this.changed(thread)

    if (event.type === 'item.started') thread.inProgress.set(event.item.id, structuredClone(event.item))
    if (event.type === 'item.completed') thread.inProgress.delete(event.item.id)
    this.broadcast(thread, envelope)
    for (const follower of this.followers) follower({ type: 'event', event: envelope })
    this.deps.onRecorded?.(thread.meta, envelope)
  }

  private live(thread: Thread, event: LiveEvent): void {
    if (thread.deleted) return
    if (event.type === 'thread.activity') {
      thread.meta = { ...thread.meta, activity: event.activity }
      this.changed(thread)
    } else applyDelta(thread.inProgress.get(event.itemId), event)
    this.broadcast(thread, event)
    for (const follower of this.followers) follower({ type: 'live', threadId: thread.meta.id, event })
  }

  private changed(thread: Thread): void {
    for (const watcher of this.watchers) watcher(thread.meta)
  }

  private broadcast(thread: Thread, message: StreamMessage): void {
    const data = JSON.stringify(message)
    for (const channel of thread.subscribers) void channel.send(data)
  }

  private async checkpoint(thread: Thread, name: string): Promise<string | undefined> {
    try {
      return await this.deps.checkpoints.snapshot(thread.meta.cwd, name)
    } catch (error) {
      console.warn(`Checkpoint ${name} failed:`, error instanceof Error ? error.message : error)
      return undefined
    }
  }

  private closeSession(thread: Thread): void {
    if (thread.session) this.setBackground(thread, [])
    thread.session?.close()
    thread.session = null
  }

  /**
   * Where a scratch thread works when it wasn't told where. Its id names the folder, so it has to be
   * one name (ids come from clients, and the folder is removed with the thread)
   */
  private scratchFolder(threadId: string): string {
    if (!this.deps.scratchDir) throw RpcError.invalid('This node can’t start a thread without a folder')
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(threadId)) throw RpcError.invalid('A thread with no folder needs an id of letters, digits, _ and -')
    return join(this.deps.scratchDir, threadId)
  }

  private hold(meta: ThreadMeta): Thread {
    const thread: Thread = { meta, session: null, sessionEnv: null, turn: null, queued: [], inProgress: new Map(), subscribers: new Set() }
    this.threads.set(meta.id, thread)
    return thread
  }

  private get(threadId: string): Thread {
    const thread = this.threads.get(threadId)
    if (!thread) throw RpcError.notFound(`No thread ${threadId} on this node`)
    return thread
  }

  private adapter(id: string): HarnessAdapter {
    const adapter = this.deps.harnesses.find((harness) => harness.id === id)
    if (!adapter) throw new RpcError(-32602, `This node can’t run ${id}`)
    return adapter
  }
}

export function applyDelta(item: Item | undefined, { field, chunk }: Extract<LiveEvent, { type: 'item.delta' }>): void {
  if (field === 'text' && (item?.kind === 'assistant_message' || item?.kind === 'reasoning')) item.text = (item.text ?? '') + chunk
  if (field === 'output' && item?.kind === 'command') item.output = (item.output ?? '') + chunk
}

/** A thread's own folder (of pages), named by its id: ids come from clients */
const folderName = (threadId: string) => threadId.replace(/[^\w.-]/g, '_')

/** The answer to a `meshd ask-user` question, once it comes; undefined if it doesn't within `ms` */
function waitForAnswer(mailbox: Mailbox, ms: number): Promise<QuestionAnswers | undefined> {
  return new Promise((resolve) => {
    const done = (answers?: QuestionAnswers) => {
      clearTimeout(timer)
      mailbox.waiters.delete(done)
      resolve(answers)
    }
    const timer = setTimeout(done, ms)
    mailbox.waiters.add(done)
  })
}

const EXTENSIONS: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' }
const extensionOf = (mimeType?: string) => EXTENSIONS[mimeType ?? ''] ?? 'png'

const userMessage = (turnId: string, content: UserInput[]): ThreadEvent =>
  ({ type: 'item.completed', turnId, item: { id: crypto.randomUUID(), kind: 'user_message', status: 'completed', content } })

/** A thread's first title: its first prompt's first line, or the name of a file it only attached */
export function titleFrom(input: UserInput[]): string {
  const texts = input.filter((part) => part.type === 'text')
  const written = texts.find((part) => !part.file && part.text.trim())
  const text = (written?.text ?? texts.find((part) => part.file)?.file?.name ?? '').trim().split('\n')[0] ?? ''
  return text.length > 60 ? `${text.slice(0, 57)}…` : text || 'New thread'
}
