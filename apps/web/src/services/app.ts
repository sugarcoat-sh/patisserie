import { StorageLocalStorage } from "@/utils/storage-local-storage";
import { StorageIndexedDB } from "@/utils/storage-indexed-db";
import { RelayPool } from "@patisserie/core";
import { Settings } from "./settings";
import { Threads } from "./threads";
import { Messages } from "./messages";
import { Servers } from "./servers";
import { Composer } from "./composer";
import { Dictation } from "./dictation";
import { Navigation, type NavigationDeps } from "./navigation";
import { Identity } from "./identity";
import { Mesh } from "./mesh";
import { Connections } from "./connections";
import { Vault } from "./vault";
import { Pairing } from "./pairing";
import { Folders } from "./folders";
import { Limits } from "./limits";
import { UsageStats } from "./usage";
import { Files } from "./files";
import { Desktop } from "./desktop";
import { Dev } from "./dev";
import { Perf } from "./perf";
import { Nostr } from "./nostr";
import { Notifications } from "./notifications";
import { watchInUse } from "@/lib/in-use";
import { pushBrowser } from "@/lib/push-browser";
import type { SpeechEngine } from "@/lib/dictation/engine";
import type { PageName } from "@/scene";
import { computed, inject, watch } from "vue";

export type AppDeps = {
  settings: Settings;
  identity: Identity;
  mesh: Mesh;
  connections: Connections;
  servers: Servers;
  vault: Vault;
  pairing: Pairing;
  threads: Threads;
  folders: Folders;
  limits: Limits;
  usage: UsageStats;
  files: Files;
  messages: Messages;
  composer: Composer;
  dictation: Dictation;
  navigation: Navigation<PageName>;
  dev: Dev;
  perf: Perf;
  desktop: Desktop;
  nostr: Nostr;
  notifications: Notifications;
}

export class App {
  public settings: Settings;
  public identity: Identity;
  public mesh: Mesh;
  public connections: Connections;
  public servers: Servers;
  public vault: Vault;
  public pairing: Pairing;
  public threads: Threads;
  public folders: Folders;
  /** How much of each harness's subscription is used, as the servers report it */
  public limits: Limits;
  /** What every turn used, as each server recorded it */
  public usage: UsageStats;
  /** Files on threads' nodes: the viewer, file links, what turns changed */
  public files: Files;
  public messages: Messages;
  public composer: Composer;
  /** Speech to text into the composer, on this device */
  public dictation: Dictation;
  public navigation: Navigation<PageName>;
  public dev: Dev;
  /** Developer mode's performance HUD: frame rate and how smoothly each animation ran */
  public perf: Perf;
  /** The desktop app's servers on this computer (`available` is false in a browser) */
  public desktop: Desktop;
  /** How the relays are treating this device, and what went to and from them */
  public nostr: Nostr;
  /** Notifications on this device when a thread is done or needs the user */
  public notifications: Notifications;

  public constructor(deps: AppDeps) {
    this.settings = deps.settings;
    this.identity = deps.identity;
    this.mesh = deps.mesh;
    this.connections = deps.connections;
    this.servers = deps.servers;
    this.vault = deps.vault;
    this.pairing = deps.pairing;
    this.threads = deps.threads;
    this.folders = deps.folders;
    this.limits = deps.limits;
    this.usage = deps.usage;
    this.files = deps.files;
    this.messages = deps.messages;
    this.composer = deps.composer;
    this.dictation = deps.dictation;
    this.navigation = deps.navigation;
    this.dev = deps.dev;
    this.perf = deps.perf;
    this.desktop = deps.desktop;
    this.nostr = deps.nostr;
    this.notifications = deps.notifications;
  }

  /** Sign this device out, and start the app over: that clears what it kept of the account (see `from`), and what's in memory */
  public async signOut(): Promise<void> {
    await this.notifications.signOut();
    await this.identity.signOut();
    window.location.reload();
  }

  /** `scene` and `pages` come from main.ts, so services never import page components, and so does `speech`, which brings a worker of its own */
  static async from(scene: Omit<NavigationDeps<PageName>, 'isDesktop'>, speech?: SpeechEngine): Promise<App> {
    const settingsStorage = new StorageLocalStorage('settings');
    const settings = await Settings.from({ storage: settingsStorage });

    // One pool for everything: signaling, mesh records and adverts
    const relays = new RelayPool(settings.relays.value);
    watch(settings.relays, (urls) => relays.setUrls(urls));

    const identityStorage = new StorageLocalStorage('identity');
    const identity = await Identity.from({ storage: identityStorage, relays, settings, openRelays: (urls) => new RelayPool(urls) });

    // What this device keeps of the account's: its servers, the thread list, conversations, drafts,
    // messages not sent yet and what turns changed. Signed out, it's cleared before anything reads it, so whoever
    // signs in next doesn't see it (cleared here, not as it signs out, when more may still be on its way in)
    const threadsStorage = new StorageLocalStorage('threads');
    const composerStorage = new StorageLocalStorage('composer');
    const eventsStorage = new StorageIndexedDB('events');
    const changesStorage = new StorageIndexedDB('changes');
    const meshStorage = new StorageIndexedDB('mesh');
    const notificationsStorage = new StorageLocalStorage('notifications');
    const connectionsStorage = new StorageLocalStorage('connections');
    if (!identity.signedIn.value) await Promise.all([threadsStorage, composerStorage, eventsStorage, changesStorage, meshStorage, notificationsStorage, connectionsStorage].map((storage) => storage.clear()));

    const mesh = new Mesh({ relays, identity, storage: meshStorage });
    const connections = new Connections({ relays, identity, mesh, storage: connectionsStorage });
    const servers = new Servers({ mesh, connections });
    // A window left open for days, as on a desktop, mostly listens: nothing else would find out that a relay has gone quiet
    relays.keepAlive({ onback: () => servers.relaysBack() });
    const vault = new Vault({ relays, identity, mesh, servers, connections });
    const pairing = new Pairing({ relays, identity, mesh, vault, settings });

    const threads = await Threads.from({ storage: threadsStorage, servers, connections });

    const folders = new Folders({ servers, connections, threads, settings });
    const limits = new Limits({ servers, connections });

    const messages = await Messages.from({ storage: eventsStorage, threads, servers, connections });
    const usage = new UsageStats({ servers, connections, messages });

    const composer = await Composer.from({ storage: composerStorage, servers, threads });
    const dictation = new Dictation({ composer, engine: speech });

    const navigation = await Navigation.from({ ...scene, isDesktop: settings.isDesktop });

    const dev = new Dev({ settings, threads, servers, messages });
    const perf = new Perf({ settings, scene: scene.scene });

    const desktop = new Desktop({ identity, mesh, settings });
    const files = new Files({ storage: changesStorage, threads, servers, connections, desktop, localCopy: (threadId, path) => messages.localCopy(threadId, path) });

    const nostr = new Nostr({ relays, identity, mesh, connections });

    const notifications = await Notifications.from({
      storage: notificationsStorage, browser: pushBrowser(), mesh, servers, connections, threads,
      inUse: watchInUse(),
      inChat: computed(() => navigation.current.value === 'chat'),
      showChat: () => navigation.home(),
    });

    return new App({ settings, identity, mesh, connections, servers, vault, pairing, threads, folders, limits, usage, files, messages, composer, dictation, navigation, dev, perf, desktop, nostr, notifications });
  }
}

// Use this to inject our app into the vue contexts
export function useAppService(): App {
  const app = inject<App>('app-service')
  if (!app) throw new Error('Patisserie App Service was not provided')
  return app
}
