import { computed, ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from "vue";
import type { TurnUsage, UsageNews } from "@patisserie/core";

import { withOwnCosts } from "@/lib/usage";
import type { Connections } from "./connections";
import type { Messages, UsageRecord } from "./messages";
import type { Server, Servers } from "./servers";
import { tellsUsage } from "./usage-feed";

export type UsageStatsDeps = {
  servers: Servers;
  connections: Connections;
  messages: Messages;
}

/** What a server has said of its turns: every one it recorded, up to `cursor`, or when it sends them itself, up to `sent` */
type ServerTurns = { cursor: number; sent?: string; turns: TurnUsage[]; error?: string };

/**
 * What every turn used, for the Usage page. Each server keeps the usage of the threads it answers for,
 * so every device shows the same; this gathers it from all of them. They send each turn's here as it
 * ends (see UsageFeed). Those from before they did (no `usage-live` capability) are asked while the page
 * is open (`usage.turns`), picking up from where the last answer left off. A server from before it kept
 * usage (no `usage` capability), or one that hasn't answered yet, counts what this device has seen of
 * its threads instead (Messages.usageRecords), as the page did before.
 */
export class UsageStats {
  public readonly servers: Servers;
  public readonly connections: Connections;
  public readonly messages: Messages;

  /** By server id. Shallow: a server's turns are only ever replaced, never changed in place */
  public readings: ShallowRef<Record<string, ServerTurns>> = shallowRef({});
  public loading: Ref<boolean> = ref(false);
  /** Servers being asked now, so a second refresh doesn't ask again and count their turns twice */
  private readonly inFlight = new Map<string, Promise<void>>();

  /** Connected servers that keep usage, and have to be asked for it */
  public asking: ComputedRef<Server[]> = computed(() => this.servers.workspaces.value.filter((server) =>
    server.state === "connected" && server.info?.capabilities.includes("usage") && !tellsUsage(server)));

  /** Servers whose usage is only what this device has seen: they can't say, or haven't yet */
  public fromDevice: ComputedRef<Server[]> = computed(() => this.servers.workspaces.value.filter((server) => !this.readings.value[server.id]));

  /** Every turn: from each server that said, and from this device for the rest. Oldest first, each with what it cost by itself */
  public records: ComputedRef<UsageRecord[]> = computed(() => {
    const readings = this.readings.value;
    const fromServers = Object.entries(readings)
      .filter(([serverId]) => this.servers.get(serverId))
      .flatMap(([serverId, reading]) => reading.turns.map((turn) => ({ ...turn, serverId })));
    const fromDevice = this.messages.usageRecords((serverId) => !(readings[serverId] && this.servers.get(serverId)));
    return withOwnCosts([...fromServers, ...fromDevice].sort((a, b) => a.at - b.at));
  });

  public constructor(deps: UsageStatsDeps) {
    this.servers = deps.servers;
    this.connections = deps.connections;
    this.messages = deps.messages;
  }

  /** What a server sent, or this device kept of it: the turns since those it sent before, or all there are */
  public take(serverId: string, { turns, cursor, all }: NonNullable<UsageNews["turns"]>): void {
    const before = all ? [] : this.readings.value[serverId]?.turns ?? [];
    this.readings.value = { ...this.readings.value, [serverId]: { cursor: 0, sent: cursor, turns: [...before, ...turns] } };
  }

  /** Ask every server that has to be asked for what it has recorded since it last said */
  public async refresh(): Promise<void> {
    this.loading.value = true;
    try {
      await Promise.all(this.asking.value.map((server) => this.ask(server.id)));
    } finally {
      this.loading.value = false;
    }
  }

  private ask(serverId: string): Promise<void> {
    let asking = this.inFlight.get(serverId);
    if (!asking) {
      asking = this.read(serverId).finally(() => this.inFlight.delete(serverId));
      this.inFlight.set(serverId, asking);
    }
    return asking;
  }

  private async read(serverId: string): Promise<void> {
    const previous = this.readings.value[serverId];
    try {
      const rpc = await this.connections.rpc(serverId);
      let after = previous?.cursor ?? 0;
      let answer = await rpc.call("usage.turns", { after });
      // Behind where it left off: the server started over, so everything it has is asked for again
      if (answer.cursor < after) answer = await rpc.call("usage.turns", { after: (after = 0) });
      const turns = after && previous ? [...previous.turns, ...answer.turns] : answer.turns;
      this.readings.value = { ...this.readings.value, [serverId]: { cursor: answer.cursor, turns } };
    } catch (failure) {
      // Keep what it said last, if it said anything; until it has, this device's count stands in
      if (!previous) return;
      const error = failure instanceof Error ? failure.message : String(failure);
      this.readings.value = { ...this.readings.value, [serverId]: { ...previous, error } };
    }
  }
}
