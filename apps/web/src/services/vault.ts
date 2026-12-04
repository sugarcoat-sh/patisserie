import { ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import {
  KIND, now, openWithKeys, randomKey, sealWithKey, unwrapKeys, VAULT_TAG, vaultKeysTag, wrapKeys,
  type Event, type HarnessId, type HarnessLogin, type HomeFile, type Pubkey, type Relays, type Secret, type Vault as VaultContents,
} from "@patisserie/core";

import type { Connections } from "./connections";
import type { DeviceKeys, Identity } from "./identity";
import type { Mesh } from "./mesh";
import type { Server, Servers } from "./servers";

/** A harness sign-in under way on one of the servers */
export type PendingLogin = HarnessLogin & { serverId: Pubkey };

export type VaultDeps = {
  relays: Relays;
  identity: Identity;
  mesh: Mesh;
  servers: Servers;
  connections: Connections;
}

/**
 * The credential vault (see @patisserie/core vault): the secrets harnesses run with, readable by every
 * admin device and no node. Admins push its contents to their servers, which pass them on to the
 * containers they start.
 */
export class Vault {
  public readonly relays: Relays;
  public readonly identity: Identity;
  public readonly mesh: Mesh;
  public readonly servers: Servers;
  public readonly connections: Connections;

  /** The credentials, as environment variables */
  public env: Ref<Record<string, string>> = ref({});
  /** Secrets agents use without seeing them in their environment (see Secret in @patisserie/core) */
  public secrets: Ref<Secret[]> = ref([]);
  /** Files put in thread containers' home folders, such as harness config (see HomeFile in @patisserie/core) */
  public files: Ref<HomeFile[]> = ref([]);

  private key: ShallowRef<Uint8Array | null> = shallowRef(null);
  /** The newest vault record and key wraps for us, per author; which count depends on who is an admin */
  private events: ShallowRef<Map<string, Event>> = shallowRef(new Map());
  private stop: (() => void) | null = null;

  public constructor(deps: VaultDeps) {
    this.relays = deps.relays;
    this.identity = deps.identity;
    this.mesh = deps.mesh;
    this.servers = deps.servers;
    this.connections = deps.connections;

    watch(this.identity.keys, (keys) => {
      this.stop?.();
      this.events.value = new Map();
      this.key.value = null;
      this.env.value = {};
      this.secrets.value = [];
      this.files.value = [];
      if (keys) this.start(keys);
    }, { immediate: true });

    // Read again whenever what's on the relays, or who counts as an admin, changes
    watch([this.events, this.mesh.view], () => this.read());

    // A server missing any of the vault's credentials gets them as soon as it's connected. Not a bridge: it runs nothing
    watch(() => this.servers.workspaces.value.map((server) => `${server.id}:${server.state}:${server.info?.credentials.join()}:${server.info?.secrets?.join()}:${server.info?.files?.join()}`).join(), () => {
      for (const server of this.servers.workspaces.value) if (this.lacksCredentials(server)) void this.push(server.id);
    });
  }

  /** Save the credentials (and secrets and files, when given; otherwise they stay as they are) and push them to every server */
  public async save(env: Record<string, string>, secrets: Secret[] = this.secrets.value, files: HomeFile[] = this.files.value): Promise<void> {
    const keys = this.requireKeys();
    if (!this.key.value) await this.newKey(keys);
    await this.publish(sealWithKey(VAULT_TAG, { env, secrets, files } satisfies VaultContents, keys.device, keys.account, this.key.value!, this.stamp(keys.device.pubkey, VAULT_TAG)));
    this.env.value = env;
    this.secrets.value = secrets;
    this.files.value = files;
    await Promise.all(this.servers.workspaces.value.filter((server) => server.state === 'connected').map((server) => this.push(server.id)));
  }

  /** Connected servers that can sign this harness in */
  public loginServers(harness: HarnessId): Server[] {
    return this.servers.servers.value.filter((server) =>
      server.state === 'connected' && server.info?.harnesses.some((info) => info.id === harness && info.canLogin));
  }

  /** A connected server that can sign this harness in, if there is one */
  public loginServer(harness: HarnessId): Server | undefined {
    return this.loginServers(harness)[0];
  }

  /** Servers that say this harness is signed in on them */
  public signedInOn(harness: HarnessId): Server[] {
    return this.servers.servers.value.filter((server) => server.info?.harnesses.some((info) => info.id === harness && info.authed));
  }

  /**
   * Sign a harness in through a server (the first that can, unless one is named). The user opens
   * the link it returns, then either brings back a code for `finishLogin`, or types in the login's
   * `userCode` there while `finishLogin` waits
   */
  public async startLogin(harness: HarnessId, serverId?: Pubkey): Promise<PendingLogin> {
    const server = serverId ? this.loginServers(harness).find((candidate) => candidate.id === serverId) : this.loginServer(harness);
    if (!server) throw new Error('No connected server can sign it in. Connect one first.');
    const login = await (await this.connections.rpc(server.id)).call('harness.login', { harness });
    return { ...login, serverId: server.id };
  }

  /** Save one secret (in place of any of the same name), and push it to every server */
  public async saveSecret(secret: Secret): Promise<void> {
    await this.save(this.env.value, [...this.secrets.value.filter((other) => other.name !== secret.name), secret]);
  }

  /**
   * Finish signing in. Credentials it produced are saved like any other: in the vault, pushed to
   * every server. A harness that keeps its own sign-in (Codex) produces none; it's signed in on that server
   */
  public async finishLogin(login: PendingLogin, code?: string): Promise<void> {
    const { env } = await (await this.connections.rpc(login.serverId)).call('harness.login.finish', { loginId: login.loginId, code });
    if (Object.keys(env).length > 0) await this.save({ ...this.env.value, ...env });
    await this.servers.refresh(login.serverId);
  }

  public cancelLogin(login: PendingLogin): void {
    void this.connections.rpc(login.serverId).then((rpc) => rpc.call('harness.login.cancel', { loginId: login.loginId })).catch(() => {});
  }

  /** Let another admin device read the vault */
  public async shareWith(device: Pubkey): Promise<void> {
    const keys = this.requireKeys();
    if (this.key.value) await this.publish(wrapKeys(vaultKeysTag(device), [this.key.value], keys.device, device, keys.account, this.stamp(keys.device.pubkey, vaultKeysTag(device))));
  }

  /** After a device is revoked: a new key for the remaining ones, and the vault sealed again with it */
  public async rotate(): Promise<void> {
    const keys = this.requireKeys();
    if (!this.key.value) return;
    await this.newKey(keys);
    await this.publish(sealWithKey(VAULT_TAG, { env: this.env.value, secrets: this.secrets.value, files: this.files.value } satisfies VaultContents, keys.device, keys.account, this.key.value, this.stamp(keys.device.pubkey, VAULT_TAG)));
  }

  public async push(serverId: Pubkey): Promise<void> {
    try {
      await (await this.connections.rpc(serverId)).call('creds.push', { env: this.env.value, secrets: this.secrets.value, files: this.files.value });
      await this.servers.refresh(serverId);
    } catch {
      // Offline; it gets them when it next connects
    }
  }

  /** A server from before secrets or files (none in its info) can't take them, so isn't counted as lacking them */
  private lacksCredentials(server: Server): boolean {
    const info = server.info;
    if (server.state !== 'connected' || !info) return false;
    return Object.keys(this.env.value).some((name) => !info.credentials.includes(name))
      || (info.secrets !== undefined && this.secrets.value.some((secret) => !info.secrets!.includes(secret.name)))
      || (info.files !== undefined && this.files.value.some((file) => !info.files!.includes(file.path)));
  }

  /** A new vault key, wrapped for every admin device and for the account (so its 24 words can recover it) */
  private async newKey(keys: DeviceKeys): Promise<void> {
    this.key.value = randomKey();
    const recipients = new Set([keys.device.pubkey, keys.account, ...this.mesh.devices.value.map((device) => device.id)]);
    await Promise.all([...recipients].map((recipient) =>
      this.publish(wrapKeys(vaultKeysTag(recipient), [this.key.value!], keys.device, recipient, keys.account, this.stamp(keys.device.pubkey, vaultKeysTag(recipient))))));
  }

  /** Publish, and remember it as the newest in its slot */
  private async publish(event: Event): Promise<void> {
    this.hold(event);
    await this.relays.publish(event);
  }

  /** A timestamp newer than whatever the slot holds (see sealWithKey) */
  private stamp(author: Pubkey, d: string): number {
    return Math.max(now(), (this.events.value.get(`${author}:${d}`)?.created_at ?? 0) + 1);
  }

  private start(keys: DeviceKeys): void {
    const filter = { kinds: [KIND.record], '#p': [keys.account], '#d': [VAULT_TAG, vaultKeysTag(keys.device.pubkey)] };
    this.stop = this.relays.subscribe(filter, (event) => this.hold(event));
  }

  /** Keep the newest event per author and slot. Wraps for other devices are kept too, for their timestamps */
  private hold(event: Event): void {
    const id = `${event.pubkey}:${event.tags.find(([name]) => name === 'd')?.[1]}`;
    const held = this.events.value.get(id);
    if (held && held.created_at >= event.created_at) return;
    this.events.value = new Map(this.events.value).set(id, event);
  }

  /** Only admins' words count: the newest key an admin wrapped for us, and the newest vault an admin wrote */
  private read(): void {
    const keys = this.identity.keys.value;
    const view = this.mesh.view.value;
    if (!keys || !view) return;
    const byAdmin = (event: Event) => event.pubkey === keys.device.pubkey || view.isAdmin(event.pubkey);
    const newestFirst = [...this.events.value.values()].filter(byAdmin).sort((a, b) => b.created_at - a.created_at);
    const isVault = (event: Event) => event.tags.some(([name, value]) => name === 'd' && value === VAULT_TAG);

    const wrapped = newestFirst.filter((event) => !isVault(event)).flatMap((event) => unwrapKeys(event, keys.device)?.keys ?? []);
    if (wrapped.length === 0) return;
    this.key.value = wrapped[0]!;
    for (const event of newestFirst.filter(isVault)) {
      const opened = openWithKeys<VaultContents>(event, wrapped);
      if (opened) {
        this.env.value = opened.payload.env;
        this.secrets.value = opened.payload.secrets ?? [];
        this.files.value = opened.payload.files ?? [];
        return;
      }
    }
  }

  private requireKeys(): DeviceKeys {
    const keys = this.identity.keys.value;
    if (!keys) throw new Error('Not signed in');
    return keys;
  }
}
