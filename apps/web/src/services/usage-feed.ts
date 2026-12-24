import { watch } from "vue";
import { USAGE_CHANNEL, type UsageNews, type UsageSince } from "@patisserie/core";

import { canUnpack, unpack } from "@/lib/unpack";
import type { BaseStorage } from "@/utils/base-storage";
import type { Connections } from "./connections";
import type { Limits } from "./limits";
import type { Server, Servers } from "./servers";
import type { UsageStats } from "./usage";

export type UsageFeedDeps = {
  /** Where what the servers sent is kept between starts */
  storage: BaseStorage;
  servers: Servers;
  connections: Connections;
  limits: Limits;
  usage: UsageStats;
}

/** A server's `usage` channel closed while the server stayed connected: open it again after this */
const REFOLLOW_DELAY_MS = 2_000;
/** What came in is saved this long after, with whatever else has by then: while agents work there's news every second */
const SAVE_DELAY_MS = 5_000;

/** What's kept of a server, apart, as there's far more of the turns and they change far less often */
type Part = 'limits' | 'turns';

/** Whether a server sends what's used as it changes, so it needn't be asked */
export const tellsUsage = (server: Server): boolean => canUnpack && Boolean(server.info?.capabilities.includes('usage-live'));

/**
 * What the servers send of what's used (the `usage` channel): how full each plan's windows are, with
 * every request their agents make, and what each turn used, as it ends. Followed for as long as a
 * server is connected, whichever page is open, and kept on this device, so the Usage page has it all
 * at once and only what's new since is sent. Limits and UsageStats hold it
 */
export class UsageFeed {
  private readonly storage: BaseStorage;
  private readonly servers: Servers;
  private readonly connections: Connections;
  private readonly limits: Limits;
  private readonly usage: UsageStats;

  /** Servers whose channel is open (or opening) */
  private readonly following = new Set<string>();
  /** What has changed since it was saved */
  private readonly unsaved = new Map<string, { part: Part; serverId: string }>();
  private saving: ReturnType<typeof setTimeout> | undefined;

  public constructor(deps: UsageFeedDeps) {
    this.storage = deps.storage;
    this.servers = deps.servers;
    this.connections = deps.connections;
    this.limits = deps.limits;
    this.usage = deps.usage;
  }

  /** Nothing waits for this: the app opens without it */
  public start(): void {
    // What's here first, so servers can be told how much that is
    const restored = this.restore().catch((error: unknown) => console.warn('Couldn’t read the usage this device kept:', error));
    const telling = () => this.servers.workspaces.value.filter((server) => server.state === 'connected' && tellsUsage(server));
    void restored.then(() => watch(() => telling().map((server) => server.id).join(), () => telling().forEach((server) => void this.follow(server.id)), { immediate: true }));

    if (typeof document === 'undefined') return;
    // A phone may never say more than that the app was hidden before it's closed for good
    document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && this.save());
    window.addEventListener('pagehide', () => this.save());
  }

  private async follow(serverId: string): Promise<void> {
    if (this.following.has(serverId)) return;
    this.following.add(serverId);
    try {
      const channel = await this.connections.channel(serverId, USAGE_CHANNEL);
      // In order: unpacking takes a moment
      let taken = Promise.resolve();
      channel.onmessage = (data) => {
        taken = taken.then(async () => this.take(serverId, JSON.parse(typeof data === 'string' ? data : await unpack(data)) as UsageNews)).catch((error: unknown) => {
          // Something was missed: asked for again, from what did come
          console.warn('Couldn’t read what a server’s agents used:', error);
          channel.onmessage = null;
          channel.close();
        });
      };
      const turns = this.usage.readings.value[serverId]?.sent;
      await channel.send(JSON.stringify({ history: this.limits.since(serverId), ...(turns ? { turns } : {}) } satisfies UsageSince)).catch(() => {});
      await channel.closed;
      await taken;
    } catch {
      // Unreachable for now; what it said last stays
    } finally {
      this.following.delete(serverId);
    }
    // Still connected (the channel alone closed, or didn't open): again, after a moment. Otherwise its next connection does
    setTimeout(() => {
      const server = this.servers.get(serverId);
      if (server?.state === 'connected' && tellsUsage(server)) void this.follow(serverId);
    }, REFOLLOW_DELAY_MS);
  }

  private take(serverId: string, { limits, history, turns }: UsageNews): void {
    if (limits || history) {
      this.limits.take(serverId, { limits, history });
      this.changed('limits', serverId);
    }
    if (turns) {
      this.usage.take(serverId, turns);
      this.changed('turns', serverId);
    }
  }

  private changed(part: Part, serverId: string): void {
    this.unsaved.set(`${part}:${serverId}`, { part, serverId });
    this.saving ??= setTimeout(() => this.save(), SAVE_DELAY_MS);
  }

  private save(): void {
    clearTimeout(this.saving);
    this.saving = undefined;
    for (const [key, { part, serverId }] of this.unsaved) {
      const kept = part === 'turns' ? this.usage.readings.value[serverId] : { ...this.limits.readings.value[serverId], history: this.limits.histories.value[serverId] };
      // Not kept, it's only sent again the next time
      this.storage.set(key, kept).catch(() => {});
    }
    this.unsaved.clear();
  }

  private async restore(): Promise<void> {
    const read = async (part: Part, take: (serverId: string, kept: any) => void) => {
      const keys = await this.storage.keys(`${part}:`);
      await Promise.all(keys.map(async (key) => take(key.slice(part.length + 1), await this.storage.get(key))));
    };
    await Promise.all([
      read('limits', (serverId, { at, limits, history }) => this.limits.take(serverId, { limits, history }, at)),
      read('turns', (serverId, { turns, sent }) => sent && this.usage.take(serverId, { turns, cursor: sent, all: true })),
    ]);
  }
}
