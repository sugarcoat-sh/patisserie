import { ref, watch, type Ref } from "vue";
import { Peers, relayNodes, Routes, RpcClient, type Api, type Channel, type Pubkey, type Relays } from "@patisserie/core";

import type { DeviceKeys, Identity } from "./identity";
import type { Mesh } from "./mesh";

export type ConnectionState = 'connected' | 'connecting' | 'offline';

export type ConnectionsDeps = {
  relays: Relays;
  identity: Identity;
  mesh: Mesh;
}

const DEFAULT_STUN = ['stun:stun.l.google.com:19302'];
/** How long a live connection may take to answer a check */
const VERIFY_TIMEOUT_MS = 5_000;

/** `promise`, or a rejection once `ms` have passed */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Timed out')), ms)));
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * WebRTC connections to nodes, and an RPC client on each. Only servers are dialed: a server answers
 * for the threads in its containers, so one connection per server carries all of its threads.
 * (A server from before that passes channels on to a container: `via`.)
 */
export class Connections {
  public readonly relays: Relays;
  public readonly identity: Identity;
  public readonly mesh: Mesh;

  public states: Ref<Record<Pubkey, ConnectionState>> = ref({});
  /** The nodes carrying the connection to each node this device can't reach directly, first hop first */
  public relayedVia: Ref<Record<Pubkey, Pubkey[]>> = ref({});

  private peers: Peers | null = null;
  private routes: Routes | null = null;
  private clients = new Map<Pubkey, Promise<RpcClient<Api>>>();

  public constructor(deps: ConnectionsDeps) {
    this.relays = deps.relays;
    this.identity = deps.identity;
    this.mesh = deps.mesh;

    watch(this.identity.keys, (keys) => {
      this.peers?.stop();
      this.peers = keys ? this.createPeers(keys) : null;
      this.routes = keys && this.peers ? this.createRoutes(keys, this.peers) : null;
      this.clients.clear();
      this.states.value = {};
      this.relayedVia.value = {};
    }, { immediate: true });
  }

  /** The RPC client for a node, connecting on first use. `via`: see `channel` */
  public rpc(node: Pubkey, via?: Pubkey): Promise<RpcClient<Api>> {
    const existing = this.clients.get(node);
    if (existing) return existing;

    this.states.value[node] = 'connecting';
    const client = this.channel(node, 'control', via).then((channel) => new RpcClient<Api>(channel));
    this.clients.set(node, client);

    const lost = () => {
      if (this.clients.get(node) === client) this.clients.delete(node);
      this.states.value[node] = 'offline';
      delete this.relayedVia.value[node];
    };
    client.then((rpc) => {
      this.states.value[node] = 'connected';
      const relays = this.routes?.relaysFor(via ?? this.mesh.view.value?.nodes.get(node)?.parent ?? node);
      if (relays) this.relayedVia.value[node] = relays;
      else delete this.relayedVia.value[node];
      void rpc.closed.then(lost);
    }, lost);
    return client;
  }

  /**
   * Is the connection to a node still alive? Asks it something small; if it doesn't answer in time,
   * the connection is dropped (and its peer closed), so the next `rpc` dials afresh
   */
  public async verify(node: Pubkey): Promise<boolean> {
    const client = this.clients.get(node);
    if (!client) return false;
    try {
      const rpc = await withTimeout(client, VERIFY_TIMEOUT_MS);
      await withTimeout(rpc.call('peer.info'), VERIFY_TIMEOUT_MS);
      return true;
    } catch {
      this.drop(node);
      return false;
    }
  }

  /** Forget a node's connection, so the next `rpc` dials afresh */
  public drop(node: Pubkey): void {
    const client = this.clients.get(node);
    this.clients.delete(node);
    this.states.value[node] = 'offline';
    delete this.relayedVia.value[node];
    this.peers?.get(node)?.close();
    void client?.then((rpc) => rpc.close(), () => {});
  }

  /**
   * Open a channel to a node: directly, or through its parent for a spawned child. Pass `via` when the
   * parent is already known; the mesh may not have the child's record yet, just after it's spawned.
   * Either way, through another server if this device can't connect directly
   */
  public channel(node: Pubkey, label: string, via = this.mesh.view.value?.nodes.get(node)?.parent): Promise<Channel> {
    if (!this.routes) return Promise.reject(new Error('Not signed in'));
    return this.routes.open(node, label, via);
  }

  private createRoutes(keys: DeviceKeys, peers: Peers): Routes {
    return new Routes({
      me: keys.device,
      peers,
      relays: () => relayNodes(this.mesh.view.value),
      neighbors: () => this.mesh.view.value?.neighbors ?? new Map(),
    });
  }

  private createPeers(keys: DeviceKeys): Peers {
    const peers = new Peers({
      me: keys.device,
      relays: this.relays,
      instance: crypto.randomUUID(),
      createConnection: (config) => new RTCPeerConnection(config),
      iceServers: () => (this.mesh.view.value?.settings?.stun ?? DEFAULT_STUN).map((urls) => ({ urls })),
      // A client only dials out
      accept: () => false,
    });
    peers.start();
    return peers;
  }
}
