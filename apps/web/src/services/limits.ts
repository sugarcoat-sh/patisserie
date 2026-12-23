import { computed, ref, shallowRef, type ComputedRef, type Ref, type ShallowRef } from "vue";
import type { HarnessId, HarnessLimits, LimitsHistory } from "@patisserie/core";

import { limitsCards, mergeHistory, samplesOf, type LimitsCard, type Sample, type WindowKind } from "@/lib/plan-limits";
import type { Connections } from "./connections";
import type { Server, Servers } from "./servers";
import type { PendingLogin } from "./vault";

export type LimitsDeps = {
  servers: Servers;
  connections: Connections;
}

const OVERLAP_MS = 60_000;

/** What one server last said, or why it couldn't */
export type ServerReading = { at: number; limits: HarnessLimits[]; error?: string };

/**
 * How much of each harness's subscription is used (the 5-hour and weekly windows), as the servers
 * report it (`harness.limits`), and how those windows filled up (`harness.limits.history`). Servers
 * keep both up as their agents work, so they answer at once, and are asked every few seconds while the
 * Usage page is open. Ones from before the history only say how it is now; ones from before limits (no
 * `limits` capability) aren't asked.
 */
export class Limits {
  public readonly servers: Servers;
  public readonly connections: Connections;

  /** By server id */
  public readings: Ref<Record<string, ServerReading>> = ref({});
  /** How the windows filled up, by server id. Shallow: only ever replaced */
  public histories: ShallowRef<Record<string, LimitsHistory[]>> = shallowRef({});
  /** Reading anew, or for the first time: not while it's only kept current */
  public loading: Ref<boolean> = ref(false);
  /** Servers being asked now, so one that's slow to answer isn't asked again meanwhile */
  private readonly inFlight = new Map<string, Promise<void>>();

  /** Connected servers that can say */
  public asking: ComputedRef<Server[]> = computed(() => this.servers.workspaces.value.filter((server) =>
    server.state === 'connected' && server.info?.capabilities.includes('limits')));

  /** One card per harness account, from every server's latest answer */
  public cards: ComputedRef<LimitsCard[]> = computed(() => limitsCards(Object.entries(this.readings.value)
    .filter(([serverId]) => this.servers.get(serverId))
    .flatMap(([serverId, reading]) => reading.limits.map((limits) => ({ serverId, limits })))));

  public constructor(deps: LimitsDeps) {
    this.servers = deps.servers;
    this.connections = deps.connections;
  }

  /** Servers that couldn't read this harness's usage but can be signed in to (`canSignIn`) */
  public signInServers(harness: HarnessId): Server[] {
    return this.asking.value.filter((server) =>
      this.readings.value[server.id]?.limits.some((limits) => limits.harness === harness && limits.canSignIn && !limits.session && !limits.weekly));
  }

  /**
   * Sign a server in just to read a harness's usage. The server keeps that sign-in and uses it for
   * nothing else; threads go on with the vault's credentials. Each server signed in has its own
   */
  public async startSignIn(harness: HarnessId, serverId: string): Promise<PendingLogin> {
    const login = await (await this.connections.rpc(serverId)).call('harness.login', { harness, purpose: 'limits' });
    return { ...login, serverId };
  }

  /** Finish with the code claude.ai showed, then read again. Nothing comes back for the vault */
  public async finishSignIn(login: PendingLogin, code: string): Promise<void> {
    await (await this.connections.rpc(login.serverId)).call('harness.login.finish', { loginId: login.loginId, code });
    await this.ask(login.serverId, true);
  }

  public cancelSignIn(login: PendingLogin): void {
    void this.connections.rpc(login.serverId).then((rpc) => rpc.call('harness.login.cancel', { loginId: login.loginId })).catch(() => {});
  }

  /** How a card's window filled up so far */
  public samples(card: LimitsCard, kind: WindowKind): Sample[] {
    return samplesOf(card, kind, this.histories.value);
  }

  /** Ask every server that can say; `fresh` has them read it anew, which takes a few seconds */
  public async refresh(fresh = false): Promise<void> {
    if (fresh || !Object.keys(this.readings.value).length) this.loading.value = true;
    try {
      await Promise.all(this.asking.value.map((server) => this.ask(server.id, fresh)));
    } finally {
      this.loading.value = false;
    }
  }

  private ask(serverId: string, fresh: boolean): Promise<void> {
    const asking = this.inFlight.get(serverId);
    if (asking && !fresh) return asking;
    const reading = this.read(serverId, fresh).finally(() => {
      if (this.inFlight.get(serverId) === reading) this.inFlight.delete(serverId);
    });
    this.inFlight.set(serverId, reading);
    return reading;
  }

  private async read(serverId: string, fresh: boolean): Promise<void> {
    try {
      const rpc = await this.connections.rpc(serverId);
      const limits = await rpc.call('harness.limits', { fresh });
      this.readings.value = { ...this.readings.value, [serverId]: { at: Date.now(), limits } };
      if (!this.servers.get(serverId)?.info?.capabilities.includes('limits-history')) return;
      const before = this.histories.value[serverId] ?? [];
      // A little over again: what a container heard can come in just after what another did
      const since = Math.max(0, -OVERLAP_MS + Math.max(0, ...before.flatMap(({ session, weekly }) => [session.at(-1)?.until ?? 0, weekly.at(-1)?.until ?? 0])));
      const news = await rpc.call('harness.limits.history', { since });
      if (news.length) this.histories.value = { ...this.histories.value, [serverId]: mergeHistory(before, news) };
    } catch (failure) {
      // Keep what it said last; just note it couldn't say now
      const previous = this.readings.value[serverId];
      const error = failure instanceof Error ? failure.message : String(failure);
      this.readings.value = { ...this.readings.value, [serverId]: { at: previous?.at ?? Date.now(), limits: previous?.limits ?? [], error } };
    }
  }
}
