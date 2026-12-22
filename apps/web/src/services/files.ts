import { ref, type Ref } from "vue";
import type { BaseStorage } from "@/utils/base-storage";
import type { FileChange, FileContent, FsEntry, SpawnedChild } from "@patisserie/core";

import { resolvePath, splitLocation, videoType } from "@/lib/file-links";
import type { Connections } from "./connections";
import type { Desktop } from "./desktop";
import type { Servers } from "./servers";
import type { Thread, Threads } from "./threads";

export type FilesDeps = {
  /** What turns changed, kept: a turn's changes never change, and asking again would wake its node */
  storage: BaseStorage;
  threads: Threads;
  servers: Servers;
  connections: Connections;
  desktop: Desktop;
  /** A file this device uploaded there, still here: played from here rather than read back */
  localCopy?: (threadId: string, path: string) => string | undefined;
}

/** What the file viewer shows: a file, or a folder to browse, on a thread's node */
export type Viewing = { threadId: string; path: string; kind: 'file' | 'folder'; line?: number };

/** What changed in one turn, per file, as lines added and removed */
export type TurnChanges = { files: (FileChange & { added: number; removed: number })[]; added: number; removed: number };

/** The biggest image read to show: what fs.read allows */
const IMAGE_LIMIT = 8 * 1024 * 1024;

const IMAGE_TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/x-icon', avif: 'image/avif' };

/** An image file's type, from its extension; undefined for anything else */
export const imageType = (path: string): string | undefined => IMAGE_TYPES[path.split('.').at(-1)?.toLowerCase() ?? ''];

export { videoType };

/** How much of a video one `fs.read` brings: the most a node reads at once */
const VIDEO_PIECE = 8 * 1024 * 1024;
/** The biggest video read to play: it's held whole in memory while it plays */
export const VIDEO_LIMIT = 512 * 1024 * 1024;

/** A video on its way from a thread's node: how far it's got, then the URL a <video> plays */
export type VideoLoad = { loaded: Ref<number>; size: Ref<number | null>; url: Promise<string> };

/** A file's bytes, as fs.read gave them */
const bytesOf = (file: FileContent): Uint8Array<ArrayBuffer> =>
  file.base64 !== undefined ? Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0)) : new TextEncoder().encode(file.text ?? '');

/**
 * How long a file read from a thread's node is taken to be as it was. After that, the next time it's
 * wanted, the node is asked whether it has changed (the agent may have drawn a chart again, over the
 * same file), and it's read again if it has. A reply that's still coming renders its images again
 * with each word, so it's not asked every time
 */
const FRESH_MS = 3_000;

/** A file read from a thread's node, with which version of it that was */
type Kept<T> = { value: Promise<T>; version: Promise<string>; checkedAt: number };

/** Which version of a file this is: its size and when it was last written */
const versionOf = (file: FileContent): string => `${file.size}:${file.modifiedAt}`;

/** The biggest page read to show: a little over what `meshd show-page` takes */
const PAGE_LIMIT = 6 * 1024 * 1024;

/** How long a server's list of containers is trusted, for working out host paths */
const CHILDREN_TTL_MS = 60_000;

/**
 * Files on the nodes threads run on: reading and listing them (for links in replies and the file
 * browser), showing them in this computer's file manager when they're here, and what each turn changed.
 * Paths are the node's own: a thread in a container sees its folder at /workspace.
 */
export class Files {
  public readonly storage: BaseStorage;
  public readonly threads: Threads;
  public readonly servers: Servers;
  public readonly connections: Connections;
  public readonly desktop: Desktop;
  private readonly localCopy: FilesDeps['localCopy'];

  /** Open while non-null */
  public viewing: Ref<Viewing | null> = ref(null);

  private readonly children = new Map<string, { at: number; list: Promise<SpawnedChild[]> }>();
  private readonly changes = new Map<string, Promise<TurnChanges>>();
  private readonly images = new Map<string, Kept<string>>();
  private readonly videos = new Map<string, Kept<string>>();
  /** How far each video's latest read has got, the same refs whichever read it is */
  private readonly videoProgress = new Map<string, Pick<VideoLoad, 'loaded' | 'size'>>();
  private readonly sizes = new Map<string, { at: number; size: Promise<number> }>();
  private readonly pages = new Map<string, Promise<string>>();

  public constructor(deps: FilesDeps) {
    this.storage = deps.storage;
    this.threads = deps.threads;
    this.servers = deps.servers;
    this.connections = deps.connections;
    this.desktop = deps.desktop;
    this.localCopy = deps.localCopy;
  }

  /** A path as an agent wrote it (maybe relative, maybe with :line), made absolute for its thread */
  public locate(threadId: string, written: string): { path: string; line?: number } {
    const thread = this.threads.get(threadId);
    const { path, line } = splitLocation(written.replace(/^file:\/\//i, ''));
    const cwd = thread?.meta?.cwd ?? thread?.folder ?? '/';
    return { path: resolvePath(path, cwd), ...(line ? { line } : {}) };
  }

  /** Show a file (or, for a path ending in /, a folder) in the viewer */
  public open(threadId: string, written: string): void {
    const { path, line } = this.locate(threadId, written);
    this.viewing.value = { threadId, path, kind: written.endsWith('/') ? 'folder' : 'file', ...(line ? { line } : {}) };
  }

  /** Browse a thread's folder (or one inside it) */
  public browse(threadId: string, folder?: string): void {
    const thread = this.threads.get(threadId);
    const path = folder ?? thread?.meta?.cwd ?? thread?.folder;
    if (path) this.viewing.value = { threadId, path, kind: 'folder' };
  }

  public close(): void {
    this.viewing.value = null;
  }

  public async read(threadId: string, path: string, limit?: number, offset?: number): Promise<FileContent> {
    return (await this.rpc(threadId)).call('fs.read', { path, threadId, ...(limit ? { limit } : {}), ...(offset ? { offset } : {}) });
  }

  /** Whether a video can play without reading it from the thread's node: it's been read, or was uploaded from here */
  public videoAtHand(threadId: string, written: string): boolean {
    const { path } = this.locate(threadId, written);
    return this.videos.has(`${threadId}:${path}`) || Boolean(this.localCopy?.(threadId, written));
  }

  /** How big a file on a thread's node is, without reading it. Kept a moment (a reply re-renders as it streams) */
  public size(threadId: string, written: string): Promise<number> {
    const { path } = this.locate(threadId, written);
    const key = `${threadId}:${path}`;
    const known = this.sizes.get(key);
    if (known && Date.now() - known.at < FRESH_MS) return known.size;
    const size = this.read(threadId, path, 1).then((file) => file.size);
    size.catch(() => this.sizes.get(key)?.size === size && this.sizes.delete(key));
    this.sizes.set(key, { at: Date.now(), size });
    return size;
  }

  /**
   * A video file on a thread's node, as a URL a <video> can play: read with `fs.read` a piece at a
   * time (`loaded` says how far it's got), and read again if the file has changed since (see FRESH_MS;
   * `maxAge` 0 always asks). A node from before reading from an offset can give only the first piece,
   * so only a video that small
   */
  public video(threadId: string, written: string, { maxAge = FRESH_MS }: { maxAge?: number } = {}): VideoLoad {
    const { path } = this.locate(threadId, written);
    const key = `${threadId}:${path}`;
    const local = this.localCopy?.(threadId, written);
    if (local) return { loaded: ref(0), size: ref(null), url: Promise.resolve(local) };
    let progress = this.videoProgress.get(key);
    if (!progress) this.videoProgress.set(key, progress = { loaded: ref(0), size: ref(null) });
    const { loaded, size } = progress;
    const url = this.kept(this.videos, key, threadId, path, maxAge, async () => {
      loaded.value = 0;
      size.value = null;
      const first = await this.read(threadId, path, VIDEO_PIECE);
      size.value = first.size;
      if (first.size > VIDEO_LIMIT) throw new Error(`Too big to play here (${Math.round(first.size / 1_048_576)} MB)`);
      const pieces = [bytesOf(first)];
      loaded.value = pieces[0]!.length;
      while (loaded.value < first.size) {
        const piece = await this.read(threadId, path, VIDEO_PIECE, loaded.value);
        if (piece.offset !== loaded.value) throw new Error(`This server can only play videos up to ${VIDEO_PIECE / 1_048_576} MB: update it to play bigger ones`);
        // Pieces of two versions don't make a video
        if (versionOf(piece) !== versionOf(first)) throw new Error('The video changed while it was read: try again');
        const bytes = bytesOf(piece);
        if (!bytes.length) throw new Error('The video got shorter while it was read');
        pieces.push(bytes);
        loaded.value += bytes.length;
      }
      return { value: URL.createObjectURL(new Blob(pieces, { type: videoType(path) ?? 'video/mp4' })), version: versionOf(first) };
    });
    return { loaded, size, url };
  }

  /**
   * An image file on a thread's node, as a URL an <img> can show. Read with `fs.read` (so it works
   * wherever the thread runs), and read again if the file has changed since (see FRESH_MS; `maxAge` 0
   * always asks)
   */
  public image(threadId: string, written: string, { maxAge = FRESH_MS }: { maxAge?: number } = {}): Promise<string> {
    const { path } = this.locate(threadId, written);
    return this.kept(this.images, `${threadId}:${path}`, threadId, path, maxAge, async () => {
      const file = await this.read(threadId, path, IMAGE_LIMIT);
      if (file.truncated) throw new Error(`Too big to show (${Math.round(file.size / 1_048_576)} MB)`);
      return { value: URL.createObjectURL(new Blob([bytesOf(file)], { type: imageType(path) })), version: versionOf(file) };
    });
  }

  /**
   * What's kept of a file, unless it has changed on the node since: then it's read again. A file
   * checked less than `maxAge` ago is taken as it was. One that can't be checked (the node is away,
   * the file gone) shows as it was last read. URLs of earlier versions aren't revoked: an <img> or
   * <video> showing one may be drawn again from it
   */
  private kept<T>(cache: Map<string, Kept<T>>, key: string, threadId: string, path: string, maxAge: number, read: () => Promise<{ value: T; version: string }>): Promise<T> {
    const fill = (): Promise<T> => {
      const reading = read();
      const entry: Kept<T> = { value: reading.then((got) => got.value), version: reading.then((got) => got.version), checkedAt: Date.now() };
      // A failure isn't kept: the node may be back next time
      reading.catch(() => cache.get(key) === entry && cache.delete(key));
      cache.set(key, entry);
      return entry.value;
    };
    const kept = cache.get(key);
    if (!kept) return fill();
    if (Date.now() - kept.checkedAt < maxAge) return kept.value;
    kept.checkedAt = Date.now();
    return (async () => {
      let changed: boolean;
      try {
        changed = (await kept.version) !== versionOf(await this.read(threadId, path, 1));
      } catch {
        // Still being read, and that failed: whatever comes of it. Can't be asked: as it was
        return cache.get(key) === kept ? kept.value : (cache.get(key)?.value ?? fill());
      }
      if (!changed) return kept.value;
      // Someone else found it changed first, and is reading it again
      const current = cache.get(key);
      return current && current !== kept ? current.value : fill();
    })();
  }

  /**
   * A page the agent showed (`meshd show-page`): its HTML, read with `fs.read` and kept for as long as
   * the app is open, since a shown page never changes
   */
  public page(threadId: string, path: string): Promise<string> {
    const key = `${threadId}:${path}`;
    let html = this.pages.get(key);
    if (!html) {
      html = this.read(threadId, path, PAGE_LIMIT).then((file) => {
        if (file.truncated) throw new Error(`Too big to show (${Math.round(file.size / 1_048_576)} MB)`);
        if (file.binary || file.text === undefined) throw new Error('It isn’t a page');
        return file.text;
      });
      // A failure isn't kept: the node may be back next time
      html.catch(() => this.pages.delete(key));
      this.pages.set(key, html);
    }
    return html;
  }

  public async list(threadId: string, path: string): Promise<{ path: string; entries: FsEntry[] }> {
    return (await this.rpc(threadId)).call('fs.list', { path, hidden: true, threadId });
  }

  /** Whether files of this thread can be shown in this computer's file manager */
  public isLocal(threadId: string): boolean {
    const thread = this.threads.get(threadId);
    return Boolean(thread && this.desktop.canRevealFiles && this.desktop.local.value.has(thread.serverId));
  }

  /** What the file manager is called here, for "Show in …" */
  public get fileManager(): string {
    const platform = this.desktop.available ? this.desktop.platform : navigator.platform.toLowerCase();
    if (platform.startsWith('darwin') || platform.startsWith('mac')) return 'Finder';
    if (platform.startsWith('win')) return 'Explorer';
    return 'Files';
  }

  /**
   * Where a node's path is on this computer: the same for a thread run on the server itself or as a
   * plain process; for one in a container, its folder's host path (from the server's container list)
   */
  public async hostPath(threadId: string, path: string): Promise<string | null> {
    const thread = this.threads.get(threadId);
    if (!thread || !this.isLocal(threadId)) return null;
    if (thread.nodeId === thread.serverId) return path;
    const child = (await this.childrenOf(thread.serverId)).find((entry) => entry.node === thread.nodeId);
    const cwd = thread.meta?.cwd;
    if (!child?.folder || !cwd) return null;
    if (path !== cwd && !path.startsWith(`${cwd.replace(/\/+$/, '')}/`)) return cwd === child.folder ? path : null;
    return `${child.folder.replace(/\/+$/, '')}${path.slice(cwd.replace(/\/+$/, '').length)}`;
  }

  /** Show it in this computer's file manager */
  public async reveal(threadId: string, path: string): Promise<void> {
    const host = await this.hostPath(threadId, path);
    if (!host) throw new Error('That file isn’t on this computer');
    await this.desktop.revealPath(host);
  }

  /** Open it in its own app on this computer */
  public async openExternally(threadId: string, path: string): Promise<void> {
    const host = await this.hostPath(threadId, path);
    if (!host) throw new Error('That file isn’t on this computer');
    await this.desktop.openPath(host);
  }

  /** The files a turn changed, if this device has asked before */
  public async keptTurnChanges(thread: Thread, turnId: string): Promise<TurnChanges | null> {
    return (await this.storage.get(`${thread.id}:${turnId}`)) ?? null;
  }

  /** Forget what the turns of old threads changed (`Threads.isOld`). It's asked for again when one is opened */
  public async clearOld(): Promise<void> {
    const old = (await this.storage.keys('')).filter((key) => this.threads.isOld(key.slice(0, key.indexOf(':'))));
    for (const key of old) this.changes.delete(key);
    await Promise.all(old.map((key) => this.storage.delete(key)));
  }

  /** The files a turn changed, with lines added and removed (asked once per turn) */
  public turnChanges(thread: Thread, turnId: string): Promise<TurnChanges> {
    const key = `${thread.id}:${turnId}`;
    let changes = this.changes.get(key);
    if (!changes) {
      changes = (async () => {
        const kept = await this.keptTurnChanges(thread, turnId);
        if (kept) return kept;
        const { files } = await (await this.rpc(thread.id)).call('thread.diff', { threadId: thread.id, turnId });
        const summary = summarizeChanges(files);
        void this.storage.set(key, JSON.parse(JSON.stringify(summary)));
        return summary;
      })();
      changes.catch(() => this.changes.delete(key));
      this.changes.set(key, changes);
    }
    return changes;
  }

  private childrenOf(serverId: string): Promise<SpawnedChild[]> {
    const cached = this.children.get(serverId);
    if (cached && Date.now() - cached.at < CHILDREN_TTL_MS) return cached.list;
    const list = this.connections.rpc(serverId).then((rpc) => rpc.call('spawn.list'));
    list.catch(() => this.children.delete(serverId));
    this.children.set(serverId, { at: Date.now(), list });
    return list;
  }

  /** The thread's server, which reads files where the thread runs (`threadId`): in its container, say */
  private async rpc(threadId: string) {
    const thread = this.threads.get(threadId);
    if (!thread) throw new Error('No such thread');
    const { node, via } = this.threads.route(thread);
    return this.connections.rpc(node, via);
  }
}

/** Lines added and removed in a unified diff (file headers aside) */
export function countDiff(diff: string | undefined): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of (diff ?? '').split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

export function summarizeChanges(files: FileChange[]): TurnChanges {
  const counted = files.map((file) => ({ ...file, ...countDiff(file.diff) }));
  return {
    files: counted,
    added: counted.reduce((sum, file) => sum + file.added, 0),
    removed: counted.reduce((sum, file) => sum + file.removed, 0),
  };
}
