import { ref, watch, type Ref } from "vue";
import { Peers, relayNodes, Routes, RpcClient, RpcError, type Api, type Channel, type Pubkey, type Relays } from "@patisserie/core";

import type { BaseStorage } from "@/utils/base-storage";
import type { DeviceKeys, Identity } from "./identity";
import type { Mesh } from "./mesh";

export type ConnectionState = 'connected' | 'connecting' | 'offline';

export type ConnectionsDeps = {
  relays: Relays;
  identity: Identity;
  mesh: Mesh;
  /** Where the servers that took another to reach are remembered between starts */
  storage?: BaseStorage;
}

const DEFAULT_STUN = ['stun:stun.l.google.com:19302'];
/** How long a live connection may take to answer a check */
const VERIFY_TIMEOUT_MS = 3_000;
/** The same with someone waiting: a few times what the server usually takes, within these */
const QUICK_VERIFY_LEAST_MS = 600;
const QUICK_VERIFY_MOST_MS = 1_500;
/**
 * How long a direct connection is tried before one through another server is as well. Short, as going
 * through another costs little: it moves to a direct one as soon as there is one
 */
const DIRECT_HEAD_START_MS = 2_000;
/** The same for a server that took another to reach the last time: enough for one that's on this network again */
const DETOURED_HEAD_START_MS = 200;
const DETOURED_KEY = 'detoured';
/** A server reached through another is tried directly again after this, doubling to the most: the device may have changed networks */
const DIRECT_RETRY_FIRST_MS = 60_000;
const DIRECT_RETRY_MOST_MS = 30 * 60_000;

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
  /** Channels (other than for calls) open through another server, by the node they reach */
  private readonly detours = new Map<Pubkey, Set<Channel>>();
  /** When each node reached through another server is next tried directly */
  private readonly directRetries = new Map<Pubkey, ReturnType<typeof setTimeout>>();
  /** Servers that took another to reach the last time */
  private readonly detoured = new Set<Pubkey>();
  /** Once those have been read */
  private readonly remembered: Promise<void>;
  /** How long each node last took to answer a check */
  private readonly roundTrips = new Map<Pubkey, number>();
  private readonly storage?: BaseStorage;

  /** Called when a server says it has just started: it's there now, and a connection from before is dead */
  public onup: ((node: Pubkey) => void) | null = null;
  /** Called when a connection that was up is lost, though nobody here dropped it */
  public onlost: ((node: Pubkey) => void) | null = null;

  public constructor(deps: ConnectionsDeps) {
    this.relays = deps.relays;
    this.identity = deps.identity;
    this.mesh = deps.mesh;
    this.storage = deps.storage;
    this.remembered = (deps.storage?.get(DETOURED_KEY) ?? Promise.resolve(null)).then((nodes: Pubkey[] | null) => nodes?.forEach((node) => this.detoured.add(node)), () => {});

    watch(this.identity.keys, (keys) => {
      this.peers?.stop();
      this.peers = keys ? this.createPeers(keys) : null;
      this.routes = keys && this.peers ? this.createRoutes(keys, this.peers) : null;
      this.clients.clear();
      this.states.value = {};
      this.relayedVia.value = {};
      this.detours.clear();
      for (const timer of this.directRetries.values()) clearTimeout(timer);
      this.directRetries.clear();
    }, { immediate: true });

    // On another network, what couldn't be reached directly may be
    if (typeof window !== 'undefined') window.addEventListener('online', () => {
      for (const node of this.directRetries.keys()) this.retryDirect(node, 0);
    });
  }

  /** The RPC client for a node, connecting on first use. `via`: see `channel` */
  public rpc(node: Pubkey, via?: Pubkey): Promise<RpcClient<Api>> {
    const existing = this.clients.get(node);
    if (existing) return existing;

    this.states.value[node] = 'connecting';
    const client = this.channel(node, 'control', via).then((channel) => new RpcClient<Api>(channel));
    this.clients.set(node, client);
    client.then((rpc) => {
      // Dropped while it was being opened
      if (this.clients.get(node) !== client) return;
      this.states.value[node] = 'connected';
      const reached = via ?? this.mesh.view.value?.nodes.get(node)?.parent ?? node;
      const relays = this.routes?.relaysFor(reached);
      if (relays) {
        this.relayedVia.value[node] = relays;
        this.retryDirect(reached);
      } else delete this.relayedVia.value[node];
      this.remember(reached, Boolean(relays));
      void rpc.closed.then(() => this.lost(node, client, true));
    }, () => this.lost(node, client, false));
    return client;
  }

  /** Note whether a server took another to reach, for the next time */
  private remember(node: Pubkey, detoured: boolean): void {
    if (this.detoured.has(node) === detoured) return;
    if (detoured) this.detoured.add(node);
    else this.detoured.delete(node);
    this.storage?.set(DETOURED_KEY, [...this.detoured]).catch(() => {});
  }

  /** The channel calls went over is gone, unless another has taken its place */
  private lost(node: Pubkey, client: Promise<RpcClient<Api>>, wasUp: boolean): void {
    if (this.clients.get(node) !== client) return;
    this.clients.delete(node);
    this.states.value[node] = 'offline';
    delete this.relayedVia.value[node];
    // The other end closes that channel only by going away. The connection under it can take a while to notice, and would swallow the next try
    this.peers?.get(node)?.close();
    if (wasUp) this.onlost?.(node);
  }

  /** Try a server that's reached through another one directly again, in a while: later each time it doesn't work */
  private retryDirect(node: Pubkey, delay = DIRECT_RETRY_FIRST_MS): void {
    clearTimeout(this.directRetries.get(node));
    this.directRetries.set(node, setTimeout(() => {
      this.directRetries.delete(node);
      const { peers } = this;
      if (!peers || !this.relayedVia.value[node]) return;
      // Connected, `moveToDirect` does the rest
      peers.connect(node).catch(() => {
        if (this.peers === peers && this.relayedVia.value[node]) this.retryDirect(node, Math.min(Math.max(delay, DIRECT_RETRY_FIRST_MS / 2) * 2, DIRECT_RETRY_MOST_MS));
      });
    }, delay));
  }

  /**
   * There's a direct connection to a server that was reached through another: what's open to it moves
   * over. Calls under way finish where they are; streams are closed, and whoever had them opens them
   * again, from where they left off
   */
  private async moveToDirect(node: Pubkey): Promise<void> {
    clearTimeout(this.directRetries.get(node));
    this.directRetries.delete(node);
    const before = this.clients.get(node);
    if (!before || !this.relayedVia.value[node]) return;
    const direct = this.channel(node, 'control').then((channel) => new RpcClient<Api>(channel));
    try {
      const [rpc, old] = await Promise.all([direct, before]);
      // Lost, or dropped, in the meantime
      if (this.clients.get(node) !== before) return rpc.close();
      this.clients.set(node, direct);
      delete this.relayedVia.value[node];
      this.remember(node, false);
      void rpc.closed.then(() => this.lost(node, direct, true));
      old.retire();
      for (const channel of this.detours.get(node) ?? []) channel.close();
    } catch {
      // It didn't last: the way there was still works
      this.retryDirect(node);
    }
  }

  /**
   * Is the connection to a node still alive? Asks it something small; if it doesn't answer in time,
   * the connection is dropped (and its peer closed), so the next `rpc` dials afresh. `quick`: someone is
   * waiting, so no longer than the node can be expected to need
   */
  public async verify(node: Pubkey, limit: number | 'quick' = VERIFY_TIMEOUT_MS): Promise<boolean> {
    const client = this.clients.get(node);
    if (!client) return false;
    const usual = this.roundTrips.get(node);
    const ms = limit !== 'quick' ? limit
      : usual === undefined ? QUICK_VERIFY_MOST_MS : Math.min(Math.max(usual * 4, QUICK_VERIFY_LEAST_MS), QUICK_VERIFY_MOST_MS);
    try {
      const rpc = await withTimeout(client, ms);
      const asked = Date.now();
      // A server from before pings says it doesn't know of them: it's there
      await withTimeout(rpc.call('peer.ping').catch((error: unknown) => {
        if (!(error instanceof RpcError)) throw error;
      }), ms);
      this.roundTrips.set(node, Date.now() - asked);
      return true;
    } catch {
      this.drop(node);
      return false;
    }
  }

  /** Have the relays, which carry what sets connections up, work again after the device was asleep or changed networks */
  public async wake(suspended: boolean): Promise<void> {
    await this.relays.wake?.(suspended);
  }

  /** Forget a node's connection, made or being made, so the next `rpc` dials afresh */
  public drop(node: Pubkey): void {
    const client = this.clients.get(node);
    this.clients.delete(node);
    this.states.value[node] = 'offline';
    delete this.relayedVia.value[node];
    this.peers?.get(node)?.close();
    this.peers?.abandon(node);
    void client?.then((rpc) => rpc.close(), () => {});
  }

  /**
   * Open a channel to a node: directly, or through its parent for a spawned child. Pass `via` when the
   * parent is already known; the mesh may not have the child's record yet, just after it's spawned.
   * Either way, through another server if this device can't connect directly
   */
  public async channel(node: Pubkey, label: string, via = this.mesh.view.value?.nodes.get(node)?.parent): Promise<Channel> {
    await this.remembered;
    const { routes } = this;
    if (!routes) throw new Error('Not signed in');
    const channel = await routes.open(node, label, via);
    if (label !== 'control' && !via && routes.relaysFor(node)) {
      const open = this.detours.get(node) ?? new Set();
      this.detours.set(node, open.add(channel));
      void channel.closed.then(() => open.delete(channel));
    }
    return channel;
  }

  private createRoutes(keys: DeviceKeys, peers: Peers): Routes {
    return new Routes({
      me: keys.device,
      peers,
      relays: () => relayNodes(this.mesh.view.value),
      neighbors: () => this.mesh.view.value?.neighbors ?? new Map(),
      headStartMs: (node) => (this.detoured.has(node) ? DETOURED_HEAD_START_MS : DIRECT_HEAD_START_MS),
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
    peers.onpeer = (peer) => void this.moveToDirect(peer.pubkey);
    peers.onup = (node) => {
      if (this.mesh.view.value?.nodes.has(node)) this.onup?.(node);
    };
    peers.start();
    return peers;
  }
}
