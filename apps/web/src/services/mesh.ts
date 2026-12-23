import { computed, shallowRef, watch, type ComputedRef, type ShallowRef } from "vue";
import {
  ADVERT_INTERVAL_SECONDS, advertFilter, fingerprint, MeshSync, now, readAdvert,
  type Keypair, type LinkRequest, type MeshRecords, type MeshView, type NodeRecord, type Pubkey, type Relays, type Scope, type SeenAdvert, type Signed,
} from "@patisserie/core";

import type { BaseStorage } from "@/utils/base-storage";
import { thisDeviceName, type Device, type DeviceKeys, type Identity } from "./identity";

export type MeshDeps = {
  relays: Relays;
  identity: Identity;
  /** Where the mesh's records are kept between starts, so servers can be reached before the relays have answered */
  storage?: BaseStorage;
}

/** An advert this old means the node has gone quiet */
const ADVERT_STALE_SECONDS = 3 * ADVERT_INTERVAL_SECONDS;
/** How long the records kept here may take to read before the relays are asked without them */
const KEPT_WAIT_MS = 500;
/** Records come in a burst: they're kept this long after the first */
const KEEP_DELAY_MS = 2_000;

/** What's kept between starts. `relays`: the ones it came from */
type KeptRecords = MeshRecords & { relays?: string };

export type MeshLink = { from: NodeRecord; to: NodeRecord };

/** The account's mesh, live: adopted nodes, admin devices, links, and nodes waiting to be adopted */
export class Mesh {
  public readonly relays: Relays;
  public readonly identity: Identity;

  public view: ShallowRef<MeshView | null> = shallowRef(null);

  /** Nodes advertising to this account that nobody has adopted yet, newest first */
  public available: ComputedRef<SeenAdvert[]> = computed(() =>
    [...this.adverts.value.values()]
      .filter((advert) => !this.view.value?.nodes.has(advert.pubkey) && now() - advert.seenAt < ADVERT_STALE_SECONDS)
      .sort((a, b) => b.seenAt - a.seenAt),
  );

  /** This account's admin devices */
  public devices: ComputedRef<Device[]> = computed(() => {
    const me = this.identity.keys.value?.device.pubkey;
    return [...this.view.value?.admins.values() ?? []].map((grant) => ({
      id: grant.subject,
      name: grant.name ?? (grant.subject === me ? thisDeviceName() : `Device ${fingerprint(grant.subject)}`),
      current: grant.subject === me,
    }));
  });

  /** Who may SSH into whom */
  public links: ComputedRef<MeshLink[]> = computed(() => {
    const view = this.view.value;
    if (!view) return [];
    return [...view.links].flatMap(([from, targets]) => [...targets].flatMap((to) => {
      const [fromNode, toNode] = [view.nodes.get(from), view.nodes.get(to)];
      return fromNode && toNode ? [{ from: fromNode, to: toNode }] : [];
    }));
  });

  /** Nodes asking for a link, waiting for an answer */
  public linkRequests: ComputedRef<Signed<LinkRequest>[]> = computed(() => this.view.value?.linkRequests ?? []);

  private adverts: ShallowRef<Map<Pubkey, SeenAdvert>> = shallowRef(new Map());
  private readonly storage?: BaseStorage;
  private sync: MeshSync | null = null;
  private keeping: ReturnType<typeof setTimeout> | undefined;
  private stopAdverts: (() => void) | null = null;

  public constructor(deps: MeshDeps) {
    this.relays = deps.relays;
    this.identity = deps.identity;
    this.storage = deps.storage;

    // Follow whoever is signed in
    watch(this.identity.keys, (keys) => {
      this.stop();
      if (keys) this.start(keys);
    }, { immediate: true });
  }

  /**
   * Adopt a node: record it in the mesh, hand it the mesh key so it can read the mesh (and so accept
   * our connections), and optionally let it start thread containers (in the folders `scope` allows).
   */
  public async adopt(advert: SeenAdvert, { allowSpawn, scope }: { allowSpawn: boolean; scope?: Scope }): Promise<void> {
    const sync = this.requireSync();
    await sync.publish({ type: 'node', subject: advert.pubkey, name: advert.name, capabilities: advert.capabilities, tags: [], sshKey: advert.sshKey });
    if (allowSpawn) await sync.publish({ type: 'delegation', subject: advert.pubkey, role: 'spawner', ...(scope ? { scope } : {}) });
    await sync.shareKey(advert.pubkey);
  }

  /** Stop listing a node's advert (it was removed, and its last advert would otherwise linger until stale) */
  public forgetAdvert(node: Pubkey): void {
    if (!this.adverts.value.has(node)) return;
    const adverts = new Map(this.adverts.value);
    adverts.delete(node);
    this.adverts.value = adverts;
  }

  /** Revoke a node: every peer stops accepting it, and a new mesh key keeps it out of what comes next */
  public async remove(node: Pubkey): Promise<void> {
    const sync = this.requireSync();
    await sync.publish({ type: 'revocation', subject: node, at: now() });
    await sync.rotate();
  }

  /** Let a node start thread containers (or stop it) */
  public async setSpawnGrant(node: Pubkey, allowed: boolean): Promise<void> {
    const sync = this.requireSync();
    // Withdrawn by replacing the grant with one that has already expired; revoking would remove the node itself
    await sync.publish({ type: 'delegation', subject: node, role: 'spawner', ...(allowed ? {} : { expires: now() }) });
  }

  public async link(from: Pubkey, to: Pubkey): Promise<void> {
    await this.requireSync().publish({ type: 'link', from, to });
  }

  /** Remove a link, or turn down a request for one */
  public async unlink(from: Pubkey, to: Pubkey): Promise<void> {
    await this.requireSync().publish({ type: 'unlink', from, to });
  }

  /** Appoint a device as an admin. Only the account key can */
  public async addDevice(device: Pubkey, name: string, accountKey: Keypair): Promise<void> {
    const sync = this.requireSync();
    await sync.publish({ type: 'delegation', subject: device, role: 'admin', name }, accountKey);
    await sync.shareKey(device);
  }

  /**
   * Whether the mesh, as the relays hold it, has lost the record that makes this device an admin (it
   * was only on a relay that's gone, say). Until it's written again, nodes won't take this device's word
   */
  public lostThisDevice: ComputedRef<boolean> = computed(() => {
    const me = this.identity.keys.value?.device.pubkey;
    return Boolean(me && this.view.value && !this.view.value.isAdmin(me));
  });

  /** Write this device's admin record again, and its copy of the mesh key. Only the account key can */
  public async restoreThisDevice(accountKey: Keypair): Promise<void> {
    const me = this.identity.keys.value?.device.pubkey;
    if (!me) throw new Error('Not signed in');
    await this.addDevice(me, thisDeviceName(), accountKey);
  }

  /** Revoke a device and rotate the mesh key. Only the account key can */
  public async removeDevice(device: Pubkey, accountKey: Keypair): Promise<void> {
    const sync = this.requireSync();
    await sync.publish({ type: 'revocation', subject: device, at: now() }, accountKey);
    await sync.rotate();
  }

  /** Re-read the mesh from the relays */
  public async refresh(): Promise<void> {
    await this.sync?.refresh();
  }

  private start(keys: DeviceKeys): void {
    const sync = this.sync = new MeshSync({ relays: this.relays, me: keys.device, account: keys.account, meshKeys: keys.meshKeys });
    let kept = 0;
    this.sync.onchange = (view) => {
      this.view.value = view;
      if (!this.storage || sync.revision === kept || this.keeping !== undefined) return;
      this.keeping = setTimeout(() => {
        this.keeping = undefined;
        kept = sync.revision;
        // Not kept (no room, say): the next start waits for the relays
        this.storage!.set(keys.device.pubkey, { ...sync.kept(), relays: this.relayList() } satisfies KeptRecords).catch(() => {});
      }, KEEP_DELAY_MS);
    };
    this.follow(sync, keys.device.pubkey);

    const filter = { ...advertFilter(keys.account), since: now() - ADVERT_STALE_SECONDS };
    this.stopAdverts = this.relays.subscribe(filter, (event) => {
      const advert = readAdvert(event);
      const held = advert && this.adverts.value.get(advert.pubkey);
      if (!advert || (held && held.seenAt >= advert.seenAt)) return;
      this.adverts.value = new Map(this.adverts.value).set(advert.pubkey, advert);
    });
  }

  /** Start from the records kept here, when there are any, so the relays need only send what's new */
  private follow(sync: MeshSync, device: Pubkey): void {
    if (!this.storage) return sync.start();
    let started = false;
    const start = (kept?: KeptRecords | null) => {
      if (this.sync !== sync) return;
      if (started) {
        if (kept) sync.restore(kept);
        return;
      }
      started = true;
      clearTimeout(late);
      // Relays that weren't among those last read may hold what those didn't
      sync.start(kept ? { ...kept, readAt: kept.relays === this.relayList() ? kept.readAt : undefined } : undefined);
    };
    const late = setTimeout(start, KEPT_WAIT_MS);
    this.storage.get(device).then(start, () => start());
  }

  private relayList(): string {
    return [...this.relays.urls ?? []].sort().join();
  }

  private stop(): void {
    this.sync?.stop();
    clearTimeout(this.keeping);
    this.keeping = undefined;
    this.stopAdverts?.();
    this.sync = null;
    this.view.value = null;
    this.adverts.value = new Map();
  }

  private requireSync(): MeshSync {
    if (!this.sync) throw new Error('Not signed in');
    return this.sync;
  }
}
