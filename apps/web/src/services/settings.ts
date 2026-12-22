import { BaseStorage } from "@/utils/base-storage";
import { ref, watch, type Ref } from "vue";
import type { ThreadStatus } from "./threads";

export type SettingsDeps = {
  storage: BaseStorage;
}

/** Breakpoint where the thread list becomes a persistent sidebar instead of a drawer (Tailwind `md`). */
export const DESKTOP_QUERY = '(min-width: 768px)'

/** What the thread list can be grouped by. Grouping nests in the order the user picks. */
/** Relays this client signals and syncs through. Build-time default, editable in Settings */
export const DEFAULT_RELAYS: string[] = (import.meta.env.VITE_RELAYS ?? 'wss://relay.damus.io,wss://relay.primal.net,wss://relay.nostr.net,wss://nostr.oxtr.dev,wss://nostr.harvmaster.com')
  .split(',').map((url: string) => url.trim()).filter(Boolean)

export const THREAD_GROUP_DIMENSIONS = ['server', 'folder', 'date', 'status'] as const;
export type ThreadGroupDimension = typeof THREAD_GROUP_DIMENSIONS[number];

/** Every thread status, in the order status groups show by default: what needs the user first */
export const DEFAULT_STATUS_ORDER: ThreadStatus[] = ['attention', 'running', 'done', 'error', 'idle'];

export class Settings {
  public readonly storage: BaseStorage;

  public theme: Ref<'light' | 'dark' | 'system'> = ref('system');
  /** Takes effect on the next load: connections are made through these */
  public relays: Ref<string[]> = ref([...DEFAULT_RELAYS]);
  public threadsDrawerOpen: Ref<boolean> = ref(true);
  public isDesktop: Ref<boolean> = ref(false);

  /** Nested grouping for the thread list, outermost first. Empty = flat, newest first */
  public threadGroupBy: Ref<ThreadGroupDimension[]> = ref([]);
  /** When grouping by status, the order the status groups show in */
  public threadStatusOrder: Ref<ThreadStatus[]> = ref([...DEFAULT_STATUS_ORDER]);
  /** Keys of thread groups the user has collapsed */
  public collapsedThreadGroups: Ref<string[]> = ref([]);
  /** Whether the archived threads section is expanded */
  public threadsArchiveOpen: Ref<boolean> = ref(false);
  /** Archive panel height: fit its threads, or the size the user dragged it to (both capped at half the list) */
  public archiveHeightMode: Ref<'auto' | 'custom'> = ref('auto');
  /** Custom archive height as a fraction of the thread list (0-0.5), so it adapts to window size */
  public archiveHeight: Ref<number> = ref(0.35);
  /** Developer mode: transcripts to copy or download, the performance HUD. Turned on by tapping the logo 7 times */
  public devMode: Ref<boolean> = ref(false);
  /** Developer mode: the performance HUD (frame rate, and how smoothly each animation ran) */
  public perfHud: Ref<boolean> = ref(false);
  /** Under a finished turn: the files it changed, with lines added and removed */
  public showTurnChanges: Ref<boolean> = ref(true);
  /** Fold a finished turn's steps (thinking, tools) away behind one line, leaving its reply */
  public collapseFinishedWork: Ref<boolean> = ref(true);
  /** Open the agents card over the chat when the agent starts a subagent, a thread or something in the background */
  public openAgentsCard: Ref<boolean> = ref(true);
  /** The Settings tab last open */
  public settingsTab: Ref<string> = ref('general');
  /** The server the last new thread was started on, where the "New thread" picker starts next time */
  public lastThreadServer: Ref<string | null> = ref(null);

  public constructor(deps: SettingsDeps) {
    this.storage = deps.storage;

    watch(this.theme, async (value) => {
      await this.storage.set('theme', value);
    });

    watch(this.relays, async (value) => {
      await this.storage.set('relays', value);
    }, { deep: true });

    watch(this.threadsDrawerOpen, async (value) => {
      await this.storage.set('threadsDrawerOpen', value);
    });

    watch(this.threadGroupBy, async (value) => {
      await this.storage.set('threadGroupBy', value);
    }, { deep: true });

    watch(this.threadStatusOrder, async (value) => {
      await this.storage.set('threadStatusOrder', value);
    }, { deep: true });

    watch(this.collapsedThreadGroups, async (value) => {
      await this.storage.set('collapsedThreadGroups', value);
    }, { deep: true });

    watch(this.threadsArchiveOpen, async (value) => {
      await this.storage.set('threadsArchiveOpen', value);
    });

    watch(this.archiveHeightMode, async (value) => {
      await this.storage.set('archiveHeightMode', value);
    });

    watch(this.archiveHeight, async (value) => {
      await this.storage.set('archiveHeight', value);
    });

    watch(this.devMode, async (value) => {
      await this.storage.set('devMode', value);
    });

    watch(this.perfHud, (value) => void this.storage.set('perfHud', value));
    watch(this.showTurnChanges, (value) => void this.storage.set('showTurnChanges', value));
    watch(this.collapseFinishedWork, (value) => void this.storage.set('collapseFinishedWork', value));
    watch(this.openAgentsCard, (value) => void this.storage.set('openAgentsCard', value));
    watch(this.settingsTab, (value) => void this.storage.set('settingsTab', value));
    watch(this.lastThreadServer, (value) => void this.storage.set('lastThreadServer', value));
  }

  static async from(deps: SettingsDeps): Promise<Settings> {
    const settings = new Settings(deps);
    await settings.start();

    return settings;
  }

  public async start(): Promise<void> {
    // Read the settings from the storage
    const theme = await this.storage.get('theme');
    const relays = await this.storage.get('relays');
    const threadsDrawerOpen = await this.storage.get('threadsDrawerOpen');

    const threadGroupBy = await this.storage.get('threadGroupBy');
    const collapsedThreadGroups = await this.storage.get('collapsedThreadGroups');
    const threadStatusOrder = await this.storage.get('threadStatusOrder');
    const threadsArchiveOpen = await this.storage.get('threadsArchiveOpen');
    const archiveHeightMode = await this.storage.get('archiveHeightMode');
    const archiveHeight = await this.storage.get('archiveHeight');
    const devMode = await this.storage.get('devMode');
    const perfHud = await this.storage.get('perfHud');
    const showTurnChanges = await this.storage.get('showTurnChanges');
    const collapseFinishedWork = await this.storage.get('collapseFinishedWork');
    const openAgentsCard = await this.storage.get('openAgentsCard');
    const settingsTab = await this.storage.get('settingsTab');
    const lastThreadServer = await this.storage.get('lastThreadServer');

    // Set the settings (storage returns null on first run, so fall back to defaults)
    this.theme.value = theme ?? 'system';
    this.relays.value = Array.isArray(relays) && relays.length > 0 ? relays : [...DEFAULT_RELAYS];
    this.threadsDrawerOpen.value = threadsDrawerOpen ?? true;
    this.threadGroupBy.value = Settings.parseThreadGroupBy(threadGroupBy);
    this.threadStatusOrder.value = Settings.parseStatusOrder(threadStatusOrder);
    this.collapsedThreadGroups.value = Array.isArray(collapsedThreadGroups) ? collapsedThreadGroups : [];
    this.threadsArchiveOpen.value = threadsArchiveOpen ?? false;
    this.archiveHeightMode.value = archiveHeightMode === 'custom' ? 'custom' : 'auto';
    this.devMode.value = devMode === true;
    this.perfHud.value = perfHud === true;
    this.showTurnChanges.value = showTurnChanges !== false;
    this.collapseFinishedWork.value = collapseFinishedWork !== false;
    this.openAgentsCard.value = openAgentsCard !== false;
    this.settingsTab.value = typeof settingsTab === 'string' ? settingsTab : 'general';
    this.lastThreadServer.value = typeof lastThreadServer === 'string' ? lastThreadServer : null;
    this.archiveHeight.value = typeof archiveHeight === 'number' ? Math.min(Math.max(archiveHeight, 0), 0.5) : 0.35;

    // Apply the theme to the document, following the OS setting when set to 'system'.
    // index.html applies the stored theme before first paint; this keeps it in sync afterwards.
    const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
    const applyTheme = () => {
      const dark = this.theme.value === 'dark' || (this.theme.value === 'system' && darkQuery.matches);
      document.documentElement.classList.toggle('dark', dark);
      document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    };
    watch(this.theme, applyTheme, { immediate: true });
    darkQuery.addEventListener('change', applyTheme);

    // Start watching for window size changes
    const mql = window.matchMedia(DESKTOP_QUERY);
    this.isDesktop.value = mql.matches;

    // Watch for window size changes
    mql.addEventListener('change', (event) => {
      this.isDesktop.value = event.matches;
    });
  }

  public toggleThreadGroup(key: string): void {
    const collapsed = this.collapsedThreadGroups.value;
    this.collapsedThreadGroups.value = collapsed.includes(key)
      ? collapsed.filter((k) => k !== key)
      : [...collapsed, key];
  }

  /** Keep only known dimensions, each once, in the stored order */
  /** A stored order, kept to known statuses, with any it lacks added in their default place */
  static parseStatusOrder(value: unknown): ThreadStatus[] {
    const stored = Array.isArray(value) ? value.filter((status): status is ThreadStatus => DEFAULT_STATUS_ORDER.includes(status)) : [];
    const order = [...new Set(stored)];
    for (const status of DEFAULT_STATUS_ORDER) if (!order.includes(status)) order.push(status);
    return order;
  }

  static parseThreadGroupBy(value: unknown): ThreadGroupDimension[] {
    if (!Array.isArray(value)) return [];
    const known = value.filter((d): d is ThreadGroupDimension => THREAD_GROUP_DIMENSIONS.includes(d));
    return [...new Set(known)];
  }
}
