import { computed, ref, type ComputedRef, type Ref } from "vue";
import type { FsEntry } from "@patisserie/core";

import type { Connections } from "./connections";
import type { Servers } from "./servers";
import type { Threads } from "./threads";

export type FoldersDeps = {
  servers: Servers;
  connections: Connections;
  threads: Threads;
}

export type Listing = { path: string; entries: FsEntry[] };

/** What the folder picker is choosing for: a new thread, or the draft it was opened from */
export type PickerRequest = { threadId: string | null };

const LISTING_TTL_MS = 30_000;
const RECENT_LIMIT = 5;

/**
 * Choosing where a thread works: browsing folders on a server, the picker's open state, and the
 * folders threads used before. Folders are listed by the server itself (`fs.list`), so the paths
 * are the server's own.
 */
export class Folders {
  public readonly servers: Servers;
  public readonly connections: Connections;
  public readonly threads: Threads;

  /** Open while non-null */
  public picker: Ref<PickerRequest | null> = ref(null);

  /** The draft the picker was opened from, if any */
  public pickingFor: ComputedRef<string | null> = computed(() => this.picker.value?.threadId ?? null);

  private listings = new Map<string, { at: number; listing: Promise<Listing> }>();

  public constructor(deps: FoldersDeps) {
    this.servers = deps.servers;
    this.connections = deps.connections;
    this.threads = deps.threads;
  }

  /** Pick a folder for a new thread, or (with a draft's id) move that draft somewhere else */
  public openPicker(threadId: string | null = null): void {
    this.picker.value = { threadId };
  }

  public closePicker(): void {
    this.picker.value = null;
  }

  /** Start the thread there (or move the draft there) and close the picker */
  public choose(serverId: string, folder: string): void {
    const threadId = this.picker.value?.threadId ?? null;
    const draft = threadId ? this.threads.get(threadId) : undefined;
    if (draft) {
      this.threads.setServer(draft.id, serverId);
      this.threads.setFolder(draft.id, folder);
      this.threads.select(draft.id);
    } else {
      this.threads.newDraft({ serverId, folder });
    }
    this.closePicker();
  }

  /** Folders in `path` on a server (cached briefly, so typing back and forth doesn't ask again) */
  public list(serverId: string, path: string): Promise<Listing> {
    const key = `${serverId}:${path}`;
    const cached = this.listings.get(key);
    if (cached && Date.now() - cached.at < LISTING_TTL_MS) return cached.listing;

    const listing = this.connections.rpc(serverId).then((rpc) => rpc.call('fs.list', { path }));
    listing.catch(() => this.listings.delete(key));
    this.listings.set(key, { at: Date.now(), listing });
    return listing;
  }

  /** Make `name` in `folder` on a server; returns the new folder's path */
  public async create(serverId: string, folder: string, name: string): Promise<string> {
    if (name.includes('/')) throw new Error('A folder name can’t contain “/”.');
    const rpc = await this.connections.rpc(serverId);
    const { path } = await rpc.call('fs.mkdir', { path: `${folder.replace(/\/+$/, '')}/${name}` });
    // The folder it went in has changed
    for (const key of this.listings.keys()) if (key.startsWith(`${serverId}:`)) this.listings.delete(key);
    return path;
  }

  /** Folders threads on this server worked in, most recent first */
  public recent(serverId: string): string[] {
    const folders = this.threads.threads.value
      .filter((thread) => thread.serverId === serverId && thread.folder)
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((thread) => thread.folder);
    return [...new Set(folders)].slice(0, RECENT_LIMIT);
  }

  /** Where the picker starts on a server: the last folder used there, else the server's workspace */
  public startingFolder(serverId: string): string {
    return this.recent(serverId)[0] ?? this.servers.get(serverId)?.info?.workspace ?? '/';
  }
}
