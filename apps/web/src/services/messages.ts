import { BaseStorage } from "@/utils/base-storage";
import { ref, watch, type Ref } from "vue";
import {
  eventsChannel, fileInput, RpcError, turnTimings, turnUsage,
  type Channel, type CompactionResult, type Envelope, type FileChange, type Item, type NewThread, type NoticeCode, type Question, type QuestionAnswers, type StreamMessage, type TurnStatus, type TurnUsage, type Usage, type UserInput,
} from "@patisserie/core";

import { projectMessages, type PendingApprovals } from "@/lib/thread-projection";
import type { ComposerOptions } from "./composer";
import { withTimeout, type Connections } from "./connections";
import type { Servers } from "./servers";
import { isDraft, type Thread, type Threads } from "./threads";

export type ToolState = 'running' | 'awaiting-approval' | 'done' | 'error' | 'denied';

/** What a tool call did, for how it's shown and counted ("ran 3 commands, read 2 files") */
export type ToolKind = 'command' | 'read' | 'edit' | 'search' | 'web' | 'plan' | 'subagent' | 'tool';

export type ToolPart = {
  type: 'tool';
  /** The item it came from */
  id?: string;
  kind?: ToolKind;
  name: string;
  input: Record<string, unknown>;
  output?: string;
  state: ToolState;
  approvalId?: string;
  /** How long it took, once it's done */
  durationMs?: number;
  /** Commands: how they exited */
  exitCode?: number;
  /** Edits: the files, and diffs when the harness gave them */
  changes?: FileChange[];
  /** Plans: the steps */
  steps?: { text: string; status: 'pending' | 'in_progress' | 'done' }[];
};

export type MessagePart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; durationMs?: number }
  | ToolPart
  | MediaPart
  | ImagePart
  | SecretPart
  | QuestionPart
  | PagePart
  | ArtifactPart
  | NoticePart;

/**
 * A file the user attached. An image travels in the message (`url`, a data: or blob: URL). Anything
 * else (a video, a PDF) is uploaded to the thread's folder first: until then `url` is a blob: URL of
 * it here; once it's there, `path` says where (relative to the folder), and it's read from there
 */
export type MediaPart = {
  type: 'media';
  url: string;
  mimeType: string;
  /** Its name */
  alt?: string;
  /** Uploaded: where it is, relative to the thread's folder (see `fileInput` in core) */
  path?: string;
  /** Bytes, for a file other than an image */
  size?: number;
};

/**
 * The agent asking the user something (Claude's AskUserQuestion, Codex's request_user_input, `meshd
 * ask-user`). `waiting`: for an answer; `answered`; `unanswered`: dismissed, replied to in chat
 * instead, or the agent stopped waiting (its turn ended)
 */
export type QuestionPart = {
  type: 'question';
  requestId: string;
  questions: Question[];
  state: 'waiting' | 'answered' | 'unanswered';
  /** Once it's answered (a secret answer isn't kept) */
  answers?: QuestionAnswers;
};

/**
 * A page the agent showed (`meshd show-page`): an HTML file on the thread's node, run in a sandboxed
 * frame. Showing the same file again makes a new version: the latest stands for them all, and
 * earlier ones fold away (`versions`, from the first)
 */
export type PagePart = {
  type: 'page';
  id: string;
  /** On the thread's node, read with fs.read */
  path?: string;
  title?: string;
  state: 'done' | 'error';
  error?: string;
  /** The file the agent showed, which its versions share (absent from nodes before versions) */
  source?: string;
  /** What the page saved last of how the user left it (`page.state`) */
  saved?: unknown;
  /** Every version of the page in the thread, this one among them; just this one when it's the only one */
  versions?: PageVersion[];
};

/** One version of a page, as the frame shows it */
export type PageVersion = { id: string; path?: string; title?: string; saved?: unknown };

/** A page Claude published to the user's claude.ai account (Claude Code's Artifact tool): a link to it */
/**
 * Something meshd told the user that the app shows its own way (see NoticeCode): `container_rebuilt`,
 * the thread taken up in a new container after its own was lost (`text` says what was kept and lost);
 * `compacted`, the conversation compacted (`compaction` says how much), or being compacted (`state`)
 */
export type NoticePart = { type: 'notice'; id: string; code: NoticeCode; text: string; compaction?: CompactionResult; state: 'working' | 'done' | 'error' };

export type ArtifactPart = { type: 'artifact'; id: string; url: string; title: string };

/**
 * The agent asking for a secret (`meshd request-secret`): the user gives it privately, and it goes to
 * the thread's node only. Only whether it was given is ever shown
 */
export type SecretPart = {
  type: 'secret';
  requestId: string;
  name: string;
  reason: string;
  state: 'waiting' | 'provided' | 'declined';
};

/** An image from the agent's side: one it made, looked at, or a tool gave it. A file on the thread's node */
export type ImagePart = {
  type: 'image';
  id: string;
  source: 'generated' | 'viewed' | 'tool';
  /** On the thread's node, read with fs.read */
  path?: string;
  caption?: string;
  state: 'working' | 'done' | 'error';
  error?: string;
};

/**
 * A message in the conversation. Messages chain by parentId; a node's threads are linear today,
 * but the shape leaves room for edits and regenerations to branch.
 */
export type Message = {
  id: string;
  threadId: string;
  parentId: string | null;
  role: 'user' | 'assistant';
  parts: MessagePart[];
  /** Epoch ms */
  createdAt: number;
  /** On the last message of a finished turn: how it ended, and how long the agent worked */
  turn?: { status: TurnStatus; durationMs: number; error?: string; usage?: Usage };
  /** The agent's messages: the turn they belong to, and whether it has ended */
  turnId?: string;
  turnDone?: boolean;
  /** The first message of a turn the agent started itself, with nothing sent (a background task it was watching woke it) */
  woken?: boolean;
  /** Of a turn that only compacted the conversation (`origin: 'compact'`): it shows as the compaction alone */
  compaction?: boolean;
  /** A message of the user's in the outbox: written while the server couldn't be reached, sent once it can */
  queued?: boolean;
}

/** What this device holds of one thread's stream */
type Stream = {
  events: Envelope[];
  /** Items still streaming, with their deltas applied */
  live: Map<string, Item>;
  approvals: PendingApprovals;
  channel: Channel | null;
  /** Where the channel is open to: when the thread is to be reached elsewhere, it's opened again there */
  route: string | null;
  connecting: boolean;
}

/** A message that didn't make it into the thread: the node turned it down, or sending failed */
export type Unsent = {
  options?: ComposerOptions;
  parts: MessagePart[];
  /**
   * `stale`: something happened first. `turn_ended`: it was meant to steer a turn that has finished.
   * `failed`: it never reached the node (see `failures` for why)
   */
  reason: 'stale' | 'turn_ended' | 'failed';
}

/** One finished turn and what it used, and the server it was on (see `usageRecords`, and the Usage service) */
export type UsageRecord = TurnUsage & { serverId: string };

/** A message on its way: shown straight away, until the node echoes it back as part of the thread */
/** `first`: the message that starts the thread. Kept on this device until the thread shows it, so a reload while its environment is set up still shows what was asked */
type Pending = { parts: MessagePart[]; sentAt: number; afterSeq: number; first?: boolean };

/**
 * A message written while its server couldn't be reached (offline, or the server is): kept, on this
 * device, and sent in order once it can be. `parts` are for showing it (images inline, so they
 * outlast a reload); `input` is what's sent; `options` start the thread, for a new one
 */
export type Queued = { id: string; parts: MessagePart[]; input: UserInput[]; options: ComposerOptions; queuedAt: number };

/** How long after a page last saved its state it's recorded in the thread, and how long that may take before a message goes without it */
const PAGE_STATE_DELAY_MS = 1_000;
const PAGE_STATE_TIMEOUT_MS = 5_000;

/** Sending failed before reaching the node: it can't be reached now, so the message waits in the outbox */
class Unreachable extends Error {}

/**
 * Where the agent is with the current turn, for the line under the conversation: setting up its
 * environment (a container starting), starting its harness, waiting on the model, working, or
 * waiting on the user. `since` (epoch ms) is what elapsed time counts from: for `working`, the
 * turn's start moved on by any time spent waiting on the user, so it shows only time spent working;
 * for `approval`, when the wait began
 */
/** `uploading`: the message's attachments are on their way to the thread's folder, `loaded` of `total` bytes */
export type Progress =
  | { stage: 'setup' | 'starting' | 'requesting' | 'working' | 'compacting' | 'approval'; since: number }
  | { stage: 'uploading'; since: number; loaded: number; total: number };

export type MessagesDeps = {
  /** Every durable event seen, per thread: the archive once a thread's node is gone */
  storage: BaseStorage;
  threads: Threads;
  servers: Servers;
  connections: Connections;
}

const RESUBSCRIBE_INTERVAL_MS = 5_000;
const SAVE_DELAY_MS = 1_000;
/** How long reaching a node may take before a message goes to the outbox instead */
const REACH_TIMEOUT_MS = 20_000;
/** Where the outbox is kept, beside the threads' events */
const OUTBOX_KEY = 'outbox';
/** How much of an attachment goes in one `fs.upload`: well within what one message may carry, as base64 */
const UPLOAD_PIECE = 4 * 1024 * 1024;
const FIRST_MESSAGES_KEY = 'first-messages';

/**
 * Every live thread's event stream, and the conversation it adds up to. Subscribing to all of them
 * (not just the open one) keeps statuses live in the thread list.
 */
export class Messages {
  public readonly storage: BaseStorage;
  public readonly threads: Threads;
  public readonly servers: Servers;
  public readonly connections: Connections;

  /** Why the last send on a thread failed, until the next one */
  public failures: Ref<Record<string, string>> = ref({});
  /** Messages waiting for the user to resend, edit or discard */
  public unsent: Ref<Record<string, Unsent>> = ref({});
  /** Messages sent but not yet back from the node */
  public pending: Ref<Record<string, Pending>> = ref({});
  /** Each thread's outbox: messages waiting for its server to be reachable, oldest first */
  public queued: Ref<Record<string, Queued[]>> = ref({});
  /**
   * Files uploaded from here, by thread and where they went: still on this device as blob: URLs, so
   * the message they went with plays them from here rather than reading them back (see Files.video)
   */
  private readonly localCopies = new Map<string, string>();
  /** A message's attachments on their way to its thread's folder: bytes sent of all of them */
  public uploads: Ref<Record<string, { loaded: number; total: number }>> = ref({});

  private readonly streams = new Map<string, Stream>();
  /** Bumped on every change to a stream, so views of them recompute */
  private readonly revision = ref(0);
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private flushing = false;
  /** The outbox message being sent now: kept in the outbox until it's gone, but shown as sending */
  private readonly sending = new Set<string>();
  /**
   * What pages saved here (`window.patisserie.setState`), by thread and page: what they come back to
   * on this device, recorded in the thread a moment after the user stops (`dirty` until it is). A
   * server from before page state never records it, so it lasts only as long as the app
   */
  private readonly pageStates = new Map<string, { threadId: string; itemId: string; state: unknown; dirty: boolean; timer?: ReturnType<typeof setTimeout> }>();

  public constructor(deps: MessagesDeps) {
    this.storage = deps.storage;
    this.threads = deps.threads;
    this.servers = deps.servers;
    this.connections = deps.connections;
  }

  static async from(deps: MessagesDeps): Promise<Messages> {
    const messages = new Messages(deps);
    await messages.start();

    return messages;
  }

  /** Load what's cached, then catch up with each thread from where the cache ends */
  public async start(): Promise<void> {
    for (const thread of this.threads.threads.value) {
      const events: Envelope[] | null = await this.storage.get(thread.id);
      if (!events?.length) continue;
      const stream = this.stream(thread.id);
      stream.events = events;
      // What the agent was waiting on is among them, and won't be sent again: only what came after is
      for (const event of events) noteApproval(stream.approvals, event);
    }
    this.queued.value = (await this.storage.get(OUTBOX_KEY)) ?? {};
    // A thread's first message, sent before a reload and not yet back from its node: still shown
    const firsts: Record<string, Pending> = (await this.storage.get(FIRST_MESSAGES_KEY)) ?? {};
    for (const [threadId, pending] of Object.entries(firsts)) {
      const echoed = this.streams.get(threadId)?.events.some((event) => 'item' in event && event.item.kind === 'user_message');
      if (this.threads.get(threadId) && !echoed) this.pending.value[threadId] = pending;
    }
    watch(
      () => Object.fromEntries(Object.entries(this.pending.value).filter(([, pending]) => pending.first)),
      (next) => void this.storage.set(FIRST_MESSAGES_KEY, JSON.parse(JSON.stringify(next))),
      { deep: true },
    );
    this.revision.value++;

    // A thread deleted (here, or on another device): everything kept of it here goes too
    const dropped = new Set<string>();
    watch(() => Object.keys(this.threads.deleted.value), (ids) => {
      for (const threadId of ids) {
        if (dropped.has(threadId)) continue;
        dropped.add(threadId);
        this.drop(threadId);
      }
    }, { immediate: true });

    watch(() => this.liveThreads().map((thread) => thread.id + thread.nodeId).join(), () => this.subscribeAll(), { immediate: true });
    setInterval(() => {
      this.subscribeAll();
      void this.flush();
    }, RESUBSCRIBE_INTERVAL_MS);
    // Back online: the outbox goes now, not at the next round
    if (typeof window !== 'undefined') window.addEventListener('online', () => void this.flush());
    void this.flush();
  }

  /** The conversation for a thread, oldest first, ending with any message still on its way */
  public activePath(threadId: string): Message[] {
    void this.revision.value;
    const stream = this.streams.get(threadId);
    const messages = stream ? projectMessages(threadId, stream.events, stream.live, stream.approvals) : [];
    const pending = this.pending.value[threadId];
    if (pending) {
      messages.push({ id: `pending:${threadId}`, threadId, parentId: messages.at(-1)?.id ?? null, role: 'user', parts: pending.parts, createdAt: pending.sentAt });
    }
    for (const queued of this.queued.value[threadId] ?? []) {
      if (this.sending.has(queued.id)) continue;
      messages.push({ id: `queued:${queued.id}`, threadId, parentId: messages.at(-1)?.id ?? null, role: 'user', parts: queued.parts, createdAt: queued.queuedAt, queued: true });
    }
    return messages;
  }

  /** What the agent is doing about the latest message, or null when it's done */
  public progress(threadId: string): Progress | null {
    void this.revision.value;
    const thread = this.threads.get(threadId);
    if (!thread) return null;
    const pending = this.pending.value[threadId];
    const stream = this.streams.get(threadId);
    const activity = thread.meta?.activity ?? 'idle';
    if (!pending && activity === 'idle') return null;
    const upload = this.uploads.value[threadId];
    if (pending && upload) return { stage: 'uploading', since: pending.sentAt, ...upload };

    // Until the node is reachable and has said anything, it's still being set up (a container starting, say)
    const heardFrom = Boolean(stream?.channel) || Boolean(stream?.events.length);
    if (pending && (isDraft(thread) || !heardFrom)) return { stage: 'setup', since: pending.sentAt };

    const running = [...turnTimings(stream?.events ?? []).values()].filter((turn) => !turn.ended).at(-1);
    const since = running ? running.startedAt + running.waitedMs : pending?.sentAt ?? Date.now();
    if (running?.waitingSince !== undefined) return { stage: 'approval', since: running.waitingSince };
    // Compacting the conversation (by itself, or asked to): since it began
    const compacting = [...(stream?.live.values() ?? [])].find((item) => item.kind === 'notice' && item.code === 'compacted' && item.status === 'in_progress');
    if (compacting && running) {
      const began = stream?.events.find((event) => event.type === 'item.started' && event.item.id === compacting.id)?.ts;
      return { stage: 'compacting', since: began ?? since };
    }
    switch (activity) {
      case 'starting': return { stage: 'starting', since };
      case 'idle':
      case 'requesting': return { stage: 'requesting', since };
      case 'awaiting_approval': return { stage: 'approval', since };
      default: return { stage: 'working', since };
    }
  }

  /**
   * Send a message. The first one creates the thread: in its own container when the server can
   * spawn them, otherwise on the server itself. Later ones steer a running turn or start the next.
   */
  public async send(threadId: string, parts: MessagePart[], options: ComposerOptions): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    delete this.failures.value[threadId];
    delete this.unsent.value[threadId];
    // Files to upload go to the server now: they can't wait in the outbox, which a reload empties of them
    if (parts.some(needsUpload)) {
      if (!navigator.onLine || this.queued.value[threadId]?.length) {
        this.unsent.value[threadId] = { parts, options, reason: 'failed' };
        this.failures.value[threadId] = 'Attachments other than images go straight to the server: send this once it can be reached.';
        return;
      }
      await this.deliver(thread.id, parts, null, options, () => {
        this.unsent.value[threadId] = { parts, options, reason: 'failed' };
        this.failures.value[threadId] = 'Couldn’t reach the server to upload the attachments.';
      });
      return;
    }
    let input: UserInput[];
    try {
      input = await Promise.all(parts.map(toInput));
    } catch (error) {
      this.unsent.value[threadId] = { parts, options, reason: 'failed' };
      this.failures.value[threadId] = error instanceof Error ? error.message : 'Couldn’t send that.';
      return;
    }
    // Offline, or earlier messages still waiting: this one waits behind them, in order
    if (!navigator.onLine || this.queued.value[threadId]?.length) {
      this.enqueue(threadId, parts, input, options);
      return;
    }
    await this.deliver(thread.id, parts, input, options, () => this.enqueue(threadId, parts, input, options));
  }

  /** A file uploaded from this device to the thread's folder (`path`, as it went), if it's still here */
  public localCopy(threadId: string, path: string): string | undefined {
    return this.localCopies.get(`${threadId}:${path}`);
  }

  /** Drop a message from the outbox, handing back its parts (to edit them, say) */
  public unqueue(threadId: string, id: string): MessagePart[] {
    const queue = this.queued.value[threadId] ?? [];
    const queued = queue.find((entry) => entry.id === id);
    this.setQueue(threadId, queue.filter((entry) => entry !== queued));
    return queued?.parts ?? [];
  }

  /** What a page comes back to: what it saved here, else what the thread has of it (`saved`) */
  public pageState(threadId: string, itemId: string, saved: unknown): unknown {
    const local = this.pageStates.get(`${threadId}/${itemId}`);
    return local ? local.state : saved;
  }

  /**
   * A page saved how the user left it. It's recorded in the thread once they've stopped a moment (a
   * slider dragged saves all the way), or straight away when a message is sent, which tells the agent
   */
  public savePageState(threadId: string, itemId: string, state: unknown): void {
    const key = `${threadId}/${itemId}`;
    clearTimeout(this.pageStates.get(key)?.timer);
    const entry = { threadId, itemId, state, dirty: true, timer: setTimeout(() => void this.recordPageState(key), PAGE_STATE_DELAY_MS) };
    this.pageStates.set(key, entry);
  }

  /** Record what the thread's pages saved and it doesn't have yet. Never fails: what isn't recorded stays here */
  private async flushPageStates(threadId: string): Promise<void> {
    const keys = [...this.pageStates].filter(([, entry]) => entry.threadId === threadId && entry.dirty).map(([key]) => key);
    await Promise.all(keys.map((key) => this.recordPageState(key)));
  }

  private async recordPageState(key: string): Promise<void> {
    const entry = this.pageStates.get(key);
    const thread = entry && this.threads.get(entry.threadId);
    if (!entry || !entry.dirty || !thread) return;
    clearTimeout(entry.timer);
    const { state } = entry;
    entry.dirty = false;
    try {
      await withTimeout((async () => (await this.rpc(thread)).call('page.state', { threadId: entry.threadId, itemId: entry.itemId, state }))(), PAGE_STATE_TIMEOUT_MS);
    } catch (error) {
      // A server from before page state: it stays on this device. Anything else, it's tried again with the next message
      if (!(error instanceof RpcError && error.code === RpcError.METHOD_NOT_FOUND) && this.pageStates.get(key)?.state === state) entry.dirty = true;
    }
  }

  /**
   * Send one message: create the thread with it, or steer or follow its turn. If the node can't be
   * reached, `unreachable` decides what becomes of it; any other failure leaves it unsent. No `input`:
   * it has files to upload first, which become its input once they're there
   */
  private async deliver(threadId: string, parts: MessagePart[], input: UserInput[] | null, options: ComposerOptions, unreachable: () => void): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) return;
    const first = isDraft(thread);
    this.pending.value[threadId] = {
      // The first is kept, so its images go inline (a blob: URL doesn't outlast a reload)
      parts: first && input ? inlineImages(parts, input) : parts,
      sentAt: Date.now(),
      afterSeq: this.streams.get(threadId)?.events.at(-1)?.seq ?? 0,
      ...(first ? { first } : {}),
    };
    try {
      if (!input) {
        parts = await this.upload(thread, parts);
        input = await Promise.all(parts.map(toInput));
        const pending = this.pending.value[threadId];
        if (pending) pending.parts = first ? inlineImages(parts, input) : parts;
      }
      if (isDraft(thread)) await this.create(thread, input, options);
      else {
        // What the user left its pages in goes first, so the agent hears of it with this message
        await this.flushPageStates(threadId);
        await this.continue(thread, input, parts, options);
      }
    } catch (error) {
      delete this.pending.value[threadId];
      // The server is there, but the thread's container isn't, and the message never reached it: it waits too
      if (error instanceof Unreachable || (error instanceof RpcError && error.code === RpcError.UNREACHABLE)) return unreachable();
      this.unsent.value[threadId] = { parts, options, reason: 'failed' };
      this.failures.value[threadId] = error instanceof Error ? error.message : 'Couldn’t send that.';
    }
  }

  /**
   * Upload a message's files (other than images) to its thread's folder, a piece at a time, and give
   * back its parts with each one's place there. A thread that has started takes them on its own node;
   * one that hasn't, on its server, in the folder it's about to start in (a container mounts it).
   * A server from before attachments says it can't take them
   */
  private async upload(thread: Thread, parts: MessagePart[]): Promise<MessagePart[]> {
    const files = parts.filter(needsUpload);
    if (!files.length) return parts;
    let rpc;
    let target: { folder: string; threadId?: string };
    if (isDraft(thread)) {
      if (thread.scratch || !thread.folder) throw new Error('A thread without a folder can take attachments once it has started: send them in the next message.');
      rpc = await this.reach(thread.serverId);
      target = { folder: thread.folder };
    } else {
      const cwd = thread.meta?.cwd;
      if (!cwd) throw new Error('The thread’s folder isn’t known yet: try again in a moment.');
      const { node, via } = this.threads.route(thread);
      rpc = await this.reach(node, via);
      target = { folder: cwd, threadId: thread.id };
    }

    const blobs = await Promise.all(files.map(async (part) => (await fetch(part.url)).blob()));
    const total = blobs.reduce((sum, blob) => sum + blob.size, 0);
    this.uploads.value[thread.id] = { loaded: 0, total };
    const uploaded = new Map<MessagePart, MessagePart>();
    try {
      for (const [index, part] of files.entries()) {
        const blob = blobs[index]!;
        const id = crypto.randomUUID();
        const name = part.alt || 'file';
        let path = '';
        let offset = 0;
        do {
          const piece = blob.slice(offset, offset + UPLOAD_PIECE);
          try {
            ({ path } = await rpc.call('fs.upload', { ...target, id, name, offset, base64: await base64Of(piece) }));
          } catch (error) {
            if (error instanceof RpcError && error.code === RpcError.METHOD_NOT_FOUND) {
              throw new Error('This server can’t take attachments other than images yet: update it to send them.');
            }
            throw error;
          }
          offset += piece.size;
          this.uploads.value[thread.id]!.loaded += piece.size;
        } while (offset < blob.size);
        uploaded.set(part, { ...part, path, size: blob.size });
        if (part.url.startsWith('blob:')) this.localCopies.set(`${thread.id}:${path}`, part.url);
      }
    } finally {
      delete this.uploads.value[thread.id];
    }
    return parts.map((part) => uploaded.get(part) ?? part);
  }

  private enqueue(threadId: string, parts: MessagePart[], input: UserInput[], options: ComposerOptions): void {
    // Images inline, so they're still there after a reload (a blob: URL isn't)
    const queued: Queued = { id: crypto.randomUUID(), parts: inlineImages(parts, input), input, options: { ...options }, queuedAt: Date.now() };
    this.setQueue(threadId, [...this.queued.value[threadId] ?? [], queued]);
  }

  private setQueue(threadId: string, queue: Queued[]): void {
    const next = { ...this.queued.value };
    if (queue.length) next[threadId] = queue;
    else delete next[threadId];
    this.queued.value = next;
    void this.storage.set(OUTBOX_KEY, JSON.parse(JSON.stringify(next)));
  }

  /**
   * Send what's waiting in the outbox, oldest first: one message per thread at a time, once the one
   * before is back from the node (so each starts its own turn, rather than steering the last)
   */
  private async flush(): Promise<void> {
    if (this.flushing || !navigator.onLine) return;
    this.flushing = true;
    try {
      for (const [threadId, queue] of Object.entries(this.queued.value)) {
        const next = queue[0];
        if (!next || this.pending.value[threadId] || this.unsent.value[threadId]) continue;
        if (!this.threads.get(threadId)) {
          this.setQueue(threadId, []);
          continue;
        }
        // It stays in the outbox (and on disk) until it's sent, or turned down: a reload mid-send keeps it
        let stillUnreachable = false;
        this.sending.add(next.id);
        try {
          await this.deliver(threadId, next.parts, next.input, next.options, () => (stillUnreachable = true));
        } finally {
          this.sending.delete(next.id);
        }
        if (!stillUnreachable) this.setQueue(threadId, (this.queued.value[threadId] ?? []).filter((entry) => entry.id !== next.id));
        else this.revision.value++;
      }
    } finally {
      this.flushing = false;
    }
  }

  /** Send an unsent message again, after whatever happened in the meantime */
  public async resend(threadId: string): Promise<void> {
    const thread = this.threads.get(threadId);
    const unsent = this.unsent.value[threadId];
    if (!thread || !unsent || isDraft(thread)) return;
    delete this.unsent.value[threadId];
    delete this.failures.value[threadId];
    try {
      const parts = await this.upload(thread, unsent.parts);
      const result = await this.sendTurn(thread, await Promise.all(parts.map(toInput)), 'queue', thread.meta?.headSeq ?? 0, unsent.options);
      if ('error' in result) this.unsent.value[threadId] = { ...unsent, parts, reason: result.error };
    } catch (error) {
      this.unsent.value[threadId] = { ...unsent, reason: 'failed' };
      this.failures.value[threadId] = error instanceof Error ? error.message : 'Couldn’t send that.';
    }
  }

  /** Drop an unsent message, handing back its parts (to edit them, say) */
  public takeUnsent(threadId: string): MessagePart[] {
    const parts = this.unsent.value[threadId]?.parts ?? [];
    delete this.unsent.value[threadId];
    return parts;
  }

  /** Stop the agent's current turn */
  public async stop(threadId: string): Promise<void> {
    const thread = this.threads.get(threadId);
    if (thread) await (await this.rpc(thread)).call('turn.interrupt', { threadId });
  }

  public approveTool(messageId: string, partIndex: number): void {
    void this.respond(messageId, partIndex, 'allow');
  }

  public denyTool(messageId: string, partIndex: number): void {
    void this.respond(messageId, partIndex, 'deny');
  }

  private async create(thread: Thread, input: UserInput[], { model, harness, effort, approval }: ComposerOptions): Promise<void> {
    const server = this.servers.get(thread.serverId);
    if (!server) throw new Error('Pick a server to run this thread on.');
    if (!thread.scratch && !thread.folder) throw new Error('Pick a folder to work in.');

    const where = thread.scratch ? { cwd: '', scratch: true } : { cwd: thread.folder };
    const request: NewThread = { threadId: thread.id, ...where, harness, model, effort, approval, input };
    const rpc = await this.reach(server.id);
    // What the server runs now, as it says itself: its record in the mesh is as it was when adopted
    if (thread.scratch) {
      const info = this.servers.get(server.id)?.info ?? await rpc.call('peer.info');
      if (!info.capabilities.includes('scratch')) throw new Error(`${server.name} runs a version from before threads without a folder: update it, or pick a folder.`);
    }
    if (server.capabilities.includes('spawn')) {
      const child = await rpc.call('spawn.thread', request);
      this.threads.created(thread.id, child.node, draftMeta(thread, request, child.node));
    } else {
      this.threads.created(thread.id, server.id, await rpc.call('thread.create', request));
    }
  }

  /** Steer the running turn, or start the next. If the thread moved on meanwhile, the user decides what to do */
  private async continue(thread: Thread, input: UserInput[], parts: MessagePart[], options: ComposerOptions): Promise<void> {
    const running = thread.meta?.activity !== 'idle';
    const result = await this.sendTurn(thread, input, running ? 'steer' : 'queue', thread.meta?.headSeq ?? 0, options);
    if ('error' in result) {
      delete this.pending.value[thread.id];
      this.unsent.value[thread.id] = { parts, options, reason: result.error };
    }
  }

  private async sendTurn(thread: Thread, input: UserInput[], mode: 'steer' | 'queue', basedOn: number, options?: ComposerOptions) {
    const meta = thread.meta;
    if (options?.selection && options.harness !== meta?.harness && !meta?.switchableHarnesses?.includes(options.harness)) {
      throw new Error('This thread’s node cannot switch to the selected harness.');
    }
    const selection = meta?.modelRevision && options?.selection
      ? { ...options.selection, harness: options.harness }
      : undefined;
    const { node, via } = this.threads.route(thread);
    const rpc = await this.reach(node, via);
    // Not compacting is for a turn this starts: steering joins one whose say is had
    const compact = options?.autoCompact === false && mode === 'queue' ? { autoCompact: false } : {};
    return rpc.call('turn.send', { threadId: thread.id, turnId: crypto.randomUUID(), input, basedOn, mode, ...(selection ? { selection } : {}), ...compact });
  }

  /**
   * The node's RPC client, or Unreachable when there's no getting to it now. Only reaching it counts:
   * once a call is under way, a failure may have been after the node got it, so it isn't retried
   */
  private async reach(node: string, via?: string) {
    if (!navigator.onLine) throw new Unreachable('Offline');
    try {
      return await withTimeout(this.connections.rpc(node, via), REACH_TIMEOUT_MS);
    } catch (error) {
      if (error instanceof Error && error.message === 'Not signed in') throw error;
      this.connections.drop(node);
      throw new Unreachable(error instanceof Error ? error.message : 'Unreachable');
    }
  }

  private async respond(messageId: string, partIndex: number, decision: 'allow' | 'deny'): Promise<void> {
    const thread = this.threads.activeThread.value;
    const part = thread && this.activePath(thread.id).find((message) => message.id === messageId)?.parts[partIndex];
    if (!thread || part?.type !== 'tool' || !part.approvalId) return;
    await (await this.rpc(thread)).call('approval.respond', { threadId: thread.id, approvalId: part.approvalId, decision });
  }

  /**
   * Answer the agent's request for a secret: the value goes to the thread's node and nowhere else, or
   * with none, it's declined
   */
  public async provideSecret(threadId: string, requestId: string, value?: string): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error('That thread is gone');
    await (await this.rpc(thread)).call('secret.provide', { threadId, requestId, ...(value ? { value } : {}) });
  }

  /**
   * Answer a question the thread's agent asked (or say it won't be: `unanswered`). Goes to the
   * thread's node, which hands it to the agent
   */
  public async answerQuestion(threadId: string, requestId: string, answers: QuestionAnswers): Promise<void> {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error('That thread is gone');
    try {
      await (await this.rpc(thread)).call('question.answer', { threadId, requestId, ...answers });
    } catch (error) {
      // A server from before questions: its agent's questions can still be answered by writing to it
      if (error instanceof RpcError && error.code === RpcError.METHOD_NOT_FOUND) throw new Error('This server can’t take answers yet: update it, or reply in the chat');
      throw error;
    }
  }

  /** The RPC client for where the thread is reached: its server */
  private rpc(thread: Thread) {
    const { node, via } = this.threads.route(thread);
    return this.connections.rpc(node, via);
  }

  private liveThreads(): Thread[] {
    return this.threads.threads.value.filter((thread) => !isDraft(thread) && thread.archivedAt === null);
  }

  private subscribeAll(): void {
    for (const thread of this.liveThreads()) void this.subscribe(thread);
  }

  /**
   * Open the thread's events channel, picking up after the last event we hold. It's the server's: it
   * keeps its containers' threads, so this needs no container to be up, and wakes none
   */
  private async subscribe(thread: Thread): Promise<void> {
    const stream = this.stream(thread.id);
    if (stream.connecting) return;
    const { node, via } = this.threads.route(thread);
    const route = `${node}/${via ?? ''}`;
    if (stream.channel) {
      if (stream.route === route) return;
      // Subscribed where the thread was reached before (its container, through a server that has since updated)
      stream.channel.close();
      stream.channel = null;
    }
    stream.connecting = true;
    try {
      const channel = await this.connections.channel(node, eventsChannel(thread.id), via);
      stream.channel = channel;
      stream.route = route;
      channel.onmessage = (data) => this.receive(thread.id, stream, JSON.parse(String(data)));
      void channel.closed.then(() => {
        if (stream.channel !== channel) return;
        stream.channel = null;
        this.revision.value++;
      });
      await channel.send(JSON.stringify({ sinceSeq: stream.events.at(-1)?.seq ?? 0 }));
    } catch {
      // The node isn't reachable yet (a container may still be starting); the next round retries
    } finally {
      stream.connecting = false;
    }
  }

  private receive(threadId: string, stream: Stream, message: StreamMessage): void {
    // Dropped (the thread was deleted) while this was on its way
    if (this.streams.get(threadId) !== stream) return;
    switch (message.type) {
      case 'snapshot':
        stream.live = new Map(message.items.map((item) => [item.id, item]));
        this.threads.applyActivity(threadId, message.activity);
        break;
      case 'item.delta': {
        const item = stream.live.get(message.itemId);
        if (item) stream.live.set(item.id, withDelta(item, message.field, message.chunk));
        break;
      }
      case 'thread.activity':
        this.threads.applyActivity(threadId, message.activity);
        break;
      default:
        if (message.seq <= (stream.events.at(-1)?.seq ?? 0)) return;
        stream.events.push(message);
        this.save(threadId, stream);
        if (message.type === 'item.started') stream.live.set(message.item.id, message.item);
        // Our message is back from the node, in its place in the thread (user messages arrive already
        // complete). A turn ending after it was sent settles it too, so it can never be left hanging
        const echoed = 'item' in message && message.item.kind === 'user_message';
        if ((echoed || message.type === 'turn.completed') && message.seq > (this.pending.value[threadId]?.afterSeq ?? Infinity)) {
          delete this.pending.value[threadId];
        }
        if (message.type === 'item.completed') stream.live.delete(message.item.id);
        noteApproval(stream.approvals, message);
        this.threads.applyEvent(threadId, message);
    }
    this.revision.value++;
  }

  /**
   * Every finished turn this device has seen, with what it used. Worked out from the events each
   * thread's stream left here: for the Usage page, for a server that can't say itself (`usage.turns`)
   */
  public usageRecords(): UsageRecord[] {
    void this.revision.value;
    const records: UsageRecord[] = [];
    for (const [threadId, stream] of this.streams) {
      const thread = this.threads.get(threadId);
      if (!thread) continue;
      const turns = turnUsage(stream.events, { title: thread.name, harness: thread.meta?.harness, model: thread.meta?.model });
      for (const turn of turns) records.push({ ...turn, serverId: thread.serverId });
    }
    return records.sort((a, b) => a.at - b.at);
  }

  /** Write a thread's events to the cache, a moment after they stop arriving */
  /** Everything this device holds of a thread, as plain data: for transcripts (see Dev) */
  public snapshot(threadId: string) {
    const stream = this.streams.get(threadId);
    return {
      connected: Boolean(stream?.channel),
      events: stream?.events ?? [],
      live: [...stream?.live.values() ?? []],
      approvals: Object.fromEntries(stream?.approvals ?? []),
      pending: this.pending.value[threadId] ?? null,
      unsent: this.unsent.value[threadId] ?? null,
      failure: this.failures.value[threadId] ?? null,
      progress: this.progress(threadId),
      messages: this.activePath(threadId),
    };
  }

  private save(threadId: string, stream: Stream): void {
    clearTimeout(this.saveTimers.get(threadId));
    this.saveTimers.set(threadId, setTimeout(() => {
      this.saveTimers.delete(threadId);
      void this.storage.set(threadId, stream.events);
    }, SAVE_DELAY_MS));
  }

  /** Forget a deleted thread: its stream, its cached events, and anything waiting to be sent to it */
  private drop(threadId: string): void {
    const stream = this.streams.get(threadId);
    stream?.channel?.close();
    this.streams.delete(threadId);
    clearTimeout(this.saveTimers.get(threadId));
    this.saveTimers.delete(threadId);
    void this.storage.delete(threadId);
    delete this.pending.value[threadId];
    delete this.unsent.value[threadId];
    delete this.failures.value[threadId];
    if (this.queued.value[threadId]) this.setQueue(threadId, []);
    this.revision.value++;
  }

  private stream(threadId: string): Stream {
    let stream = this.streams.get(threadId);
    if (!stream) {
      stream = { events: [], live: new Map(), approvals: new Map(), channel: null, route: null, connecting: false };
      this.streams.set(threadId, stream);
    }
    return stream;
  }
}

/** What an event makes of the approvals the agent waits on, by the item each is for */
function noteApproval(approvals: PendingApprovals, event: Envelope): void {
  if (event.type === 'approval.requested') approvals.set(event.itemId, event.approvalId);
  if (event.type === 'approval.resolved') {
    for (const [itemId, approvalId] of approvals) if (approvalId === event.approvalId) approvals.delete(itemId);
  }
}

function withDelta(item: Item, field: 'text' | 'output', chunk: string): Item {
  if (field === 'text' && (item.kind === 'assistant_message' || item.kind === 'reasoning')) return { ...item, text: (item.text ?? '') + chunk };
  if (field === 'output' && item.kind === 'command') return { ...item, output: (item.output ?? '') + chunk };
  return item;
}

/** A file to upload before its message can be sent: one that isn't an image, and isn't there yet */
const needsUpload = (part: MessagePart): part is MediaPart => part.type === 'media' && !part.mimeType.startsWith('image/') && !part.path;

/** A blob as base64 */
async function base64Of(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

/** Composer parts as harness input. Images travel inline; other files once uploaded, as where they are */
async function toInput(part: MessagePart): Promise<UserInput> {
  if (part.type === 'text') return { type: 'text', text: part.text };
  if (part.type === 'media' && part.path) {
    return fileInput({ name: part.alt || part.path.split('/').at(-1)!, mimeType: part.mimeType, size: part.size ?? 0, path: part.path });
  }
  if (part.type === 'media' && part.mimeType.startsWith('image/')) {
    const blob = await (await fetch(part.url)).blob();
    const dataUrl = await new Promise<string>((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.readAsDataURL(blob);
    });
    return { type: 'image', mimeType: part.mimeType, data: dataUrl.slice(dataUrl.indexOf(',') + 1) };
  }
  throw new Error(`Attaching ${part.type === 'media' ? part.alt ?? 'files' : 'this'} isn’t supported yet; images are.`);
}

/** A message's images as data: URLs, from the input they became, so they outlast a reload */
function inlineImages(parts: MessagePart[], input: UserInput[]): MessagePart[] {
  let image = 0;
  const images = input.filter((entry) => entry.type === 'image');
  return parts.map((part): MessagePart => {
    if (part.type !== 'media' || !part.mimeType.startsWith('image/')) return part;
    const data = images[image++];
    return data ? { ...part, url: `data:${data.mimeType};base64,${data.data}` } : part;
  });
}

/** What a freshly spawned thread looks like until its container reports in */
function draftMeta(thread: Thread, request: NewThread, node: string) {
  const now = Date.now();
  return {
    id: thread.id, title: thread.name, cwd: request.cwd, ...(request.scratch ? { scratch: true } : {}), harness: request.harness, model: request.model, effort: request.effort,
    approval: request.approval, node, createdAt: now, updatedAt: now, headSeq: 0, activity: 'starting' as const,
    preview: 'Starting environment…', archived: false,
  };
}
