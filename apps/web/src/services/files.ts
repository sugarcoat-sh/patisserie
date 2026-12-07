import { ref, type Ref } from "vue";
import type { BaseStorage } from "@/utils/base-storage";
import type { FileChange, FileContent, FsEntry, SpawnedChild } from "@patisserie/core";

import { resolvePath, splitLocation } from "@/lib/file-links";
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

  /** Open while non-null */
  public viewing: Ref<Viewing | null> = ref(null);

  private readonly children = new Map<string, { at: number; list: Promise<SpawnedChild[]> }>();
  private readonly changes = new Map<string, Promise<TurnChanges>>();
  private readonly images = new Map<string, Promise<string>>();
  private readonly pages = new Map<string, Promise<string>>();

  public constructor(deps: FilesDeps) {
    this.storage = deps.storage;
    this.threads = deps.threads;
    this.servers = deps.servers;
    this.connections = deps.connections;
    this.desktop = deps.desktop;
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

  public async read(threadId: string, path: string, limit?: number): Promise<FileContent> {
    return (await this.rpc(threadId)).call('fs.read', { path, threadId, ...(limit ? { limit } : {}) });
  }

  /**
   * An image file on a thread's node, as a URL an <img> can show. Read with `fs.read` (so it works
   * wherever the thread runs) and kept for as long as the page is open
   */
  public image(threadId: string, written: string): Promise<string> {
    const { path } = this.locate(threadId, written);
    const key = `${threadId}:${path}`;
    let url = this.images.get(key);
    if (!url) {
      url = this.read(threadId, path, IMAGE_LIMIT).then((file) => {
        if (file.truncated) throw new Error(`Too big to show (${Math.round(file.size / 1_048_576)} MB)`);
        const bytes = file.base64 !== undefined ? Uint8Array.from(atob(file.base64), (char) => char.charCodeAt(0)) : new TextEncoder().encode(file.text ?? '');
        return URL.createObjectURL(new Blob([bytes], { type: imageType(path) }));
      });
      // A failure isn't kept: the node may be back next time
      url.catch(() => this.images.delete(key));
      this.images.set(key, url);
    }
    return url;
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

  /** The files a turn changed, with lines added and removed (asked once per turn) */
  public turnChanges(thread: Thread, turnId: string): Promise<TurnChanges> {
    const key = `${thread.id}:${turnId}`;
    let changes = this.changes.get(key);
    if (!changes) {
      changes = (async () => {
        const kept: TurnChanges | null = await this.storage.get(key);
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
