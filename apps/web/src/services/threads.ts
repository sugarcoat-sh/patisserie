import { BaseStorage } from "@/utils/base-storage";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { briefly, RpcError, summarize, THREADS_CHANNEL, THREADS_SINCE_CHANNEL, type Activity, type DeletedThread, type Envelope, type Pubkey, type ThreadMeta, type ThreadsMessage, type ThreadsNews, type ThreadsSince } from "@patisserie/core";

import { keepSaved } from "@/lib/keep-saved";
import { threadStatus } from "@/lib/thread-projection";
import { canUnpack, unpack } from "@/lib/unpack";
import type { Connections } from "./connections";
import type { Server, Servers } from "./servers";

/**
 * The agent's own state for a thread:
 * attention: Requires the user (approval, question)
 * running: Agent is working, or its turn is over but it left something running that will wake it (a background command, a monitor, a subagent)
 * done: Completed
 * idle: Not started
 * error: The agent's run failed
 * Whether the thread's server is reachable comes from the Servers service, not from here.
 */
export type ThreadStatus = 'attention' | 'running' | 'done' | 'idle' | 'error';

export type Thread = {
  id: string;
  name: string;
  description: string;
  status: ThreadStatus;
  /** The server the thread belongs to, for grouping and status (see Servers service) */
  serverId: string;
  /** Where the thread actually runs: the server itself, or a container it spawned */
  nodeId: string;
  /** Working directory on that server, e.g. /home/me/code/patisserie. Empty with `scratch` */
  folder: string;
  /**
   * No folder of the user's: the thread works in an empty one of its own (see NewThread's
   * `scratch`), to answer questions or work through the nodes it's linked to
   */
  scratch?: boolean;
  /** Epoch ms of the last activity */
  updatedAt: number;
  /** Epoch ms the user last opened the thread, null if never */
  seenAt: number | null;
  /** Epoch ms the thread was archived, null if it's live */
  archivedAt: number | null;
  /**
   * Archived (true) or unarchived (false) here, and not yet taken by its node: until it is, what the
   * node reports doesn't undo it, and it's asked again (after a reload, too)
   */
  archiving?: boolean;
  /** What the node last told us. Null while the thread is a draft that no node has yet */
  meta: ThreadMeta | null;
}

/** Drafts and summaries from older nodes only have the last activity time for sorting */
export const threadSortTime = (thread: Thread): number =>
  thread.meta?.lastUserMessageAt ?? thread.updatedAt;

/** Activity the user hasn't looked at yet (e.g. completed while they were elsewhere) */
export const isUnseen = (thread: Thread): boolean =>
  thread.seenAt === null || thread.seenAt < thread.updatedAt;

export const isDraft = (thread: Thread): boolean => thread.meta === null;

/**
 * Where a thread is reached: `node`, through `via` when given. That's its server, which answers for
 * the threads in its containers too (the `children` capability), so the app never talks to a container.
 * A server from before that passes the app through to the container instead
 */
export type Route = { node: Pubkey; via?: Pubkey };

/**
 * A thread deleted, here or on another device: kept (for good, it's small) so nothing a server or a
 * cache says brings it back. `pending`: deleted here, and its server hasn't taken it yet
 */
export type Deletion = { serverId: string; nodeId: string; deletedAt: number; pending?: boolean };

export type ThreadsDeps = {
  storage: BaseStorage;
  servers: Servers;
  connections: Connections;
}

/**
 * Threads across every server, cached here so they still show while a server is unreachable.
 * Servers are the source of truth: each reports every thread under it (its own, and its containers',
 * which it keeps, archives included, whether or not the container is up), and this follows that,
 * plus what only this device knows (which thread is open, what has been seen).
 */
/** A server's `threads` channel closed while the server stayed connected: open it again after this */
const REFOLLOW_DELAY_MS = 2_000;
/** An archive (or unarchive) the node hasn't taken is asked again after this, doubling to the most */
const ARCHIVE_RETRY_FIRST_MS = 2_000;
const ARCHIVE_RETRY_MAX_MS = 60_000;
/** Where deletions are kept */
const DELETED_KEY = 'deleted-threads';
/** Where servers that can say what has changed since are kept */
const SINCE_KEY = 'since-servers';
/** A thread not used for this long is old (`isOld`) */
const OLD_MS = 30 * 24 * 60 * 60_000;
/** JSON-RPC's unknown method: a server from before deleting threads */
const METHOD_NOT_FOUND = -32601;

export class Threads {
  public readonly storage: BaseStorage;
  public readonly servers: Servers;
  public readonly connections: Connections;

  public threads: Ref<Thread[]> = ref([]);
  public activeThreadId: Ref<string | null> = ref(null);
  /** Threads deleted, by id: never shown again (see `Deletion`) */
  public deleted: Ref<Record<string, Deletion>> = ref({});

  /** Servers whose `threads` channel is open (or opening) */
  private readonly following = new Set<string>();
  /** Servers from before the `threads` channel: how their threads are doing is only heard from each thread's own stream */
  public readonly quiet: Ref<Set<string>> = ref(new Set());
  /** Servers that can say only what has changed since (the `threads-since` capability), and how far we got with each */
  private readonly sinceServers = new Set<string>();
  private readonly cursors = new Map<string, string>();
  /** Threads whose archive (or unarchive) is on its way to their node */
  private readonly archiveSending = new Set<string>();
  /** Threads whose deletion is on its way to their server */
  private readonly deleteSending = new Set<string>();

  private readonly byId: ComputedRef<Map<string, Thread>> = computed(() => new Map(this.threads.value.map((thread) => [thread.id, thread])));

  /**
   * Threads another thread's agent started (`meshd spawn-thread`) whose parent this app has: they're
   * reached from their parent's agents card, not listed beside it. One whose parent is gone (deleted,
   * or on a server this app doesn't follow) is listed, so it isn't lost
   */
  public subThreadIds: ComputedRef<Set<string>> = computed(() => {
    const ids = new Set(this.threads.value.map((thread) => thread.id));
    return new Set(this.threads.value
      .filter((thread) => thread.meta?.parent && ids.has(thread.meta.parent.threadId))
      .map((thread) => thread.id));
  });

  /** Threads with a thread under them (one their agent started, or one that one started) waiting for the user */
  public waitingBelow: ComputedRef<Set<string>> = computed(() => this.above('attention'));

  /** Threads with a thread under them still running: their agent may yet hear from it */
  public runningBelow: ComputedRef<Set<string>> = computed(() => this.above('running'));

  /** What a thread's sub-threads add to how it shows: one waiting for the user before one running */
  public below(threadId: string): 'attention' | 'running' | undefined {
    if (this.waitingBelow.value.has(threadId)) return 'attention';
    if (this.runningBelow.value.has(threadId)) return 'running';
    return undefined;
  }

  /** Live (not archived) threads, most recent user message first, without sub-threads */
  public sortedThreads: ComputedRef<Thread[]> = computed(() =>
    this.threads.value
      .filter((thread) => thread.archivedAt === null && !this.subThreadIds.value.has(thread.id))
      .sort((a, b) => threadSortTime(b) - threadSortTime(a)),
  );

  /** Archived threads, most recently archived first, without sub-threads */
  public archivedThreads: ComputedRef<Thread[]> = computed(() =>
    this.threads.value
      .filter((thread) => thread.archivedAt !== null && !this.subThreadIds.value.has(thread.id))
      .sort((a, b) => b.archivedAt! - a.archivedAt!),
  );

  public activeThread: ComputedRef<Thread | null> = computed(() =>
    this.threads.value.find((thread) => thread.id === this.activeThreadId.value) ?? null,
  );

  public constructor(deps: ThreadsDeps) {
    this.storage = deps.storage;
    this.servers = deps.servers;
    this.connections = deps.connections;
  }

  static async from(deps: ThreadsDeps): Promise<Threads> {
    const threads = new Threads(deps);
    await threads.start();

    return threads;
  }

  public async start(): Promise<void> {
    this.deleted.value = (await this.storage.get(DELETED_KEY)) ?? {};
    for (const id of (await this.storage.get(SINCE_KEY)) ?? []) this.sinceServers.add(id);
    this.threads.value = ((await this.storage.get('threads')) ?? []).filter((thread: Thread) => !this.deleted.value[thread.id]);

    // Restore the last open thread, if it still exists
    const activeThreadId = await this.storage.get('activeThreadId');
    const exists = this.threads.value.some((thread) => thread.id === activeThreadId);
    this.activeThreadId.value = exists ? activeThreadId : this.sortedThreads.value[0]?.id ?? null;
    if (this.activeThreadId.value) this.markSeen(this.activeThreadId.value);

    watch(this.activeThreadId, (value) => this.storage.set('activeThreadId', value));
    keepSaved(() => void this.storage.set('threads', this.threads.value));
    watch(this.deleted, (value) => this.storage.set(DELETED_KEY, JSON.parse(JSON.stringify(value))), { deep: true });

    // Archived or unarchived before a reload, and not yet taken by the node: ask again
    for (const thread of this.threads.value) if (thread.archiving !== undefined) void this.sendArchive(thread.id);
    // Deleted before a reload, and not yet taken by the server: ask again
    for (const [threadId, deletion] of Object.entries(this.deleted.value)) if (deletion.pending) void this.sendDelete(threadId);

    // Follow each server's thread list while connected: it sends them all, then each change
    watch(
      () => this.servers.workspaces.value.filter((server) => server.state === 'connected').map((server) => server.id).join(),
      () => this.servers.workspaces.value.filter((server) => server.state === 'connected').forEach((server) => void this.follow(server)),
      { immediate: true },
    );
  }

  public get(threadId: string): Thread | undefined {
    return this.byId.value.get(threadId);
  }

  /** Where to reach a thread: its server (see `Route`) */
  public route(thread: Thread): Route {
    if (thread.nodeId === thread.serverId) return { node: thread.serverId };
    // Until the server has said what it can, it's taken to answer for its containers
    const capabilities = this.servers.get(thread.serverId)?.info?.capabilities;
    if (capabilities && !capabilities.includes('children')) return { node: thread.nodeId, via: thread.serverId };
    return { node: thread.serverId };
  }

  /** Whether it can go from this device until it's next opened: archived, not used for a month, or not on any server's list */
  public isOld(threadId: string): boolean {
    if (threadId === this.activeThreadId.value) return false;
    const thread = this.get(threadId);
    return !thread || thread.archivedAt !== null || thread.updatedAt < Date.now() - OLD_MS;
  }

  public select(threadId: string): void {
    this.activeThreadId.value = threadId;
    this.markSeen(threadId);
  }

  public markSeen(threadId: string): void {
    const thread = this.get(threadId);
    if (thread) thread.seenAt = Date.now();
  }

  /** Start a thread locally. It exists only here until its first message creates it on a server */
  public newDraft(where: { serverId?: string; folder?: string; scratch?: boolean } = {}): Thread {
    const server = (where.serverId ? this.servers.get(where.serverId) : undefined)
      ?? this.servers.workspaces.value.find((candidate) => candidate.state === 'connected')
      ?? this.servers.workspaces.value[0];
    const thread: Thread = {
      id: crypto.randomUUID(),
      name: 'New thread',
      description: '',
      status: 'idle',
      serverId: server?.id ?? where.serverId ?? '',
      nodeId: server?.id ?? where.serverId ?? '',
      folder: where.scratch ? '' : where.folder ?? server?.info?.workspace ?? '',
      ...(where.scratch ? { scratch: true } : {}),
      updatedAt: Date.now(),
      seenAt: Date.now(),
      archivedAt: null,
      meta: null,
    };
    this.threads.value.push(thread);
    this.select(thread.id);
    return thread;
  }

  /** The draft now exists on a node */
  public created(threadId: string, nodeId: Pubkey, meta: ThreadMeta): void {
    const thread = this.get(threadId);
    if (this.deleted.value[threadId]) return;
    if (!thread) return;
    thread.nodeId = nodeId;
    this.apply(thread, meta);
  }

  /** A durable event from the thread's stream */
  public applyEvent(threadId: string, event: Envelope): void {
    const thread = this.get(threadId);
    // Replayed events the node's summary already includes change nothing
    if (thread?.meta && event.seq > thread.meta.headSeq) this.apply(thread, summarize(thread.meta, event));
  }

  /** Live activity from the thread's stream */
  public applyActivity(threadId: string, activity: Activity): void {
    const thread = this.get(threadId);
    if (thread?.meta && thread.meta.activity !== activity) this.apply(thread, { ...thread.meta, activity });
  }

  /** Run a draft on a different server */
  public setServer(threadId: string, serverId: string): void {
    const thread = this.get(threadId);
    if (!thread || !isDraft(thread)) return;
    thread.serverId = serverId;
    thread.nodeId = serverId;
    if (!thread.scratch) thread.folder = this.servers.get(serverId)?.info?.workspace ?? thread.folder;
  }

  /** Where a draft works: a folder, or (null) none of the user's */
  public setFolder(threadId: string, folder: string | null): void {
    const thread = this.get(threadId);
    if (!thread || !isDraft(thread)) return;
    thread.folder = folder ?? '';
    if (folder === null) thread.scratch = true;
    else delete thread.scratch;
  }

  /** Archive a thread, and the threads its agent started with it (their containers are suspended too) */
  public archive(threadId: string): void {
    const thread = this.get(threadId);
    if (!thread) return;

    this.setArchived(thread, true);
    for (const sub of this.subThreadsOf(threadId)) {
      if (sub.archivedAt === null) this.setArchived(sub, true);
    }
  }

  /** Unarchive a thread, and the threads its agent started with it */
  public unarchive(threadId: string): void {
    const thread = this.get(threadId);
    if (!thread) return;

    this.setArchived(thread, false);
    for (const sub of this.subThreadsOf(threadId)) {
      if (sub.archivedAt !== null) this.setArchived(sub, false);
    }
  }

  /** Every thread above one (not archived) with this status: its parent, that one's parent, and on up */
  private above(status: ThreadStatus): Set<string> {
    const found = new Set<string>();
    for (const thread of this.threads.value) {
      if (thread.status !== status || thread.archivedAt !== null) continue;
      for (let parent = thread.meta?.parent?.threadId; parent && !found.has(parent); parent = this.get(parent)?.meta?.parent?.threadId) {
        found.add(parent);
      }
    }
    return found;
  }

  private setArchived(thread: Thread, archived: boolean): void {
    thread.archivedAt = archived ? Date.now() : null;
    if (archived) this.moveOffIfActive(thread.id);
    if (!isDraft(thread)) {
      thread.archiving = archived;
      void this.sendArchive(thread.id);
    }
  }

  /**
   * The threads this one's agent started, and the ones they started, as far as this app has them:
   * they go where their parent goes (archived, unarchived, deleted)
   */
  public subThreadsOf(threadId: string): Thread[] {
    const found: Thread[] = [];
    const seen = new Set([threadId]);
    const visit = (id: string) => {
      for (const child of this.get(id)?.meta?.children ?? []) {
        if (seen.has(child.threadId)) continue;
        seen.add(child.threadId);
        const sub = this.get(child.threadId);
        if (!sub) continue;
        found.push(sub);
        visit(sub.id);
      }
    };
    visit(threadId);
    return found;
  }

  /**
   * Compact the thread's conversation now, in a turn of its own: only while it's idle, and only when
   * its `compaction` says it can be. Rejects with why it couldn't
   */
  public async compact(threadId: string): Promise<void> {
    const thread = this.get(threadId);
    if (!thread?.meta) return;
    const { node, via } = this.route(thread);
    await (await this.connections.rpc(node, via)).call('thread.compact', { threadId });
  }

  /**
   * Whether the thread is compacted while idle, before its prompt cache expires: `on`, `off`, or not
   * this time (`skip`, which calls off what's planned)
   */
  public async setIdleCompaction(threadId: string, choice: 'on' | 'off' | 'skip'): Promise<void> {
    const thread = this.get(threadId);
    if (!thread?.meta) return;
    const { node, via } = this.route(thread);
    this.apply(thread, await (await this.connections.rpc(node, via)).call('thread.update', { threadId, idleCompaction: choice }));
  }

  /**
   * Tell the thread's server it's archived (or not), until it has taken it: one out of reach now is
   * asked again, with longer waits between. One that says it can't (it doesn't know the thread, say)
   * isn't asked again, and the thread stays as the user left it here. The server keeps it for every
   * device, and passes it on to the thread's container whenever that's up
   */
  private async sendArchive(threadId: string): Promise<void> {
    if (this.archiveSending.has(threadId)) return;
    this.archiveSending.add(threadId);
    try {
      let wait = ARCHIVE_RETRY_FIRST_MS;
      for (;;) {
        const thread = this.get(threadId);
        const archived = thread?.archiving;
        if (!thread || archived === undefined) return;
        try {
          const { node, via } = this.route(thread);
          const rpc = await this.connections.rpc(node, via);
          const meta = await rpc.call('thread.update', { threadId, archived });
          // Changed again meanwhile: that goes next
          if (thread.archiving !== archived) continue;
          thread.archiving = undefined;
          this.apply(thread, meta);
          return;
        } catch (error) {
          // Out of reach for now (a container that couldn't be woken, say) is asked again like any other
          if (error instanceof RpcError && error.code !== RpcError.UNREACHABLE) {
            console.warn(`Couldn’t ${archived ? 'archive' : 'unarchive'} thread ${threadId} on its node: ${error.message}`);
            if (thread.archiving === archived) thread.archiving = undefined;
            return;
          }
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
        wait = Math.min(wait * 2, ARCHIVE_RETRY_MAX_MS);
      }
    } finally {
      this.archiveSending.delete(threadId);
    }
  }

  /**
   * Delete a thread for good, on every device: gone here now, and its server is told (asked again
   * until it has taken it, after a reload too). The server drops its history, removes its container
   * if it has one, and tells every other device. A draft only ever existed here. The threads its
   * agent started go with it: they're only reached from it
   */
  public remove(threadId: string): void {
    const thread = this.get(threadId);
    const gone = [...(thread ? [thread] : []), ...this.subThreadsOf(threadId)];
    const ids = new Set([threadId, ...gone.map((entry) => entry.id)]);
    this.threads.value = this.threads.value.filter((candidate) => !ids.has(candidate.id));
    for (const id of ids) this.moveOffIfActive(id);
    for (const entry of gone) {
      if (isDraft(entry)) continue;
      this.deleted.value[entry.id] = { serverId: entry.serverId, nodeId: entry.nodeId, deletedAt: Date.now(), pending: true };
      void this.sendDelete(entry.id);
    }
  }

  /**
   * Tell a deleted thread's server, until it has taken it: one out of reach now is asked again, with
   * longer waits between. A server from before deleting threads can only remove a container: the
   * thread stays deleted here, whatever it says
   */
  private async sendDelete(threadId: string): Promise<void> {
    if (this.deleteSending.has(threadId)) return;
    this.deleteSending.add(threadId);
    try {
      let wait = ARCHIVE_RETRY_FIRST_MS;
      for (;;) {
        const deletion = this.deleted.value[threadId];
        if (!deletion?.pending) return;
        try {
          const rpc = await this.connections.rpc(deletion.serverId);
          try {
            await rpc.call('thread.delete', { threadId });
          } catch (error) {
            if (!(error instanceof RpcError) || error.code === RpcError.UNREACHABLE) throw error;
            if (error.code === METHOD_NOT_FOUND && deletion.nodeId !== deletion.serverId) {
              await rpc.call('spawn.stop', { node: deletion.nodeId }).catch(() => {});
            } else if (error.code !== METHOD_NOT_FOUND) {
              console.warn(`Couldn’t delete thread ${threadId} on its server: ${error.message}`);
            }
          }
          deletion.pending = undefined;
          return;
        } catch {
          // Not reachable: try again in a while
        }
        await new Promise((resolve) => setTimeout(resolve, wait));
        wait = Math.min(wait * 2, ARCHIVE_RETRY_MAX_MS);
      }
    } finally {
      this.deleteSending.delete(threadId);
    }
  }

  /** Threads a server says were deleted (on another device, say): gone here too */
  private forgetDeleted(serverId: string, nodeId: string, deleted: DeletedThread[]): void {
    const ids = new Set(deleted.map((entry) => entry.id));
    for (const { id, deletedAt } of deleted) {
      // Taken, if it was deleted here
      if (this.deleted.value[id]) this.deleted.value[id]!.pending = undefined;
      else this.deleted.value[id] = { serverId, nodeId, deletedAt };
    }
    if (!this.threads.value.some((thread) => ids.has(thread.id))) return;
    this.threads.value = this.threads.value.filter((thread) => !ids.has(thread.id));
    if (this.activeThreadId.value && ids.has(this.activeThreadId.value)) this.moveOffIfActive(this.activeThreadId.value);
  }

  /**
   * The server's `threads` channel: every thread under it (its own, and its containers'), then each
   * change as it happens. When the channel closes, the next connection opens it again and starts over
   */
  private async follow(server: Server): Promise<void> {
    if (this.following.has(server.id)) return;
    this.following.add(server.id);
    let heard = false;
    let failed = false;
    const take = (message: ThreadsMessage) => {
      if (!heard) this.quiet.value.delete(server.id);
      heard = true;
      if (message.type === 'threads' && message.deleted?.length) this.forgetDeleted(server.id, message.node, message.deleted);
      this.merge(server.id, message.node, message.type === 'threads' ? message.threads : [message.meta], message.folder);
    };
    try {
      if (this.tellsChanges(server) && await this.followSince(server, take)) heard = true;
      // It closed because the connection did: its next one is soon enough
      else if (this.servers.get(server.id)?.state !== 'connected') failed = true;
      else {
        const channel = await this.connections.channel(server.id, THREADS_CHANNEL);
        channel.onmessage = (data) => take(JSON.parse(String(data)) as ThreadsMessage);
        await channel.closed;
      }
      // Closed without a word: a server from before the channel existed, so ask instead
      if (!heard && !failed) {
        await this.list(server);
        this.quiet.value.add(server.id);
      }
    } catch {
      // Unreachable for now; the cached threads stay
      failed = true;
    } finally {
      this.following.delete(server.id);
    }
    // Still connected (the channel alone closed, or didn't open): follow it again, after a moment.
    // Otherwise the server's next connection does
    if ((heard || failed) && this.servers.get(server.id)?.state === 'connected') setTimeout(() => void this.follow(server), REFOLLOW_DELAY_MS);
  }

  /** Whether a server can say only what has changed since. Before it has said so itself, as it did the last time */
  private tellsChanges(server: Server): boolean {
    const known = server.info?.capabilities.includes('threads-since');
    if (known !== undefined && known !== this.sinceServers.has(server.id)) {
      if (known) this.sinceServers.add(server.id);
      else this.sinceServers.delete(server.id);
      void this.storage.set(SINCE_KEY, [...this.sinceServers]);
    }
    return canUnpack && this.sinceServers.has(server.id);
  }

  /** The same as the `threads` channel, from where it was left. False when the server closed it without a word */
  private async followSince(server: Server, take: (message: ThreadsMessage) => void): Promise<boolean> {
    const channel = await this.connections.channel(server.id, THREADS_SINCE_CHANNEL);
    let heard = false;
    // In order: unpacking takes a moment
    let taken = Promise.resolve();
    channel.onmessage = (data) => {
      heard = true;
      taken = taken.then(async () => {
        const { messages, cursor } = JSON.parse(typeof data === 'string' ? data : await unpack(data)) as ThreadsNews;
        for (const message of messages) take(message);
        if (cursor) this.cursors.set(server.id, cursor);
      }).catch((error: unknown) => {
        // Something was missed: from the start, next time
        console.warn('Couldn’t read a server’s threads:', error);
        this.cursors.delete(server.id);
        channel.close();
      });
    };
    const cursor = this.cursors.get(server.id);
    await channel.send(JSON.stringify({ ...(cursor ? { cursor } : {}) } satisfies ThreadsSince)).catch(() => {});
    await channel.closed;
    await taken;
    return heard;
  }

  /** For servers without the `threads` channel: list what a server hosts, and its containers' */
  private async list(server: Server): Promise<void> {
    const rpc = await this.connections.rpc(server.id);
    this.merge(server.id, server.id, await rpc.call('thread.list', {}));
    if (!server.capabilities.includes('spawn')) return;
    for (const child of await rpc.call('spawn.list')) {
      if (child.state === 'exited') continue;
      void this.connections.rpc(child.node, server.id)
        .then((childRpc) => childRpc.call('thread.list', {}))
        .then((metas) => this.merge(server.id, child.node, metas, child.folder))
        .catch(() => {});
    }
  }

  /** `folder`: for a server's container, the server's folder it works in (its threads' cwd is /workspace) */
  private merge(serverId: string, nodeId: string, metas: ThreadMeta[], folder?: string): void {
    const added: Thread[] = [];
    for (const meta of metas) {
      // Deleted: whatever says otherwise is out of date
      if (this.deleted.value[meta.id]) continue;
      const thread = this.get(meta.id);
      if (thread) {
        // Where the node says it runs wins: a draft sent to a server that starts containers is put in
        // one, which the app only learns from the reply. Reloaded before that, it still points at the server
        thread.serverId = serverId;
        thread.nodeId = nodeId;
        if (folder) thread.folder = folder;
        this.apply(thread, meta);
        continue;
      }
      added.push(this.apply({
        id: meta.id, serverId, nodeId, folder: folder ?? '', seenAt: null, archivedAt: null,
        name: '', description: '', status: 'idle', updatedAt: 0, meta: null,
      }, meta));
    }
    if (added.length) this.threads.value.push(...added);
  }

  /** Take what a node reports. If the user is looking at the thread, new activity counts as seen */
  private apply(thread: Thread, reported: ThreadMeta): Thread {
    // Cut here too: a server from before that sends the whole of the last reply, and so does what the thread's stream adds up to
    const meta = briefly(reported);
    // Older than what we have (news that was overtaken on its way): it changes nothing
    if (thread.meta && meta.headSeq < thread.meta.headSeq) return thread;
    // Archived or unarchived here: that stands until the node has taken it
    const archived = thread.archiving ?? meta.archived;
    // Kept once known: a container from before scratch threads doesn't say so itself
    const scratch = thread.scratch || meta.scratch === true;
    Object.assign(thread, {
      meta,
      name: meta.title,
      description: meta.preview || describe(meta.activity),
      status: threadStatus(meta),
      // On the server itself, where it works is the folder. In a container it works in /workspace, so
      // the folder is the server's, as the server said or as the thread was started with. A scratch
      // thread's is its own, no folder of the user's
      folder: scratch ? '' : thread.nodeId === thread.serverId ? meta.cwd : thread.folder || meta.cwd,
      ...(scratch ? { scratch: true } : {}),
      updatedAt: meta.updatedAt,
      archivedAt: archived ? (thread.archivedAt ?? meta.updatedAt) : null,
    });
    if (this.activeThreadId.value === thread.id) thread.seenAt = Date.now();
    return thread;
  }

  /** Keep a live thread open if the active one was archived or removed */
  private moveOffIfActive(threadId: string): void {
    if (this.activeThreadId.value !== threadId) return;
    const next = this.sortedThreads.value[0]?.id ?? null;
    this.activeThreadId.value = next;
    if (next) this.markSeen(next);
  }
}

const describe = (activity: Activity): string => ({
  idle: '', starting: 'Starting…', requesting: 'Sending request…', thinking: 'Thinking…', running_tool: 'Running a tool…', awaiting_approval: 'Waiting for you',
})[activity];
