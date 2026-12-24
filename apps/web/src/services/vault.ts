import { ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import {
  KIND, now, openWithKeys, randomKey, readSkill, sealWithKey, skillHash, unwrapKeys, VAULT_TAG, vaultKeysTag, wrapKeys,
  type AgentSetup, type Event, type HarnessId, type HarnessLogin, type HomeFile, type McpServer, type Pubkey, type Relays, type Secret, type SkillFile, type SkillInfo, type StoredSkill,
  type Vault as VaultContents,
} from "@patisserie/core";

import type { BaseStorage } from "@/utils/base-storage";
import type { Connections } from "./connections";
import type { DeviceKeys, Identity } from "./identity";
import type { Mesh } from "./mesh";
import type { Server, Servers } from "./servers";
import { SkillFiles } from "./skill-files";

/** A harness sign-in under way on one of the servers */
export type PendingLogin = HarnessLogin & { serverId: Pubkey };

export type VaultDeps = {
  relays: Relays;
  identity: Identity;
  mesh: Mesh;
  servers: Servers;
  connections: Connections;
  /** Where skills' files are kept between starts (see SkillFiles) */
  skillStorage?: BaseStorage;
}

/** Who gets a skill, and where it came from: what the user can change without changing its files */
export type SkillOptions = Pick<SkillInfo, "folders" | "harnesses" | "disabled" | "source">;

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
  /** MCP servers agents are started with (see McpServer in @patisserie/core) */
  public mcpServers: Ref<McpServer[]> = ref([]);
  /** Skills agents are started with. Their files are in `skillFiles` */
  public skills: Ref<StoredSkill[]> = ref([]);
  public readonly skillFiles: SkillFiles;

  /** Which version of the vault this is: when it was sealed, as only a later one replaces it. 0 until one is read or saved */
  private revision: Ref<number> = ref(0);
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
    this.skillFiles = new SkillFiles({ relays: deps.relays, storage: deps.skillStorage });

    watch(this.identity.keys, (keys) => {
      this.stop?.();
      this.events.value = new Map();
      this.key.value = null;
      this.revision.value = 0;
      this.env.value = {};
      this.secrets.value = [];
      this.files.value = [];
      this.mcpServers.value = [];
      this.skills.value = [];
      this.skillFiles.clear();
      if (keys) this.start(keys);
    }, { immediate: true });

    // Read again whenever what's on the relays, or who counts as an admin, changes
    watch([this.events, this.mesh.view], () => this.read());

    watch(this.skills, (skills) => void this.skillFiles.want(skills));

    // A server with an older vault than ours gets it as soon as it's connected. Not a bridge: it runs nothing
    watch(() => [this.revision.value, this.skillFiles.files.value.size, this.skillFiles.complete, ...this.servers.workspaces.value.map((server) => `${server.id}:${server.state}:${server.info?.vaultRevision}:${server.info?.skillsRevision}:${server.info?.credentials.join()}:${server.info?.secrets?.join()}:${server.info?.files?.join()}`)].join(), () => {
      for (const server of this.servers.workspaces.value) if (this.lacksCredentials(server)) void this.push(server.id);
    });
  }

  /** Save the credentials (and secrets and files, when given; otherwise they stay as they are) and push them to every server */
  public async save(env: Record<string, string>, secrets: Secret[] = this.secrets.value, files: HomeFile[] = this.files.value): Promise<void> {
    await this.write({ env, secrets, files });
  }

  public async saveMcpServers(mcpServers: McpServer[]): Promise<void> {
    await this.write({ mcpServers });
  }

  /**
   * Save a skill: a new one, or in place of the one named `replaces`. Its name and description are its
   * SKILL.md's. Throws, saying why, when it can't be one
   */
  public async saveSkill(files: SkillFile[], options: SkillOptions = {}, replaces?: string): Promise<void> {
    const keys = this.requireKeys();
    const read = readSkill(files);
    if ("problem" in read) throw new Error(read.problem);
    const others = this.skills.value.filter((skill) => skill.name !== replaces);
    if (others.some((skill) => skill.name === read.name)) throw new Error(`There’s already a skill named ${read.name}`);
    const before = this.skills.value.find((skill) => skill.name === replaces);
    // The same files needn't be written again
    const same = before?.hash === skillHash(files) ? before : undefined;
    const stored = same ? { id: same.id, key: same.key, parts: same.parts, bytes: same.bytes, hash: same.hash } : await this.skillFiles.store(files, keys.device);
    const skills = [...others, { ...read, ...options, ...stored }].sort((a, b) => a.name.localeCompare(b.name));
    await this.write({ skills });
    // Only once nothing refers to it
    if (before && !same) await this.skillFiles.remove(before, keys.device);
  }

  /** Change who gets a skill: `options` in place of what it had, but for where it came from */
  public async updateSkill(name: string, options: Omit<SkillOptions, "source">): Promise<void> {
    await this.write({
      skills: this.skills.value.map((skill) => {
        if (skill.name !== name) return skill;
        const { folders: _folders, harnesses: _harnesses, disabled: _disabled, ...rest } = skill;
        return { ...rest, ...options };
      }),
    });
  }

  public async removeSkill(name: string): Promise<void> {
    const keys = this.requireKeys();
    const skill = this.skills.value.find((other) => other.name === name);
    if (!skill) return;
    await this.write({ skills: this.skills.value.filter((other) => other !== skill) });
    await this.skillFiles.remove(skill, keys.device);
  }

  /** Everything the vault holds */
  private contents(): Required<VaultContents> {
    return { env: this.env.value, secrets: this.secrets.value, files: this.files.value, mcpServers: this.mcpServers.value, skills: this.skills.value };
  }

  /** Save what's changed, the rest as it is, and push it to every server */
  private async write(changes: Partial<VaultContents>): Promise<void> {
    const keys = this.requireKeys();
    if (!this.key.value) await this.newKey(keys);
    const contents = { ...this.contents(), ...changes };
    const sealed = sealWithKey(VAULT_TAG, contents, keys.device, keys.account, this.key.value!, this.stamp(VAULT_TAG));
    await this.publish(sealed);
    this.revision.value = sealed.created_at;
    this.take(contents);
    await Promise.all(this.servers.workspaces.value.filter((server) => server.state === 'connected').map((server) => this.push(server.id)));
  }

  private take({ env, secrets, files, mcpServers, skills }: Required<VaultContents>): void {
    this.env.value = env;
    this.secrets.value = secrets;
    this.files.value = files;
    this.mcpServers.value = mcpServers;
    // Whoever follows the skills reads their files again: only when they've changed
    if (JSON.stringify(skills) !== JSON.stringify(this.skills.value)) this.skills.value = skills;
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
    if (this.key.value) await this.publish(wrapKeys(vaultKeysTag(device), [this.key.value], keys.device, device, keys.account, this.stamp(vaultKeysTag(device))));
  }

  /** After a device is revoked: a new key for the remaining ones, and the vault sealed again with it */
  public async rotate(): Promise<void> {
    const keys = this.requireKeys();
    if (!this.key.value) return;
    await this.newKey(keys);
    await this.publish(sealWithKey(VAULT_TAG, this.contents(), keys.device, keys.account, this.key.value, this.stamp(VAULT_TAG)));
  }

  public async push(serverId: Pubkey): Promise<void> {
    try {
      const { env, secrets, files, mcpServers } = this.contents();
      const setup: AgentSetup = { secrets, files };
      const { complete } = this.skillFiles;
      // A server from before them has no use for them, and skills can be large
      const capabilities = this.servers.workspaces.value.find((server) => server.id === serverId)?.info?.capabilities;
      if (!capabilities || capabilities.includes('mcp')) setup.mcpServers = mcpServers;
      if (!capabilities || capabilities.includes('skills')) setup.skills = this.skills.value.map(({ id: _id, key: _key, parts: _parts, bytes: _bytes, ...skill }) => {
        const files = this.skillFiles.files.value.get(skill.hash);
        return files ? { ...skill, files } : skill;
      });
      const revision = this.revision.value;
      await (await this.connections.rpc(serverId)).call('creds.push', { env, ...setup, revision, ...(complete ? { skillsRevision: revision } : {}) });
      await this.servers.refresh(serverId);
    } catch {
      // Offline; it gets them when it next connects
    }
  }

  /**
   * Whether a server's vault is older than ours, by the version it says it has. Only older: a newer one
   * came from another device, and two devices would otherwise push theirs back and forth.
   *
   * A server from before versions is asked for by name, so one with an old value under the same name
   * isn't noticed. One from before secrets or files (none in its info) can't take them, so isn't
   * counted as lacking them
   */
  private lacksCredentials(server: Server): boolean {
    const info = server.info;
    if (server.state !== 'connected' || !info) return false;
    if (info.vaultRevision !== undefined) {
      if (info.vaultRevision !== this.revision.value) return info.vaultRevision < this.revision.value;
      // The same vault, but it was pushed by an app from before MCP servers and skills, or before this
      // one had read every skill's files, or the server couldn't take them then
      return info.skillsRevision !== undefined && info.skillsRevision < this.revision.value && this.skillFiles.complete;
    }
    return Object.keys(this.env.value).some((name) => !info.credentials.includes(name))
      || (info.secrets !== undefined && this.secrets.value.some((secret) => !info.secrets!.includes(secret.name)))
      || (info.files !== undefined && this.files.value.some((file) => !info.files!.includes(file.path)));
  }

  /** A new vault key, wrapped for every admin device and for the account (so its 24 words can recover it) */
  private async newKey(keys: DeviceKeys): Promise<void> {
    this.key.value = randomKey();
    const recipients = new Set([keys.device.pubkey, keys.account, ...this.mesh.devices.value.map((device) => device.id)]);
    await Promise.all([...recipients].map((recipient) =>
      this.publish(wrapKeys(vaultKeysTag(recipient), [this.key.value!], keys.device, recipient, keys.account, this.stamp(vaultKeysTag(recipient))))));
  }

  /** Publish, and remember it as the newest in its slot */
  private async publish(event: Event): Promise<void> {
    this.hold(event);
    await this.relays.publish(event);
  }

  /**
   * A timestamp newer than whatever any admin put in the slot (see sealWithKey): the newest is the one
   * that counts, so with another device's clock ahead of ours, ours would be passed over
   */
  private stamp(d: string): number {
    const held = this.fromAdmins().find((event) => event.tags.some(([name, value]) => name === 'd' && value === d));
    return Math.max(now(), (held?.created_at ?? 0) + 1);
  }

  /** The events held that count, newest first. Two from the same second go by their ids, so every device picks the same one */
  private fromAdmins(): Event[] {
    const me = this.identity.keys.value?.device.pubkey;
    const view = this.mesh.view.value;
    return [...this.events.value.values()]
      .filter((event) => event.pubkey === me || view?.isAdmin(event.pubkey))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1));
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
    if (!keys || !this.mesh.view.value) return;
    const newestFirst = this.fromAdmins();
    const isVault = (event: Event) => event.tags.some(([name, value]) => name === 'd' && value === VAULT_TAG);

    const wrapped = newestFirst.filter((event) => !isVault(event)).flatMap((event) => unwrapKeys(event, keys.device)?.keys ?? []);
    if (wrapped.length === 0) return;
    this.key.value = wrapped[0]!;
    const vaults = newestFirst.filter(isVault).flatMap((event) => openWithKeys<VaultContents>(event, wrapped) ?? []);
    const newest = vaults[0];
    if (!newest) return;
    this.revision.value = newest.at;
    const { env, secrets = [], files = [] } = newest.payload;
    this.take({
      env, secrets, files,
      // An app from before them leaves them out when it saves, which isn't to say there are none: the newest vault that has them says
      mcpServers: vaults.find(({ payload }) => payload.mcpServers)?.payload.mcpServers ?? this.mcpServers.value,
      skills: vaults.find(({ payload }) => payload.skills)?.payload.skills ?? this.skills.value,
    });
  }

  private requireKeys(): DeviceKeys {
    const keys = this.identity.keys.value;
    if (!keys) throw new Error('Not signed in');
    return keys;
  }
}
