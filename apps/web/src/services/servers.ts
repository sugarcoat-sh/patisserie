import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import type { Capability, PeerInfo, Pubkey } from "@patisserie/core";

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
  private readonly connecting = new Set<Pubkey>();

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
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') void this.recheck();
      });
      window.addEventListener('online', () => void this.recheck());
    }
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

  /** Check every connection, reconnecting the ones that turn out dead (and the ones already down) */
  public async recheck(): Promise<void> {
    await Promise.all(this.servers.value.map(async (server) => {
      if (server.state === 'connected' && await this.connections.verify(server.id)) return;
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

  private async connect(serverId: Pubkey): Promise<void> {
    if (this.connecting.has(serverId)) return;
    this.connecting.add(serverId);
    try {
      const rpc = await this.connections.rpc(serverId);
      this.infos.value[serverId] = await withTimeout(rpc.call('peer.info'), INFO_TIMEOUT_MS);
      this.backoff.delete(serverId);
    } catch {
      // Offline, or connected but not answering: drop it, and dial afresh later, a little later each time
      this.connections.drop(serverId);
      const delay = Math.min((this.backoff.get(serverId)?.delay ?? RECONNECT_INTERVAL_MS / 2) * 2, RECONNECT_MOST_MS);
      this.backoff.set(serverId, { delay, next: Date.now() + delay });
    } finally {
      this.connecting.delete(serverId);
    }
  }
}
