import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import type { Capability, PeerInfo, Pubkey } from "@patisserie/core";

import { onComeback } from "@/lib/comeback";
import { withTimeout, type ConnectionState, type Connections } from "./connections";
import type { Mesh } from "./mesh";

export type { ConnectionState };

/** A node the user adopted, which threads run on (directly, or in containers it spawns) */
export type Server = {
  id: Pubkey;
  name: string;
  state: ConnectionState;
  /** The servers carrying the connection, first hop first, when this device can't reach it directly */
  relayedVia: { id: Pubkey; name: string }[] | null;
  capabilities: Capability[];
  /** It runs no harnesses, so no threads: it only carries connections between the other nodes (MESHD_BRIDGE) */
  bridge: boolean;
  /** What the node reports about itself once connected */
  info: PeerInfo | null;
}

export type ServersDeps = {
  mesh: Mesh;
  connections: Connections;
}

/** A node with no harness can't run threads: it's a bridge */
export const isBridge = (capabilities: Capability[]): boolean => !capabilities.some((capability) => capability.startsWith('harness:'));

const RECONNECT_INTERVAL_MS = 15_000;
/** A server that keeps failing is tried less often, up to this: every attempt sends signals through the relays, which limit how many they take */
const RECONNECT_MOST_MS = 5 * 60_000;
/** One that fails sooner than this sent nothing (no relay could be reached, say): it's tried again much sooner */
const FAILED_AT_ONCE_MS = 3_000;
const RECONNECT_SOON_MS = 1_000;
/** Back in the app: a connection being made for longer than this has likely missed its answer */
const STALE_ATTEMPT_MS = 5_000;
const INFO_TIMEOUT_MS = 10_000;
/** A connection that was lost is dialed again after this: whatever ended it is likely over in a moment, or not for a while */
const REDIAL_MS = 300;
/** A server that has just started answers this soon if we're connected to it already. Otherwise the connection is to the run before, and never will */
const STARTED_VERIFY_MS = 1_000;

export class Servers {
  public readonly mesh: Mesh;
  public readonly connections: Connections;

  /** Adopted nodes, apart from spawned children: those show up as their parent's threads */
  public servers: ComputedRef<Server[]> = computed(() =>
    [...this.mesh.view.value?.nodes.values() ?? []]
      .filter((node) => !node.parent)
      .map((node) => ({
        id: node.subject,
        name: node.name,
        state: this.connections.states.value[node.subject] ?? 'connecting',
        relayedVia: this.relayedVia(node.subject),
        capabilities: node.capabilities,
        bridge: isBridge(node.capabilities),
        info: this.infos.value[node.subject] ?? null,
      })),
  );

  /** The servers threads can run on: not bridges */
  public workspaces: ComputedRef<Server[]> = computed(() => this.servers.value.filter((server) => !server.bridge));

  public byId: ComputedRef<Map<string, Server>> = computed(() =>
    new Map(this.servers.value.map((server) => [server.id, server])),
  );

  private infos: Ref<Record<Pubkey, PeerInfo>> = ref({});
  /** Servers that failed to connect, and when to try again */
  private readonly backoff = new Map<Pubkey, { delay: number; next: number }>();
  /** The attempt under way for each, and when it began */
  private readonly connecting = new Map<Pubkey, { started: number }>();

  private relayedVia(node: Pubkey): Server['relayedVia'] {
    const relays = this.connections.relayedVia.value[node];
    return relays?.map((id) => ({ id, name: this.mesh.view.value?.nodes.get(id)?.name ?? id.slice(0, 8) })) ?? null;
  }

  public constructor(deps: ServersDeps) {
    this.mesh = deps.mesh;
    this.connections = deps.connections;

    // Stay connected to every server: on adoption, and again whenever one drops
    watch(() => this.servers.value.map((server) => server.id).join(), () => this.connectAll(), { immediate: true });
    setInterval(() => this.connectAll(), RECONNECT_INTERVAL_MS);

    // Back from the background or offline: connections may have died quietly meanwhile, so check them all now
    if (typeof document !== 'undefined') onComeback((suspended) => void this.recheck(suspended));
    // It has just started, so whatever we were waiting for from it won't come
    this.connections.onup = (node) => void this.cameUp(node);
    this.connections.onlost = (node) => void setTimeout(() => {
      if (this.get(node)?.state === 'offline') void this.connect(node);
    }, REDIAL_MS);
  }

  private async cameUp(serverId: Pubkey): Promise<void> {
    if (!this.get(serverId)) return;
    this.backoff.delete(serverId);
    // Connected before it could say so, perhaps
    if (this.get(serverId)?.state === 'connected' && await this.connections.verify(serverId, STARTED_VERIFY_MS)) return;
    await this.connect(serverId);
  }

  /**
   * The relays can be reached again after none could (the network was gone, say): servers that failed
   * meanwhile are being left for minutes by now, and a connection from before may not have survived it
   */
  public relaysBack(): void {
    // They've just been connected to, or are being
    void this.recheck(false, Promise.resolve());
  }

  /**
   * Check every connection, reconnecting the ones that turn out dead (and the ones already down). When
   * the app was `suspended` they all are, whatever they look like. The relays come first: servers are
   * reached through them, and what's sent to one that's quietly gone is lost
   */
  public async recheck(suspended = false, relays = this.connections.wake(suspended)): Promise<void> {
    await Promise.all(this.servers.value.map(async (server) => {
      this.backoff.delete(server.id);
      if (!suspended && server.state === 'connected' && await this.connections.verify(server.id, 'quick')) return;
      await relays;
      const attempt = this.connecting.get(server.id);
      if (attempt && !suspended && Date.now() - attempt.started < STALE_ATTEMPT_MS) return;
      this.connections.drop(server.id);
      this.connecting.delete(server.id);
      await this.connect(server.id);
    }));
  }

  public get(serverId: string): Server | undefined {
    return this.byId.value.get(serverId);
  }

  /** Ask a server about itself again, e.g. after pushing it credentials */
  public async refresh(serverId: Pubkey): Promise<void> {
    await this.connect(serverId);
  }

  private connectAll(): void {
    for (const server of this.servers.value) {
      const wait = this.backoff.get(server.id);
      if (server.state !== 'connected' && (!wait || wait.next <= Date.now())) void this.connect(server.id);
    }
  }

  /** What a server says about itself. It asks its harnesses first, which can take long: one that's there all the same keeps its connection */
  private async ask(serverId: Pubkey, asked: Promise<PeerInfo>): Promise<void> {
    const answered = asked.then((info) => void (this.infos.value[serverId] = info));
    try {
      await withTimeout(answered, INFO_TIMEOUT_MS);
    } catch (error) {
      if (!await this.connections.verify(serverId)) throw error;
      answered.catch(() => {});
    }
  }

  private async connect(serverId: Pubkey): Promise<void> {
    if (this.connecting.has(serverId)) return;
    const attempt = { started: Date.now() };
    this.connecting.set(serverId, attempt);
    try {
      const rpc = await this.connections.rpc(serverId);
      // How long it takes to answer, for `recheck` to go by
      void this.connections.verify(serverId, INFO_TIMEOUT_MS);
      await this.ask(serverId, rpc.call('peer.info'));
      this.backoff.delete(serverId);
    } catch {
      // Given up for another attempt (see `recheck`), whose connection this mustn't drop
      if (this.connecting.get(serverId) !== attempt) return;
      // Offline, or connected but not answering: drop it, and dial afresh later, a little later each time
      this.connections.drop(serverId);
      const least = Date.now() - attempt.started < FAILED_AT_ONCE_MS ? RECONNECT_SOON_MS : RECONNECT_INTERVAL_MS;
      const delay = Math.min(Math.max((this.backoff.get(serverId)?.delay ?? 0) * 2, least), RECONNECT_MOST_MS);
      this.backoff.set(serverId, { delay, next: Date.now() + delay });
      // A little later than `next`: timers can run early
      setTimeout(() => this.connectAll(), delay + 20);
    } finally {
      if (this.connecting.get(serverId) === attempt) this.connecting.delete(serverId);
    }
  }
}
