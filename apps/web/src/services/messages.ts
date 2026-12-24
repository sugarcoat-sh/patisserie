import { BaseStorage } from "@/utils/base-storage";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import {
  eventsChannel, fileInput, RpcError, turnUsage,
  type Channel, type CompactionResult, type Envelope, type FileChange, type Item, type LintFinding, type NewThread, type NoticeCode, type Question, type QuestionAnswers, type StreamMessage, type Subscribe, type TurnStatus, type TurnUsage, type Usage, type UserInput,
} from "@patisserie/core";

import { nextFrame } from "@/lib/next-frame";
import { Projection, type PendingApprovals } from "@/lib/thread-projection";
import { canUnpack, unpack } from "@/lib/unpack";
import type { ComposerOptions } from "./composer";
import { withTimeout, type Connections } from "./connections";
import { ConversationCache } from "./conversation-cache";
import { Outbox, type Outgoing, type Refusal } from "./outbox";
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
 * `compacted`, the conversation compacted (`compaction` says how much), or being compacted (`state`);
 * `lint`, what linting found in the lines the turn wrote (`lint`), or why it couldn't look
 */
export type NoticePart = { type: 'notice'; id: string; code: NoticeCode; text: string; compaction?: CompactionResult; lint?: LintFinding[]; state: 'working' | 'done' | 'error' };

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
  /** A message of the user's waiting in the outbox: the server can't be reached, and it's sent once it can */
  queued?: boolean;
}

/** What this device holds of one thread's stream */
type Stream = {
  /** Empty until what's kept on this device has been read (`loaded`). Only ever added to */
  events: Envelope[];
  loaded: boolean;
  loading: Promise<void> | null;
  /** Items still streaming, with their deltas applied */
  live: Map<string, Item>;
  approvals: PendingApprovals;
  channel: Channel | null;
  /** Where the channel is open to: when the thread is to be reached elsewhere, it's opened again there */
  route: string | null;
  /** The channel being opened */
  opening: Promise<void> | null;
  /** Everything that had happened when the channel opened is here */
  synced: boolean;
  /** Called once it is, or once the channel has closed first */
  onsynced: Set<() => void>;
  /** The conversation all that adds up to */
  projection: Projection;
  /** Bumped when any of it has changed, at most once a frame, so what shows the thread recomputes */
  revision: Ref<number>;
}

/** A message that didn't make it into the thread: the node turned it down, or sending failed */
export type Unsent = { id: string; parts: MessagePart[]; reason: Refusal };

/** One finished turn and what it used, and the server it was on (see `usageRecords`, and the Usage service) */
export type UsageRecord = TurnUsage & { serverId: string };

/** How long after a page last saved its state it's recorded in the thread, and how long that may take before a message goes without it */
const PAGE_STATE_DELAY_MS = 1_000;
const PAGE_STATE_TIMEOUT_MS = 5_000;

/** Sending failed before reaching the node: it can't be reached now, so the message waits in the outbox */
class Unreachable extends Error {}

/** The connection dropped after a call went out and before its answer came: the node may have had it, or not */
class Unanswered extends Error {}

/** A call's answer, or its failure: the node's own (an RpcError), or `Unanswered` */
async function answer<T>(call: Promise<T>): Promise<T> {
  try {
    return await call;
  } catch (error) {
    throw error instanceof RpcError ? error : new Unanswered(error instanceof Error ? error.message : 'The connection dropped');
  }
}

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
/** What waits for a server that's offline tries for it every this many rounds: each try sends signals through the relays, which limit how many they take */
const OFFLINE_ROUNDS = 6;
/** A stream that closes while its server is still connected is opened again after this: long enough to tell it from the server going away */
const REOPEN_MS = 100;
/** How long a stream must have been open for that, so one that's closed each time it opens is left to the rounds */
const REOPEN_AFTER_MS = 1_000;
/** How many threads are kept up with besides the open one, of those opened last: going back and forth between a few finds them as they are */
const KEEP_UP = 3;
/** A thread that said something this recently is brought to this device once its agent is done, opened or not */
const RECENT_MS = 7 * 24 * 60 * 60_000;
/** How long bringing one may take before it's left until it's opened, or its server is back */
const FETCH_TIMEOUT_MS = 30_000;
/** How long after a thread's events start arriving they're written to this device, with those that came since */
const SAVE_DELAY_MS = 1_000;
/** How long reaching a node may take before a message goes to the outbox instead */
const REACH_TIMEOUT_MS = 20_000;
/** How long a message waits for its thread to catch up with the node before it goes anyway */
const CATCH_UP_TIMEOUT_MS = 3_000;
/** How soon after a message went its thread should have it, whatever is slow on the way */
const SETTLE_MS = 5_000;
/** How much of an attachment goes in one `fs.upload`: well within what one message may carry, as base64 */
const UPLOAD_PIECE = 4 * 1024 * 1024;

/**
 * Threads' event streams, and the conversation each adds up to. Only what's being looked at (and what
 * a message is on its way to) is followed as it goes; how the others are doing, their servers say (see
 * Threads). Recent ones are brought here when their agent is done, so they open at once, server or not
 */
export class Messages {
  public readonly storage: BaseStorage;
  public readonly threads: Threads;
  public readonly servers: Servers;
  public readonly connections: Connections;

  /** Why the last send on a thread failed, until the next one */
  public failures: Ref<Record<string, string>> = ref({});
  /** Every message on its way, from when it's sent until its thread has it */
  public readonly outbox: Outbox;
  /** Messages waiting for the user to resend, edit or discard: each thread's first */
  public readonly unsent: ComputedRef<Record<string, Unsent>> = computed(() =>
    Object.fromEntries(Object.entries(this.outbox.entries.value).flatMap(([threadId, entries]): [string, Unsent][] => {
      const entry = entries.find(({ refused }) => refused);
      return entry ? [[threadId, { id: entry.id, parts: entry.parts, reason: entry.refused! }]] : [];
    })));
  /**
   * Files uploaded from here, by thread and where they went: still on this device as blob: URLs, so
   * the message they went with plays them from here rather than reading them back (see Files.video)
   */
  private readonly localCopies = new Map<string, string>();
  /** A message's attachments on their way to its thread's folder: bytes sent of all of them */
  public uploads: Ref<Record<string, { loaded: number; total: number }>> = ref({});

  private readonly cache: ConversationCache;
  private readonly streams = new Map<string, Stream>();
  /** Bumped with any stream's revision, for what looks at all of them */
  private readonly revision = ref(0);
  /** Streams that have changed since the last frame: null when none has */
  private changes: Set<Stream> | null = null;
  /** The threads opened last, latest first */
  private readonly opened: Ref<string[]> = ref([]);
  /** How far each thread was (its `headSeq`) when it was last brought here: it's tried once, until it goes further */
  private readonly fetched = new Map<string, number>();
  /** The thread being brought here */
  private fetching: string | null = null;
  /** Whether what's missing is asked for compressed: until something can't be unpacked */
  private packed = canUnpack;
  private readonly saveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Threads whose outbox is being sent, in order */
  private readonly pumping = new Map<string, Promise<void>>();
  /** Nodes being reached for a message, so threads on one server share the wait, and give up on it together */
  private readonly reaching = new Map<string, ReturnType<Connections['rpc']>>();
  /**
   * What pages saved here (`window.patisserie.setState`), by thread and page: what they come back to
   * on this device, recorded in the thread a moment after the user stops (`dirty` until it is). A
   * server from before page state never records it, so it lasts only as long as the app
   */
  private readonly pageStates = new Map<string, { threadId: string; itemId: string; state: unknown; dirty: boolean; timer?: ReturnType<typeof setTimeout> }>();

  public constructor(deps: MessagesDeps) {
    this.storage = deps.storage;
    this.outbox = new Outbox(deps.storage);
    this.cache = new ConversationCache(deps.storage);
    this.threads = deps.threads;
    this.servers = deps.servers;
    this.connections = deps.connections;
  }

  static async from(deps: MessagesDeps): Promise<Messages> {
    const messages = new Messages(deps);
    await messages.start();

    return messages;
  }

  /**
   * Show the open thread as it was last here, and pick up what was on its way. Other threads are read
   * from this device once they're wanted: all of them at once kept the app from opening
   */
  public async start(): Promise<void> {
    const active = this.threads.activeThread.value;
    if (active) await this.load(active.id);
    await this.outbox.load();
    for (const threadId of Object.keys(this.outbox.entries.value)) {
      const thread = this.threads.get(threadId);
      if (!thread) this.outbox.drop(threadId);
      // The thread has it, and the app was closed before it noticed
      else {
        await this.load(threadId);
        for (const event of this.stream(threadId).events) this.settle(threadId, event);
      }
      for (const { id, first, input, accepted, refused } of thread ? this.outbox.of(threadId) : []) {
        if (first && !isDraft(thread!)) this.outbox.change(threadId, id, { accepted: true, waiting: false });
        // Kept by a version of the app that had only what to show of it
        else if (first && !input?.length) this.outbox.remove(threadId, id);
        else if (!accepted && !refused) this.outbox.change(threadId, id, { waiting: true });
      }
    }

    // A thread deleted (here, or on another device): everything kept of it here goes too. What was
    // deleted stays on the list for good, so only those with something still here are looked at
    const cached = await this.cache.threads();
    const dropped = new Set(Object.keys(this.threads.deleted.value).filter((id) => !cached.has(id)));
    watch(() => Object.keys(this.threads.deleted.value), (ids) => {
      for (const threadId of ids) {
        if (dropped.has(threadId)) continue;
        dropped.add(threadId);
        this.drop(threadId);
      }
    }, { immediate: true });

    watch(() => this.threads.activeThread.value?.id, (id) => {
      if (id) this.opened.value = [id, ...this.opened.value.filter((other) => other !== id)].slice(0, KEEP_UP + 1);
    }, { immediate: true });
    // Another thread is opened, a server is back, or a thread is reached elsewhere: at once, not at the next round
    watch(() => this.wanted().map((thread) => `${thread.id} ${thread.nodeId} ${this.connected(thread)}`).join(), () => this.keepUp(), { immediate: true });
    watch(() => this.servers.servers.value.filter(({ state }) => state === 'connected').map(({ id }) => id), (now, before) => {
      if (!now.some((id) => !before.includes(id))) return;
      this.fetched.clear();
      this.pumpAll();
    });
    let rounds = 0;
    setInterval(() => {
      this.keepUp();
      void this.fetchRecent();
      this.pumpAll(++rounds % OFFLINE_ROUNDS !== 0);
    }, RESUBSCRIBE_INTERVAL_MS);
    // Back online: the outbox goes now, not at the next round
    if (typeof window !== 'undefined') window.addEventListener('online', () => this.pumpAll());
    this.pumpAll();
  }

  /**
   * The conversation for a thread, oldest first, ending with any message still on its way. A message
   * with nothing new in it is the same object as before (see `Projection`)
   */
  public activePath(threadId: string): Message[] {
    const stream = this.watched(threadId);
    const shown = stream ? stream.projection.messages(stream.events, stream.live, stream.approvals) : [];
    const outgoing = this.outgoing(threadId);
    if (!outgoing.length) return shown;
    const messages = [...shown];
    for (const { id, parts, queuedAt, waiting } of outgoing) {
      messages.push({ id, threadId, parentId: messages.at(-1)?.id ?? null, role: 'user', parts, createdAt: queuedAt, ...(waiting ? { queued: true } : {}) });
    }
    return messages;
  }

  /** Whether a thread has a conversation that isn't here (yet): it was never open on this device, and its server hasn't said what's in it */
  public missing(threadId: string): boolean {
    const thread = this.threads.get(threadId);
    const stream = this.watched(threadId);
    return Boolean(thread && stream && !isDraft(thread) && !stream.events.length && !stream.synced);
  }

  /** A thread's stream, for showing: whatever asks is told when it changes, and what's kept of it here is read */
  private watched(threadId: string): Stream | undefined {
    if (!this.threads.get(threadId)) return undefined;
    const stream = this.stream(threadId);
    void stream.revision.value;
    if (!stream.loaded) void this.load(threadId);
    return stream;
  }

  /** A thread's messages on their way, as they show: one behind another that's waiting waits too */
  private outgoing(threadId: string): Outgoing[] {
    let waiting = false;
    return this.outbox.of(threadId).filter(({ refused }) => !refused).map((entry) => {
      waiting ||= Boolean(entry.waiting);
      return waiting ? { ...entry, waiting } : entry;
    });
  }

  /** What the agent is doing about the latest message, or null when it's done */
  public progress(threadId: string): Progress | null {
    const thread = this.threads.get(threadId);
    if (!thread) return null;
    const pending = this.outgoing(threadId).find(({ waiting }) => !waiting);
    const sentAt = pending?.sentAt ?? pending?.queuedAt ?? Date.now();
    const stream = this.watched(threadId);
    const activity = thread.meta?.activity ?? 'idle';
    if (!pending && activity === 'idle') return null;
    const upload = this.uploads.value[threadId];
    if (pending && upload) return { stage: 'uploading', since: sentAt, ...upload };

    // Until the node is reachable and has said anything, it's still being set up (a container starting, say)
    const heardFrom = Boolean(stream?.channel) || Boolean(stream?.events.length);
    if (pending && (isDraft(thread) || !heardFrom)) return { stage: 'setup', since: sentAt };

    const running = [...stream?.projection.turns(stream.events).values() ?? []].filter((turn) => !turn.ended).at(-1);
    const since = running ? running.startedAt + running.waitedMs : sentAt;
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
   * It's in the outbox from here until the thread has it, so nothing that happens on the way loses it
   */
  public async send(threadId: string, parts: MessagePart[], options: ComposerOptions): Promise<void> {
    if (!this.threads.get(threadId)) return;
    delete this.failures.value[threadId];
    const unsent = this.unsent.value[threadId];
    if (unsent) this.outbox.remove(threadId, unsent.id);

    const id = crypto.randomUUID();
    // Behind what's waiting already, in order
    const waiting = !navigator.onLine || this.outbox.of(threadId).some((entry) => entry.waiting);
    this.outbox.add(threadId, { id, parts, options: JSON.parse(JSON.stringify(options)) as ComposerOptions, queuedAt: Date.now(), ...(waiting ? { waiting } : {}) });
    if (parts.some(needsUpload)) {
      // Files to upload go to the server now: they can't wait in the outbox, which a reload empties of them
      if (waiting) return void this.refuse(threadId, id, 'failed', 'Attachments other than images go straight to the server: send this once it can be reached.');
    } else {
      try {
        this.outbox.change(threadId, id, { input: await Promise.all(parts.map(toInput)) });
      } catch (error) {
        return void this.refuse(threadId, id, 'failed', error instanceof Error ? error.message : 'Couldn’t send that.');
      }
      await this.outbox.keep(threadId, id);
    }
    await this.pump(threadId);
  }

  /** A file uploaded from this device to the thread's folder (`path`, as it went), if it's still here */
  public localCopy(threadId: string, path: string): string | undefined {
    return this.localCopies.get(`${threadId}:${path}`);
  }

  /** Drop a message from the outbox, handing back its parts (to edit them, say) */
  public unqueue(threadId: string, id: string): MessagePart[] {
    const parts = this.outbox.find(threadId, id)?.parts ?? [];
    this.outbox.remove(threadId, id);
    // What it was holding up may go
    void this.pump(threadId);
    return parts;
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

  /** `connected`: only what's for servers that are, or may be in a moment */
  private pumpAll(connected = false): void {
    for (const threadId of Object.keys(this.outbox.entries.value)) {
      const thread = this.threads.get(threadId);
      if (connected && thread && this.servers.get(thread.serverId)?.state === 'offline') continue;
      void this.pump(threadId);
    }
  }

  /** Send a thread's messages on their way, oldest first, as far as they go now. Never fails: what can't go stays */
  private pump(threadId: string): Promise<void> {
    const already = this.pumping.get(threadId);
    if (already) return already;
    const pumping = (async () => {
      // So it's among `pumping` before anything here can end it
      await Promise.resolve();
      try {
        for (let next = this.nextFor(threadId); next; next = this.nextFor(threadId)) {
          if (!(await this.deliver(threadId, next.id))) return;
        }
      } finally {
        this.pumping.delete(threadId);
      }
    })();
    this.pumping.set(threadId, pumping);
    return pumping;
  }

  /** The thread's message to send next, if it can go now */
  private nextFor(threadId: string): Outgoing | undefined {
    const thread = this.threads.get(threadId);
    if (!thread || !navigator.onLine) return undefined;
    const entries = this.outbox.of(threadId);
    const next = entries.find(({ accepted }) => !accepted);
    // One turned down holds up what's behind it until the user has decided. One still being read goes once it is
    if (!next || next.refused || (!next.input && !next.parts.some(needsUpload))) return undefined;
    const ahead = entries.slice(0, entries.indexOf(next));
    // The thread may still be on its way to existing. And from a node that doesn't keep ids, only one at a time can be told when it's back
    if (ahead.some(({ first }) => first) || (ahead.length > 0 && !this.takesOnce(thread))) return undefined;
    return next;
  }

  /**
   * Whether the node takes a message once however often it's sent, so that one whose answer was lost
   * can go again. Creating a thread that exists has always given it back; starting its container hasn't
   */
  private takesOnce(thread: Thread, draft = isDraft(thread)): boolean {
    if (!draft) return Boolean(thread.meta?.messageIds);
    const server = this.servers.get(thread.serverId);
    return Boolean(server && (!server.capabilities.includes('spawn') || server.info?.capabilities.includes('resend')));
  }

  /**
   * Send one message: create the thread with it, or steer or follow its turn. If the node can't be
   * reached, or its answer is lost, it stays to be sent again; anything else wrong with it, the user
   * decides. Whether the one behind it may go
   */
  private async deliver(threadId: string, id: string): Promise<boolean> {
    const thread = this.threads.get(threadId);
    let entry = this.outbox.find(threadId, id);
    if (!thread || !entry) return false;
    const wasUnsure = entry.unsure;
    try {
      await this.reachThread(thread);
      // Asked once: the server may list the thread at any moment from here
      const first = isDraft(thread);
      // It started the thread after all, and only the answer was lost
      if (entry.first && !first) {
        this.outbox.change(threadId, id, { accepted: true, waiting: false, unsure: false });
        return true;
      }
      // It may have been there all along; and how the thread is now decides whether this steers or follows
      if (!first) await this.catchUp(thread);
      if (entry.waiting && await this.outbox.goneElsewhere(threadId, id)) this.outbox.remove(threadId, id);
      const once = this.takesOnce(thread, first);
      entry = this.outbox.find(threadId, id);
      if (!entry) return true;
      if (entry.unsure && !once) return this.refuse(threadId, id, 'failed', 'The connection dropped while this was being sent, so it may not have arrived.');

      let { parts, input } = entry;
      if (!input) {
        parts = await this.upload(thread, parts);
        input = await Promise.all(parts.map(toInput));
        this.outbox.change(threadId, id, { parts, input });
        await this.outbox.keep(threadId, id);
      }
      // What the user left its pages in goes first, so the agent hears of it with this message
      if (!first) await this.flushPageStates(threadId);
      const ahead = this.outbox.of(threadId).some((other) => other.accepted);
      const sending = this.outbox.change(threadId, id, {
        waiting: false, unsure: true, afterSeq: this.streams.get(threadId)?.events.at(-1)?.seq ?? 0,
        ...(entry.waiting ? { sentAt: Date.now() } : {}), ...(first ? { first } : {}),
      });
      if (!sending) return true;
      // What a reload has to know: it can't just send it again
      if (first || !once) await this.outbox.keep(threadId, id);
      const result = first
        ? await this.create(thread, input, entry.options)
        : await this.sendTurn(thread, id, input, ahead || thread.meta?.activity !== 'idle' ? 'steer' : 'queue', entry.options);
      if (result && 'error' in result) return this.refuse(threadId, id, result.error);
      if (this.outbox.change(threadId, id, { accepted: true, unsure: false }) && (first || !once)) await this.outbox.keep(threadId, id);
      return true;
    } catch (error) {
      entry = this.outbox.find(threadId, id);
      // Back in the thread before the answer came
      if (!entry) return true;
      // The server may be there, but the thread's container isn't, and the message never reached it: it waits too
      const unreached = error instanceof Unreachable || (error instanceof RpcError && error.code === RpcError.UNREACHABLE);
      if (!unreached && !(error instanceof Unanswered)) return this.refuse(threadId, id, 'failed', error instanceof Error ? error.message : 'Couldn’t send that.');
      if (!entry.input) return this.refuse(threadId, id, 'failed', 'Couldn’t reach the server to upload the attachments.');
      this.outbox.change(threadId, id, { waiting: true, ...(unreached ? { unsure: wasUnsure } : {}) });
      return false;
    }
  }

  /** Leave a message for the user to resend, edit or discard */
  private refuse(threadId: string, id: string, refused: Refusal, failure?: string): false {
    this.outbox.change(threadId, id, { refused, waiting: false, unsure: false, accepted: false });
    void this.outbox.keep(threadId, id);
    if (failure) this.failures.value[threadId] = failure;
    return false;
  }

  /** Wait until the thread is here as its node has it: a moment at most, as a message can go without */
  private async catchUp(thread: Thread): Promise<void> {
    const stream = this.stream(thread.id);
    if (stream.synced) return;
    await this.subscribe(thread);
    await this.untilSynced(stream, CATCH_UP_TIMEOUT_MS);
    // It had its chance: what's behind this message doesn't wait as well
    if (stream.channel) stream.synced = true;
  }

  /** Wait for a stream that was just opened to be all here, this long at most. Whether it is */
  private async untilSynced(stream: Stream, ms: number): Promise<boolean> {
    if (!stream.channel || stream.synced) return stream.synced;
    let done = () => {};
    await withTimeout(new Promise<void>((resolve) => stream.onsynced.add(done = resolve)), ms).catch(() => {});
    stream.onsynced.delete(done);
    return stream.synced;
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
            ({ path } = await answer(rpc.call('fs.upload', { ...target, id, name, offset, base64: await base64Of(piece) })));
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

  /** Send an unsent message again, after whatever happened in the meantime */
  public async resend(threadId: string): Promise<void> {
    const unsent = this.unsent.value[threadId];
    if (!unsent) return;
    delete this.failures.value[threadId];
    this.outbox.change(threadId, unsent.id, { refused: undefined, sentAt: Date.now() });
    await this.outbox.keep(threadId, unsent.id);
    await this.pump(threadId);
  }

  /** Drop an unsent message, handing back its parts (to edit them, say) */
  public takeUnsent(threadId: string): MessagePart[] {
    const unsent = this.unsent.value[threadId];
    if (!unsent) return [];
    delete this.failures.value[threadId];
    return this.unqueue(threadId, unsent.id);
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
      const info = this.servers.get(server.id)?.info ?? await answer(rpc.call('peer.info'));
      if (!info.capabilities.includes('scratch')) throw new Error(`${server.name} runs a version from before threads without a folder: update it, or pick a folder.`);
    }
    if (server.capabilities.includes('spawn')) {
      const child = await answer(rpc.call('spawn.thread', request));
      this.threads.created(thread.id, child.node, draftMeta(thread, request, child.node));
    } else {
      this.threads.created(thread.id, server.id, await answer(rpc.call('thread.create', request)));
    }
  }

  /** Steer the running turn, or start the next. If the thread moved on meanwhile, it isn't taken, and the user decides what to do */
  private async sendTurn(thread: Thread, id: string, input: UserInput[], mode: 'steer' | 'queue', options: ComposerOptions) {
    const meta = thread.meta;
    if (options.selection && options.harness !== meta?.harness && !meta?.switchableHarnesses?.includes(options.harness)) {
      throw new Error('This thread’s node cannot switch to the selected harness.');
    }
    const selection = meta?.modelRevision && options.selection
      ? { ...options.selection, harness: options.harness }
      : undefined;
    const { node, via } = this.threads.route(thread);
    const rpc = await this.reach(node, via);
    // Not compacting is for a turn this starts: steering joins one whose say is had
    const compact = options.autoCompact === false && mode === 'queue' ? { autoCompact: false } : {};
    return answer(rpc.call('turn.send', { threadId: thread.id, turnId: id, input, basedOn: meta?.headSeq ?? 0, mode, ...(selection ? { selection } : {}), ...compact }));
  }

  /** Reach where the thread's next message goes: its node, or for one that hasn't started, its server */
  private async reachThread(thread: Thread): Promise<void> {
    if (!isDraft(thread)) {
      const { node, via } = this.threads.route(thread);
      await this.reach(node, via);
    } else if (this.servers.get(thread.serverId)) await this.reach(thread.serverId);
    // Picked when the message was written, but this device hasn't heard of it since it was opened
    else if (thread.serverId) throw new Unreachable('The server isn’t known yet');
  }

  /** The node's RPC client, or Unreachable when there's no getting to it now */
  private reach(node: string, via?: string): ReturnType<Connections['rpc']> {
    if (!navigator.onLine) return Promise.reject(new Unreachable('Offline'));
    let reaching = this.reaching.get(node);
    if (!reaching) {
      reaching = withTimeout(this.connections.rpc(node, via), REACH_TIMEOUT_MS)
        .catch((error: unknown) => {
          this.connections.drop(node);
          throw new Unreachable(error instanceof Error ? error.message : 'Unreachable');
        })
        .finally(() => this.reaching.delete(node));
      this.reaching.set(node, reaching);
    }
    return reaching;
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

  private connected(thread: Thread): boolean {
    return this.servers.get(thread.serverId)?.state === 'connected';
  }

  /**
   * The threads to follow as they go: those opened last, those a message is on its way to, and every
   * one on a server that doesn't say how its threads are doing, so the thread list still knows
   */
  private wanted(): Thread[] {
    return this.threads.threads.value.filter((thread) => {
      if (isDraft(thread)) return false;
      if (this.outbox.of(thread.id).length) return true;
      // An archived thread's server still has all of it, unless that's left to its container, which is suspended
      if (thread.archivedAt !== null) return this.opened.value[0] === thread.id && !this.threads.route(thread).via;
      return this.opened.value.includes(thread.id) || this.threads.quiet.value.has(thread.serverId);
    });
  }

  /** Follow the threads that want it, and no others */
  private keepUp(): void {
    const wanted = this.wanted();
    const ids = new Set(wanted.map(({ id }) => id));
    for (const [threadId, { channel }] of this.streams) if (channel && !ids.has(threadId) && threadId !== this.fetching) void this.letGo(threadId);
    // One that isn't connected is being dialed as it is (see Servers), as often as is reasonable
    for (const thread of wanted) if (this.connected(thread)) void this.subscribe(thread);
  }

  /** Stop following a thread, and take it out of memory: what it said is kept on this device, and read again once it's wanted */
  private async letGo(threadId: string): Promise<void> {
    const stream = this.streams.get(threadId);
    if (!stream) return;
    stream.channel?.close();
    this.closed(stream);
    clearTimeout(this.saveTimers.get(threadId));
    this.saveTimers.delete(threadId);
    await this.cache.save(threadId, stream.events);
    // Wanted again meanwhile
    if (stream.channel || stream.opening || this.streams.get(threadId) !== stream) return;
    this.streams.delete(threadId);
    this.changed(stream);
  }

  /**
   * Bring what recent threads have said since they were last here to this device, one at a time, the
   * latest first. Only once the agent is done, so a long turn comes once, compressed, and not as it goes
   */
  private async fetchRecent(): Promise<void> {
    if (this.fetching) return;
    try {
      for (let thread = await this.nextToFetch(); thread; thread = await this.nextToFetch()) {
        this.fetching = thread.id;
        await this.subscribe(thread);
        await this.untilSynced(this.stream(thread.id), FETCH_TIMEOUT_MS);
        if (!this.wanted().includes(thread)) await this.letGo(thread.id);
      }
    } finally {
      this.fetching = null;
    }
  }

  /** The thread to bring here next, once the open one is all here */
  private async nextToFetch(): Promise<Thread | undefined> {
    const open = this.threads.activeThread.value;
    if (open && !isDraft(open) && this.connected(open) && !this.streams.get(open.id)?.synced) return undefined;
    const followed = new Set(this.wanted());
    const candidates = this.threads.threads.value
      .filter((thread) => !isDraft(thread) && thread.archivedAt === null && !followed.has(thread) && this.connected(thread)
        && thread.meta!.activity === 'idle' && thread.updatedAt > Date.now() - RECENT_MS && this.fetched.get(thread.id) !== thread.meta!.headSeq)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    for (const thread of candidates) {
      const { headSeq } = thread.meta!;
      this.fetched.set(thread.id, headSeq);
      if (await this.cache.head(thread.id) < headSeq) return thread;
    }
    return undefined;
  }

  /**
   * Open the thread's events channel, picking up after the last event we hold. It's the server's: it
   * keeps its containers' threads, so this needs no container to be up, and wakes none
   */
  private subscribe(thread: Thread): Promise<void> {
    const stream = this.stream(thread.id);
    return stream.opening ??= this.open(thread, stream).finally(() => (stream.opening = null));
  }

  private async open(thread: Thread, stream: Stream): Promise<void> {
    const { node, via } = this.threads.route(thread);
    const route = `${node}/${via ?? ''}`;
    if (stream.channel) {
      if (stream.route === route) return;
      // Subscribed where the thread was reached before (its container, through a server that has since updated)
      stream.channel.close();
      this.closed(stream);
    }
    try {
      // Only what came after what's here already is asked for
      await this.load(thread.id);
      const channel = await this.connections.channel(node, eventsChannel(thread.id), via);
      stream.channel = channel;
      stream.route = route;
      const openedAt = Date.now();
      this.listen(thread.id, stream, channel);
      void channel.closed.then(() => {
        if (stream.channel !== channel) return;
        this.closed(stream);
        this.changed(stream);
        // Its server moved to a direct connection, say: carry on from here
        if (Date.now() - openedAt > REOPEN_AFTER_MS) setTimeout(() => this.keepUp(), REOPEN_MS);
      });
      await channel.send(JSON.stringify({ sinceSeq: stream.events.at(-1)?.seq ?? 0, ...(this.packed ? { batches: true } : {}) } satisfies Subscribe));
    } catch {
      // The node isn't reachable yet (a container may still be starting); the next round retries
    }
  }

  private closed(stream: Stream): void {
    stream.channel = null;
    stream.synced = false;
    for (const done of stream.onsynced) done();
  }

  /** Take what comes down a thread's channel, in order: unpacking a batch takes a moment, and what's behind it waits */
  private listen(threadId: string, stream: Stream, channel: Channel): void {
    let unpacking: Promise<void> | null = null;
    const take = (text: string) => {
      const message = JSON.parse(text) as StreamMessage | StreamMessage[];
      for (const each of Array.isArray(message) ? message : [message]) this.receive(threadId, stream, each);
    };
    channel.onmessage = (data) => {
      if (typeof data === 'string' && !unpacking) return take(data);
      const turn = (unpacking ?? Promise.resolve()).then(async () => {
        const text = typeof data === 'string' ? data : await unpack(data);
        // Closed, and perhaps open again: then all of this comes again
        if (stream.channel === channel) take(text);
      }).catch((error: unknown) => {
        if (stream.channel !== channel) return;
        console.warn('Couldn’t unpack part of a conversation, so it’s asked for as it is:', error);
        this.packed = false;
        channel.close();
      }).then(() => {
        if (unpacking === turn) unpacking = null;
      });
      unpacking = turn;
    };
  }

  private receive(threadId: string, stream: Stream, message: StreamMessage): void {
    // Dropped (the thread was deleted) while this was on its way
    if (this.streams.get(threadId) !== stream) return;
    this.changed(stream);
    switch (message.type) {
      case 'snapshot':
        stream.live = new Map(message.items.map((item) => [item.id, item]));
        this.threads.applyActivity(threadId, message.activity);
        stream.synced = true;
        for (const done of stream.onsynced) done();
        if (message.activity === 'idle') this.missed(threadId);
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
        if (message.type === 'item.completed') stream.live.delete(message.item.id);
        noteApproval(stream.approvals, message);
        this.threads.applyEvent(threadId, message);
        // The next may have been waiting for it
        if (this.settle(threadId, message)) void this.pump(threadId);
        // An older node forgets what waited for this turn if it was stopped, or the node was: what waited is either in the thread in a moment, or lost
        if (message.type === 'turn.completed' && !this.threads.get(threadId)?.meta?.messageIds && this.outbox.of(threadId).some(({ accepted }) => accepted)) {
          setTimeout(() => {
            if (this.threads.get(threadId)?.meta?.activity === 'idle') this.missed(threadId);
          }, SETTLE_MS + 100);
        }
    }
  }

  /**
   * Something in a stream changed: what shows it recomputes with the next frame, once, however much
   * came in by then. A reply streams in faster than it can be drawn, and drawing each piece fell behind
   */
  private changed(stream: Stream): void {
    if (this.changes) return void this.changes.add(stream);
    const changes = this.changes = new Set([stream]);
    nextFrame(() => {
      this.changes = null;
      for (const { revision } of changes) revision.value++;
      this.revision.value++;
    });
  }

  /** An event may be a message of ours, back from the node in its place in the thread: it's on its way no more. Whether it was */
  private settle(threadId: string, event: Envelope): boolean {
    const entries = this.outbox.of(threadId);
    if (!entries.length) return false;
    const ids = this.threads.get(threadId)?.meta?.messageIds;
    // One turned down isn't there, unless it started the thread: then the thread wouldn't be either
    const went = (entry: Outgoing) => entry.afterSeq !== undefined && event.seq > entry.afterSeq && (entry.first || !entry.refused);
    if (!('item' in event) || event.item.kind !== 'user_message') return false;
    const { id, content } = event.item;
    // Without ids, the first message since it went is it; while it isn't known to have arrived, only one that says the same
    const back = entries.find((entry) => entry.id === id)
      ?? entries.find((entry) => went(entry) && (entry.first || (!ids && (!entry.unsure || JSON.stringify(entry.input) === JSON.stringify(content)))));
    if (!back) return false;
    if (back.refused) delete this.failures.value[threadId];
    this.outbox.remove(threadId, back.id);
    return true;
  }

  /**
   * The node has nothing under way in a thread that's caught up here, so a message it took that isn't in
   * the thread was lost with the node (its container, say). It's sent again: a node that has it after all
   * only says so. From one that would take it twice, the user decides, unless it only just went
   */
  private missed(threadId: string): void {
    const once = Boolean(this.threads.get(threadId)?.meta?.messageIds);
    for (const { id, accepted, first, sentAt, queuedAt } of this.outbox.of(threadId)) {
      if (!accepted || first) continue;
      if (once) this.outbox.change(threadId, id, { accepted: false });
      else if (Date.now() - (sentAt ?? queuedAt) > SETTLE_MS) this.refuse(threadId, id, 'failed', 'The server took this, but the agent never got it.');
    }
    void this.pump(threadId);
  }

  /**
   * Every finished turn this device has seen, with what it used. Worked out from the events each
   * thread's stream left here: for the Usage page, for a server that can't say itself (`usage.turns`).
   * `of`: which servers' are wanted. Reads those threads from this device, so they may come a moment later
   */
  public usageRecords(of: (serverId: string) => boolean = () => true): UsageRecord[] {
    void this.revision.value;
    const records: UsageRecord[] = [];
    for (const thread of this.threads.threads.value) {
      if (isDraft(thread) || !of(thread.serverId)) continue;
      const stream = this.stream(thread.id);
      if (!stream.loaded) void this.load(thread.id);
      const turns = turnUsage(stream.events, { title: thread.name, harness: thread.meta?.harness, model: thread.meta?.model });
      for (const turn of turns) records.push({ ...turn, serverId: thread.serverId });
    }
    return records.sort((a, b) => a.at - b.at);
  }

  /** Everything this device holds of a thread, as plain data: for transcripts (see Dev) */
  public snapshot(threadId: string) {
    const stream = this.streams.get(threadId);
    return {
      connected: Boolean(stream?.channel),
      events: stream?.events ?? [],
      live: [...stream?.live.values() ?? []],
      approvals: Object.fromEntries(stream?.approvals ?? []),
      outbox: this.outbox.of(threadId),
      failure: this.failures.value[threadId] ?? null,
      progress: this.progress(threadId),
      messages: this.activePath(threadId),
    };
  }

  /** Read what this device has kept of a thread, once: before its server is asked for the rest. Never fails: the server has it all */
  private load(threadId: string): Promise<void> {
    const stream = this.stream(threadId);
    return stream.loading ??= (async () => {
      try {
        stream.events = await this.cache.load(threadId);
      } catch (error) {
        console.warn(`Couldn’t read thread ${threadId} from this device:`, error);
      }
      // What the agent was waiting on is among them, and won't be sent again: only what came after is
      for (const event of stream.events) noteApproval(stream.approvals, event);
      stream.loaded = true;
      this.changed(stream);
    })();
  }

  /** Write a thread's new events to this device, soon */
  private save(threadId: string, stream: Stream): void {
    if (this.saveTimers.has(threadId)) return;
    this.saveTimers.set(threadId, setTimeout(() => {
      this.saveTimers.delete(threadId);
      void this.cache.save(threadId, stream.events);
    }, SAVE_DELAY_MS));
  }

  /**
   * Forget what this device keeps of old conversations (`Threads.isOld`), but for those in memory or with
   * a message still to be sent. Their servers have them, and are asked again once one is opened. Says how many went
   */
  public async clearOld(): Promise<number> {
    const old = [...await this.cache.threads()].filter((id) => this.threads.isOld(id) && !this.streams.has(id) && !this.outbox.of(id).length);
    await Promise.all(old.map((id) => this.cache.delete(id)));
    return old.length;
  }

  /** Forget a deleted thread: its stream, its cached events, and anything waiting to be sent to it */
  private drop(threadId: string): void {
    const stream = this.streams.get(threadId);
    stream?.channel?.close();
    this.streams.delete(threadId);
    clearTimeout(this.saveTimers.get(threadId));
    this.saveTimers.delete(threadId);
    void this.cache.delete(threadId);
    delete this.failures.value[threadId];
    this.outbox.drop(threadId);
    if (stream) this.changed(stream);
  }

  private stream(threadId: string): Stream {
    let stream = this.streams.get(threadId);
    if (!stream) {
      stream = {
        events: [], loaded: false, loading: null, live: new Map(), approvals: new Map(), channel: null, route: null, opening: null, synced: false, onsynced: new Set(),
        projection: new Projection(threadId), revision: ref(0),
      };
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

/** What a freshly spawned thread looks like until its container reports in */
function draftMeta(thread: Thread, request: NewThread, node: string) {
  const now = Date.now();
  return {
    id: thread.id, title: thread.name, cwd: request.cwd, ...(request.scratch ? { scratch: true } : {}), harness: request.harness, model: request.model, effort: request.effort,
    approval: request.approval, node, createdAt: now, updatedAt: now, headSeq: 0, activity: 'starting' as const,
    preview: 'Starting environment…', archived: false,
  };
}
