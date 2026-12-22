import { computed, ref, watch, type ComputedRef, type Ref } from "vue";
import type { Pubkey } from "@patisserie/core";

import { vapidKeys, type NoPush, type PushBrowser, type VapidKeys } from "@/lib/push-browser";
import type { BaseStorage } from "@/utils/base-storage";
import type { Connections } from "./connections";
import type { Mesh } from "./mesh";
import type { Server, Servers } from "./servers";
import type { Threads } from "./threads";

export type NotificationsDeps = {
  storage: BaseStorage;
  browser: PushBrowser;
  mesh: Mesh;
  servers: Servers;
  connections: Connections;
  threads: Threads;
  /** Whether the user is at this window now */
  inUse: Readonly<Ref<boolean>>;
  /** Whether the chat is in front, rather than Settings, say */
  inChat: Readonly<Ref<boolean>>;
  /** Bring the chat in front */
  showChat: () => Promise<void>;
}

/** While the app is in use, servers are told again this often. They take it to be over soon after they stop hearing it */
const PRESENCE_MS = 20_000;
/** A thread that isn't known here yet has this long to turn up, once a notification of it is tapped */
const TURN_UP_MS = 60_000;
/** Signing out waits this long for turning them off */
const SIGN_OUT_MS = 3_000;

/**
 * Notifications on this device when a thread is done or needs the user, with the app closed too. Each
 * server sends its own, through the push service of this device's browser (Web Push), encrypted so that
 * only this device can read them. This device makes the keys they need and gives them to its servers,
 * and makes new ones when a server that has them leaves the mesh, so it can't send any more.
 *
 * Whether or not they're on here, servers are told when the user is at this window and which thread
 * they have in front of them, so none of their devices notifies them of what they're looking at.
 */
export class Notifications {
  private readonly deps: NotificationsDeps;

  /** Why this device can't have them, if it can't */
  public readonly missing: NoPush | undefined;
  /** The user wants them here */
  public on: Ref<boolean> = ref(false);
  /** They're wanted, but the browser or the device was told not to show any */
  public blocked: Ref<boolean> = ref(false);
  public busy: Ref<boolean> = ref(false);
  public error: Ref<string | null> = ref(null);

  /** Connected servers that can send them */
  private readonly able: ComputedRef<Server[]> = computed(() => this.connected().filter((server) => server.info?.capabilities.includes('push')));
  /** Connected servers from before notifications: they send none until they're updated */
  public outdated: ComputedRef<Server[]> = computed(() => this.connected().filter((server) => server.info && !server.info.capabilities.includes('push')));

  private vapid: VapidKeys | null = null;
  /** The servers that have been given this device's subscription, as of the keys it has now */
  private given: Pubkey[] = [];
  /** Those told since the app was opened, and where to send them */
  private readonly told = new Map<Pubkey, string>();
  private syncing: Promise<void> = Promise.resolve();
  /** This window, among the device's */
  private readonly window = crypto.randomUUID();
  private wasInUse = false;

  public constructor(deps: NotificationsDeps) {
    this.deps = deps;
    this.missing = deps.browser.missing;
  }

  static async from(deps: NotificationsDeps): Promise<Notifications> {
    const notifications = new Notifications(deps);
    await notifications.start();
    return notifications;
  }

  public async start(): Promise<void> {
    const { storage, mesh, threads, inUse, inChat } = this.deps;
    this.on.value = !this.missing && (await storage.get('on')) === true;
    this.vapid = await storage.get('vapid');
    this.given = (await storage.get('given')) ?? [];

    // Each server hears once it's connected, and every one that's left again once one of them has left the mesh
    watch([() => this.able.value.map((server) => server.id).join(), () => mesh.view.value?.revoked.size], () => void this.sync(), { immediate: true });
    watch(
      [inUse, inChat, threads.activeThreadId, () => this.able.value.map((server) => server.id).join()],
      () => this.tellPresence(),
      { immediate: true },
    );
    setInterval(() => this.tellPresence(), PRESENCE_MS);
  }

  /** Call it as the user taps something, or the browser won't ask them */
  public async turnOn(): Promise<void> {
    if (this.missing) return;
    const asked = this.deps.browser.ask();
    await this.attempt(async () => {
      if (await asked !== 'granted') throw new Error('Notifications weren’t allowed. You can still allow them for Patisserie in your browser’s or device’s settings.');
      this.on.value = true;
      await this.deps.storage.set('on', true);
      await this.sync({ fail: true });
    });
  }

  public async turnOff(): Promise<void> {
    this.on.value = false;
    this.blocked.value = false;
    await this.attempt(async () => {
      await this.deps.storage.set('on', false);
      await this.after(async () => {
        // A server that can't be told now finds out when it next sends one: there's nowhere to take it
        const telling = Promise.allSettled(this.able.value.map((server) => this.call(server.id, (rpc) => rpc.call('push.subscribe', { target: null }))));
        await this.deps.browser.unsubscribe();
        await this.forget();
        await telling;
      });
    });
  }

  /** Before this device signs out: what its servers send next reaches it no more */
  public async signOut(): Promise<void> {
    if (!this.on.value) return;
    await Promise.race([this.turnOff(), new Promise((resolve) => setTimeout(resolve, SIGN_OUT_MS))]);
  }

  /** Have every server send one, to see that they arrive */
  public async test(): Promise<void> {
    await this.attempt(async () => {
      // Told again, in case one of them no longer knows where to send them
      this.told.clear();
      await this.sync({ fail: true });
      const servers = this.able.value;
      if (servers.length === 0) throw new Error('None of the servers you’re connected to can send notifications. Update them first.');
      const results = await Promise.allSettled(servers.map((server) => this.call(server.id, (rpc) => rpc.call('push.test'))));
      const failed = results.flatMap((result, i) => (result.status === 'rejected' ? [`${servers[i]!.name}: ${message(result.reason)}`] : []));
      if (failed.length > 0) throw new Error(failed.join('. '));
    });
  }

  /** Open a thread from its notification */
  public open(threadId: string): void {
    const { threads, showChat } = this.deps;
    void showChat();
    if (threads.get(threadId)) return threads.select(threadId);
    // Started on another device since this one was last connected: once its server has said so, unless the user has moved on by then
    const before = threads.activeThreadId.value;
    const stop = watch(() => threads.get(threadId), (thread) => {
      if (!thread) return;
      stop();
      if (threads.activeThreadId.value === before) threads.select(threadId);
    });
    setTimeout(stop, TURN_UP_MS);
  }

  private connected(): Server[] {
    return this.deps.servers.workspaces.value.filter((server) => server.state === 'connected');
  }

  /** See that this device is subscribed, with keys only its servers have, and that they all know. `fail`: say when it couldn't be */
  private sync({ fail = false } = {}): Promise<void> {
    if (!this.on.value) return Promise.resolve();
    const done = this.after(async () => {
      const { browser, storage, mesh } = this.deps;
      // Turned off meanwhile, or no longer allowed
      this.blocked.value = this.on.value && browser.permission() !== 'granted';
      if (!this.on.value || this.blocked.value) return;

      if (this.given.some((server) => mesh.view.value?.revoked.has(server))) {
        await browser.unsubscribe();
        await this.forget();
      }
      if (!this.vapid) await storage.set('vapid', (this.vapid = await vapidKeys()));
      const { vapid } = this;
      let subscription = await browser.subscription();
      if (subscription && subscription.publicKey !== vapid.publicKey) {
        await browser.unsubscribe();
        subscription = undefined;
      }
      const { endpoint, p256dh, auth } = subscription ?? await browser.subscribe(vapid.publicKey);

      const untold = this.able.value.filter((server) => this.told.get(server.id) !== endpoint);
      if (untold.length === 0) return;
      // Noted first: one that got it and couldn't say so has it all the same
      this.given = [...new Set([...this.given, ...untold.map((server) => server.id)])];
      await storage.set('given', this.given);
      const results = await Promise.allSettled(untold.map(async (server) => {
        await this.call(server.id, (rpc) => rpc.call('push.subscribe', { target: { endpoint, p256dh, auth, vapid } }));
        this.told.set(server.id, endpoint);
      }));
      // One that can't be told now is when it's next connected
      const failure = results.find((result) => result.status === 'rejected');
      if (failure) throw failure.reason;
    });
    return fail ? done : done.catch((error) => console.warn('Couldn’t set up notifications:', error));
  }

  /** One thing at a time: each reads what the one before it left */
  private after(run: () => Promise<void>): Promise<void> {
    const done = this.syncing.then(run);
    this.syncing = done.catch(() => {});
    return done;
  }

  private async forget(): Promise<void> {
    this.vapid = null;
    this.given = [];
    this.told.clear();
    await this.deps.storage.delete('vapid');
    await this.deps.storage.delete('given');
  }

  private tellPresence(): void {
    const { inUse, inChat, threads, browser } = this.deps;
    const active = inUse.value;
    // Servers that heard it was over needn't hear it again
    if (!active && !this.wasInUse) return;
    this.wasInUse = active;
    const threadId = (inChat.value && threads.activeThreadId.value) || undefined;
    for (const server of this.able.value) {
      void this.call(server.id, (rpc) => rpc.call('push.presence', { window: this.window, active, ...(threadId ? { threadId } : {}) })).catch(() => {});
    }
    if (active && threadId && this.on.value) void browser.clear(threadId).catch(() => {});
  }

  private async call(server: Pubkey, run: (rpc: Awaited<ReturnType<Connections["rpc"]>>) => Promise<void>): Promise<void> {
    await run(await this.deps.connections.rpc(server));
  }

  private async attempt(run: () => Promise<void>): Promise<void> {
    this.busy.value = true;
    this.error.value = null;
    try {
      await run();
    } catch (error) {
      this.error.value = message(error);
    } finally {
      this.busy.value = false;
    }
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));
