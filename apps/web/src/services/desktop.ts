import { computed, ref, shallowRef, watch, type ComputedRef, type Ref, type ShallowRef } from "vue";

import type { Identity } from "./identity";
import type { Mesh } from "./mesh";
import type { Settings } from "./settings";

/*
 * The desktop app's API (window.patisserieDesktop, from desktop/src-tauri/src/bridge.js). A copy of desktop/src/shared/api.ts: change both together.
 */
export type RuntimeId = 'apple' | 'docker' | 'host';
export type RuntimeStatus = { id: RuntimeId; available: boolean; reason?: string; version?: string };
export type HarnessId = 'claude' | 'codex' | 'pi' | 'antigravity';
export type LocalServerSpec = { id: string; name: string; runtime: RuntimeId; workspace: string; autoStart: boolean; harnesses?: HarnessId[] };
export type LocalServerStatus = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';
export type LocalServer = LocalServerSpec & {
  harnesses: HarnessId[];
  status: LocalServerStatus;
  pubkey?: string;
  fingerprint?: string;
  adopted?: boolean;
  error?: string;
  activity?: string;
};
export type DesktopAccount = { pubkey: string; relays: string[] };
export type UpdateStatus = 'off' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error';
export type UpdateState = { status: UpdateStatus; current: string; version?: string; progress?: number; reason?: string; error?: string; checkedAt?: number };
export type EnvironmentStatus = 'missing' | 'installing' | 'ready' | 'error';
export type EnvironmentState = {
  status: EnvironmentStatus;
  version?: string;
  harnesses: HarnessId[];
  step?: string;
  progress?: number;
  error?: string;
  update?: string;
  unavailable?: string;
};
export type DesktopState = { account: DesktopAccount | null; servers: LocalServer[]; environment: EnvironmentState; update: UpdateState; platform: string; hostname: string; home: string; api?: number };
export type NewLocalServer = Omit<LocalServerSpec, 'id' | 'harnesses'> & { harnesses: HarnessId[] };
export type ServerPatch = Partial<Pick<LocalServerSpec, 'name' | 'autoStart' | 'harnesses'>>;
export type DesktopApi = {
  state(): Promise<DesktopState>;
  onState(listener: (state: DesktopState) => void): () => void;
  setAccount(account: DesktopAccount | null): Promise<void>;
  detectRuntimes(): Promise<RuntimeStatus[]>;
  installEnvironment(harnesses: HarnessId[]): Promise<void>;
  updateEnvironment(): Promise<void>;
  addServer(server: NewLocalServer): Promise<LocalServer>;
  updateServer(id: string, patch: ServerPatch): Promise<void>;
  removeServer(id: string): Promise<void>;
  startServer(id: string): Promise<void>;
  stopServer(id: string): Promise<void>;
  logs(id: string): Promise<string>;
  chooseFolder(start?: string): Promise<string | null>;
  showInFolder(path: string): Promise<void>;
  /** API 3 on */
  revealPath?(path: string): Promise<void>;
  openPath?(path: string): Promise<void>;
  checkForUpdates(): Promise<void>;
  installUpdate(): Promise<void>;
};

declare global {
  interface Window {
    patisserieDesktop?: DesktopApi;
  }
}

export type DesktopDeps = {
  identity: Identity;
  mesh: Mesh;
  settings: Settings;
};

/**
 * Running in the desktop app: the servers on this computer. It tells the desktop app which account
 * they belong to (and its relays), and adopts each one as soon as it advertises: they're this
 * device's own, so there's no code to compare. Each gets a spawn grant for its workspace.
 */
export class Desktop {
  public readonly identity: Identity;
  public readonly mesh: Mesh;
  public readonly settings: Settings;

  /** In the desktop app at all? */
  public readonly available: boolean;
  public state: ShallowRef<DesktopState | null> = shallowRef(null);
  public servers: ComputedRef<LocalServer[]> = computed(() => this.state.value?.servers ?? []);
  /** Servers on this computer, by node pubkey */
  public local: ComputedRef<Set<string>> = computed(() => new Set(this.servers.value.flatMap((server) => (server.pubkey ? [server.pubkey] : []))));
  public runtimes: Ref<RuntimeStatus[] | null> = ref(null);
  /** The app's own updates */
  public appUpdate: ComputedRef<UpdateState | null> = computed(() => this.state.value?.update ?? null);
  /** The local environment servers run on: installed when the first one is added, and updated on its own */
  public environment: ComputedRef<EnvironmentState | null> = computed(() => this.state.value?.environment ?? null);

  private readonly api: DesktopApi | null;
  private readonly adopting = new Set<string>();

  public constructor(deps: DesktopDeps) {
    this.identity = deps.identity;
    this.mesh = deps.mesh;
    this.settings = deps.settings;
    this.api = typeof window !== 'undefined' ? window.patisserieDesktop ?? null : null;
    this.available = this.api !== null;
    if (!this.api) return;

    this.api.onState((state) => (this.state.value = state));
    void this.api.state().then((state) => (this.state.value = state));

    // The account (and relays) servers advertise to: this device's, once signed in
    watch(
      () => {
        const keys = this.identity.keys.value;
        return keys ? JSON.stringify({ pubkey: keys.account, relays: this.settings.relays.value }) : null;
      },
      (account) => void this.api!.setAccount(account ? JSON.parse(account) : null),
      { immediate: true },
    );

    // Our own servers, adopted the moment they advertise
    watch([this.mesh.available, this.servers], () => void this.adoptLocal(), { immediate: true });
  }

  public get platform(): string {
    return this.state.value?.platform ?? '';
  }

  public async detectRuntimes(): Promise<RuntimeStatus[]> {
    const runtimes = await this.require().detectRuntimes();
    this.runtimes.value = runtimes;
    return runtimes;
  }

  /** Installs whatever it needs that isn't yet (the environment, its harnesses), then adds and starts it */
  public add(server: NewLocalServer): Promise<LocalServer> {
    return this.require().addServer(server);
  }

  public installEnvironment(harnesses: HarnessId[]): Promise<void> {
    return this.require().installEnvironment(harnesses);
  }

  /** The newer environment: servers stop, and start again on it */
  public updateEnvironment(): Promise<void> {
    return this.require().updateEnvironment();
  }

  public update(id: string, patch: ServerPatch): Promise<void> {
    return this.require().updateServer(id, patch);
  }

  /** Stop it, remove its thread containers and data, and take it out of the mesh */
  public async remove(id: string): Promise<void> {
    const server = this.servers.value.find((entry) => entry.id === id);
    await this.require().removeServer(id);
    if (!server?.pubkey) return;
    this.mesh.forgetAdvert(server.pubkey);
    if (this.mesh.view.value?.nodes.has(server.pubkey)) await this.mesh.remove(server.pubkey);
  }

  public start(id: string): Promise<void> {
    return this.require().startServer(id);
  }

  public stop(id: string): Promise<void> {
    return this.require().stopServer(id);
  }

  public logs(id: string): Promise<string> {
    return this.require().logs(id);
  }

  public chooseFolder(start?: string): Promise<string | null> {
    return this.require().chooseFolder(start);
  }

  public showInFolder(path: string): Promise<void> {
    return this.require().showInFolder(path);
  }

  /** Whether this app can show files in the file manager (API 3 on) */
  public get canRevealFiles(): boolean {
    return this.available && (this.state.value?.api ?? 0) >= 3 && Boolean(window.patisserieDesktop?.revealPath);
  }

  /** Whether this app can run the Antigravity CLI on its servers (API 4 on): an older one refuses it */
  public get knowsAntigravity(): boolean {
    return this.available && (this.state.value?.api ?? 0) >= 4;
  }

  /** Show a file on this computer in the file manager */
  public revealPath(path: string): Promise<void> {
    const api = this.require();
    if (!api.revealPath) return api.showInFolder(path.replace(/\/[^/]*$/, '') || '/');
    return api.revealPath(path);
  }

  /** Open a file on this computer in its own app */
  public openPath(path: string): Promise<void> {
    const api = this.require();
    return api.openPath ? api.openPath(path) : api.showInFolder(path);
  }

  /** The app's updates and the environment's */
  public checkForUpdates(): Promise<void> {
    return this.require().checkForUpdates();
  }

  /** Stops this computer's servers (and their threads) and restarts into the new version */
  public installUpdate(): Promise<void> {
    return this.require().installUpdate();
  }

  private async adoptLocal(): Promise<void> {
    if (!this.mesh.view.value) return;
    for (const advert of this.mesh.available.value) {
      const server = this.servers.value.find((entry) => entry.pubkey === advert.pubkey);
      if (!server || this.adopting.has(advert.pubkey)) continue;
      this.adopting.add(advert.pubkey);
      const workspace = server.workspace.replace(/\/+$/, '');
      try {
        await this.mesh.adopt(advert, { allowSpawn: true, scope: { paths: [workspace, `${workspace}/*`] } });
      } catch (error) {
        console.warn(`Couldn’t adopt ${server.name}:`, error);
      } finally {
        this.adopting.delete(advert.pubkey);
      }
    }
  }

  private require(): DesktopApi {
    if (!this.api) throw new Error('Only in the desktop app');
    return this.api;
  }
}
