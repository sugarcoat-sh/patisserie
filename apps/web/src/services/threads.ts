import { BaseStorage } from "@/utils/base-storage";
import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import { summarize, type Activity, type Envelope, type Pubkey, type ThreadMeta } from "@agint/core";

import { threadStatus } from "@/lib/thread-projection";
import type { Connections } from "./connections";
import type { Server, Servers } from "./servers";

/**
 * The agent's own state for a thread:
 * attention: Requires the user (approval, question)
 * running: Agent is working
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
  /** Working directory on that server, e.g. /home/me/code/agint */
  folder: string;
  /** Epoch ms of the last activity */
  updatedAt: number;
  /** Epoch ms the user last opened the thread, null if never */
  seenAt: number | null;
  /** Epoch ms the thread was archived, null if it's live */
  archivedAt: number | null;
  /** What the node last told us. Null while the thread is a draft that no node has yet */
  meta: ThreadMeta | null;
}

/** Activity the user hasn't looked at yet (e.g. completed while they were elsewhere) */
export const isUnseen = (thread: Thread): boolean =>
  thread.seenAt === null || thread.seenAt < thread.updatedAt;

export const isDraft = (thread: Thread): boolean => thread.meta === null;

/** The server a thread in its own container is reached through; undefined when it runs on the server itself */
export const routeOf = (thread: Thread): Pubkey | undefined => (thread.nodeId !== thread.serverId ? thread.serverId : undefined);

export type ThreadsDeps = {
  storage: BaseStorage;
  servers: Servers;
  connections: Connections;
}

/**
 * Threads across every server, cached here so they still show while a server is unreachable.
 * Nodes are the source of truth: this follows what they report, plus what only this device knows
 * (which thread is open, what has been seen).
 */
/** How often to look for threads started elsewhere */
const POLL_INTERVAL_MS = 10_000;

export class Threads {
  public readonly storage: BaseStorage;
  public readonly servers: Servers;
  public readonly connections: Connections;

  public threads: Ref<Thread[]> = ref([]);
  public activeThreadId: Ref<string | null> = ref(null);

  /** Servers being listed right now, so polls don't pile up behind a slow one */
  private readonly refreshing = new Set<string>();
  /** The newest thread update seen from each node, to ask only for what changed since */
  private readonly seenUpdates = new Map<string, number>();

  /** Live (not archived) threads, most recently active first */
  public sortedThreads: ComputedRef<Thread[]> = computed(() =>
    this.threads.value
      .filter((thread) => thread.archivedAt === null)
      .sort((a, b) => b.updatedAt - a.updatedAt),
  );

  /** Archived threads, most recently archived first */
  public archivedThreads: ComputedRef<Thread[]> = computed(() =>
    this.threads.value
      .filter((thread) => thread.archivedAt !== null)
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
    this.threads.value = (await this.storage.get('threads')) ?? [];

    // Restore the last open thread, if it still exists
    const activeThreadId = await this.storage.get('activeThreadId');
    const exists = this.threads.value.some((thread) => thread.id === activeThreadId);
    this.activeThreadId.value = exists ? activeThreadId : this.sortedThreads.value[0]?.id ?? null;
    if (this.activeThreadId.value) this.markSeen(this.activeThreadId.value);

    watch(this.activeThreadId, (value) => this.storage.set('activeThreadId', value));
    watch(this.threads, (value) => this.storage.set('threads', value), { deep: true });

    // Catch up with each server as it connects (in full: it may have restarted)...
    watch(
      () => this.servers.servers.value.filter((server) => server.state === 'connected').map((server) => server.id).join(),
      () => this.connected().forEach((server) => void this.refresh(server, true)),
      { immediate: true },
    );
    // ...then keep up: threads started elsewhere (another device, another client) aren't pushed to
    // this one, so ask what changed every so often while visible, and on coming back into view
    setInterval(() => {
      if (typeof document === 'undefined' || document.visibilityState === 'visible') this.connected().forEach((server) => void this.refresh(server));
    }, POLL_INTERVAL_MS);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') this.connected().forEach((server) => void this.refresh(server));
      });
    }
  }

  private connected(): Server[] {
    return this.servers.servers.value.filter((server) => server.state === 'connected');
  }

  public get(threadId: string): Thread | undefined {
    return this.threads.value.find((thread) => thread.id === threadId);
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
  public newDraft(where: { serverId?: string; folder?: string } = {}): Thread {
    const server = (where.serverId ? this.servers.get(where.serverId) : undefined)
      ?? this.servers.servers.value.find((candidate) => candidate.state === 'connected')
      ?? this.servers.servers.value[0];
    const thread: Thread = {
      id: crypto.randomUUID(),
      name: 'New thread',
      description: '',
      status: 'idle',
      serverId: server?.id ?? where.serverId ?? '',
      nodeId: server?.id ?? where.serverId ?? '',
      folder: where.folder ?? server?.info?.workspace ?? '',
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
    if (thread?.meta) this.apply(thread, { ...thread.meta, activity });
  }

  /** Run a draft on a different server */
  public setServer(threadId: string, serverId: string): void {
    const thread = this.get(threadId);
    if (!thread || !isDraft(thread)) return;
    thread.serverId = serverId;
    thread.nodeId = serverId;
    thread.folder = this.servers.get(serverId)?.info?.workspace ?? thread.folder;
  }

  public setFolder(threadId: string, folder: string): void {
    const thread = this.get(threadId);
    if (thread && isDraft(thread)) thread.folder = folder;
  }

  public archive(threadId: string): void {
    const thread = this.get(threadId);
    if (!thread) return;

    thread.archivedAt = Date.now();
    this.moveOffIfActive(threadId);
    if (!isDraft(thread)) void this.call(thread, (rpc) => rpc.call('thread.update', { threadId, archived: true }));
  }

  public unarchive(threadId: string): void {
    const thread = this.get(threadId);
    if (!thread) return;

    thread.archivedAt = null;
    if (!isDraft(thread)) void this.call(thread, (rpc) => rpc.call('thread.update', { threadId, archived: false }));
  }

  /** Forget a thread on this device. A thread in its own container also has that container stopped */
  public remove(threadId: string): void {
    const thread = this.get(threadId);
    this.threads.value = this.threads.value.filter((candidate) => candidate.id !== threadId);
    this.moveOffIfActive(threadId);
    if (thread && thread.nodeId !== thread.serverId) {
      void this.connections.rpc(thread.serverId).then((rpc) => rpc.call('spawn.stop', { node: thread.nodeId })).catch(() => {});
    }
  }

  /**
   * Pick up the threads a server hosts, and those in the containers it spawned: all of them (`full`),
   * or those changed since the last look at each node
   */
  private async refresh(server: Server, full = false): Promise<void> {
    if (this.refreshing.has(server.id)) return;
    this.refreshing.add(server.id);
    try {
      const rpc = await this.connections.rpc(server.id);
      this.merge(server.id, server.id, await rpc.call('thread.list', this.since(server.id, full)));
      if (!server.capabilities.includes('spawn')) return;

      await Promise.all((await rpc.call('spawn.list')).filter((child) => child.state !== 'exited').map((child) =>
        this.connections.rpc(child.node, server.id)
          .then((childRpc) => childRpc.call('thread.list', this.since(child.node, full)))
          .then((metas) => this.merge(server.id, child.node, metas))
          .catch(() => {})));
    } catch {
      // Unreachable for now; the cached threads stay
    } finally {
      this.refreshing.delete(server.id);
    }
  }

  /** thread.list's filter for a node: everything, or what changed after the newest update seen from it */
  private since(nodeId: string, full: boolean): { updatedSince?: number } {
    const seen = this.seenUpdates.get(nodeId);
    return full || seen === undefined ? {} : { updatedSince: seen };
  }

  private merge(serverId: string, nodeId: string, metas: ThreadMeta[]): void {
    const newest = Math.max(this.seenUpdates.get(nodeId) ?? 0, ...metas.map((meta) => meta.updatedAt));
    this.seenUpdates.set(nodeId, newest);
    for (const meta of metas) {
      const thread = this.get(meta.id);
      if (thread) {
        this.apply(thread, meta);
        continue;
      }
      this.threads.value.push(this.apply({
        id: meta.id, serverId, nodeId, folder: meta.cwd, seenAt: null, archivedAt: null,
        name: '', description: '', status: 'idle', updatedAt: 0, meta: null,
      }, meta));
    }
  }

  /** Take what a node reports. If the user is looking at the thread, new activity counts as seen */
  private apply(thread: Thread, meta: ThreadMeta): Thread {
    Object.assign(thread, {
      meta,
      name: meta.title,
      description: meta.preview || describe(meta.activity),
      status: threadStatus(meta),
      folder: meta.cwd,
      updatedAt: meta.updatedAt,
      archivedAt: meta.archived ? (thread.archivedAt ?? meta.updatedAt) : null,
    });
    if (this.activeThreadId.value === thread.id) thread.seenAt = Date.now();
    return thread;
  }

  private async call(thread: Thread, action: (rpc: Awaited<ReturnType<Connections['rpc']>>) => Promise<unknown>): Promise<void> {
    try {
      await action(await this.connections.rpc(thread.nodeId, routeOf(thread)));
    } catch {
      // The node is unreachable; it keeps its own state and we'll catch up on reconnect
    }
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
  idle: '', starting: 'Starting…', requesting: 'Sending request…', thinking: 'Thinking…', running_tool: 'Running a tool…', awaiting_approval: 'Waiting for approval',
})[activity];
