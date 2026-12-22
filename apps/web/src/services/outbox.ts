import { shallowRef, type ShallowRef } from "vue";
import type { UserInput } from "@patisserie/core";

import type { BaseStorage } from "@/utils/base-storage";
import type { ComposerOptions } from "./composer";
import type { MessagePart } from "./messages";

/**
 * Why a message didn't make it into the thread. `stale`: something happened first. `turn_ended`: it was
 * meant to steer a turn that has finished. `failed`: it couldn't be sent (see `failures` for why)
 */
export type Refusal = 'stale' | 'turn_ended' | 'failed';

/**
 * A message from when the user sends it until the thread has it. `id` is the message's own, the same
 * however often it goes out: a node that keeps ids (`ThreadMeta.messageIds`) takes it once, and gives it
 * back in the thread under it
 */
export type Outgoing = {
  id: string;
  /** For showing it */
  parts: MessagePart[];
  /** What's sent. Absent: the parts are still being read, or have files to upload first */
  input?: UserInput[];
  /** They start the thread, for a new one */
  options: ComposerOptions;
  /** Epoch ms the user sent it */
  queuedAt: number;
  /** Epoch ms it went out, when it had to wait before */
  sentAt?: number;
  /** It couldn't go yet (offline, or the server is), and goes once it can */
  waiting?: boolean;
  /** The thread's last event as it last went out: from a node that doesn't keep ids, a message after that is this one, back */
  afterSeq?: number;
  /** It went out and no answer has come, so whether it arrived isn't known */
  unsure?: boolean;
  /** The node has it: only its place in the thread is still to come */
  accepted?: boolean;
  /** It starts the thread, whose first message is this one, whatever its id there */
  first?: boolean;
  /** It didn't make it: the user decides what becomes of it, and what's behind it waits */
  refused?: Refusal;
};

const PREFIX = 'outbox/';
const keyOf = (threadId: string, id: string) => `${PREFIX}${threadId}/${id}`;

/**
 * Every message on its way, by thread, oldest first, and kept on this device so a reload loses none.
 * Each is kept under a key of its own, so two windows of the app never write over each other's. How
 * they're sent is the Messages service's business
 */
export class Outbox {
  public readonly storage: BaseStorage;
  /** Replaced, never changed in place */
  public readonly entries: ShallowRef<Record<string, Outgoing[]>> = shallowRef({});
  /** Messages written to storage (one that couldn't be isn't missed there) */
  private readonly kept = new Set<string>();

  public constructor(storage: BaseStorage) {
    this.storage = storage;
  }

  /** What was on its way when the app was last open */
  public async load(): Promise<void> {
    await this.migrate();
    const found: { threadId: string; entry: Outgoing }[] = [];
    for (const key of await this.storage.keys(PREFIX)) {
      const entry: Outgoing | null = await this.storage.get(key);
      if (!entry) continue;
      this.kept.add(entry.id);
      found.push({ threadId: key.slice(PREFIX.length, key.lastIndexOf('/')), entry });
    }
    found.sort((a, b) => a.entry.queuedAt - b.entry.queuedAt);
    for (const { threadId, entry } of found) this.add(threadId, entry);
  }

  public of(threadId: string): Outgoing[] {
    return this.entries.value[threadId] ?? [];
  }

  public find(threadId: string, id: string): Outgoing | undefined {
    return this.of(threadId).find((entry) => entry.id === id);
  }

  public add(threadId: string, entry: Outgoing): void {
    this.set(threadId, [...this.of(threadId), entry]);
  }

  /** The message as changed; undefined when it's gone (back in the thread, or taken back by the user) */
  public change(threadId: string, id: string, changes: Partial<Outgoing>): Outgoing | undefined {
    const entry = this.find(threadId, id);
    if (!entry) return undefined;
    const changed = { ...entry, ...changes };
    this.set(threadId, this.of(threadId).map((other) => (other === entry ? changed : other)));
    return changed;
  }

  public remove(threadId: string, id: string): void {
    this.set(threadId, this.of(threadId).filter((entry) => entry.id !== id));
    this.kept.delete(id);
    void this.storage.delete(keyOf(threadId, id)).catch(() => {});
  }

  public drop(threadId: string): void {
    for (const { id } of this.of(threadId)) this.remove(threadId, id);
  }

  /** Write a message as it is now to storage. One with files still to upload can't be: they'd be gone after a reload */
  public async keep(threadId: string, id: string): Promise<void> {
    const entry = this.find(threadId, id);
    if (!entry?.input) return;
    try {
      await this.storage.set(keyOf(threadId, id), { ...entry, parts: lasting(entry.parts, entry.input) });
      // Taken out while that was being written
      if (this.find(threadId, id)) this.kept.add(id);
      else await this.storage.delete(keyOf(threadId, id));
    } catch (error) {
      // No room, say: it's still sent, but a reload before then would lose it
      console.warn('Couldn’t keep a message on this device until it’s sent:', error);
    }
  }

  /** Whether another window of the app has sent the message, or taken it back */
  public async goneElsewhere(threadId: string, id: string): Promise<boolean> {
    return this.kept.has(id) && !(await this.storage.has(keyOf(threadId, id)));
  }

  private set(threadId: string, entries: Outgoing[]): void {
    const { [threadId]: _before, ...rest } = this.entries.value;
    this.entries.value = entries.length ? { ...rest, [threadId]: entries } : rest;
  }

  /** What an earlier version of the app kept: all of the outbox under one key, and first messages under another */
  private async migrate(): Promise<void> {
    const queued: Record<string, Outgoing[]> = (await this.storage.get('outbox')) ?? {};
    const firsts: Record<string, { parts: MessagePart[]; sentAt: number }> = (await this.storage.get('first-messages')) ?? {};
    for (const [threadId, entries] of Object.entries(queued)) {
      for (const entry of entries) await this.storage.set(keyOf(threadId, entry.id), { ...entry, waiting: true });
    }
    for (const [threadId, { parts, sentAt }] of Object.entries(firsts)) {
      if (queued[threadId]) continue;
      const entry: Outgoing = { id: crypto.randomUUID(), parts, input: [], options: {} as ComposerOptions, queuedAt: sentAt, afterSeq: 0, unsure: true, first: true };
      await this.storage.set(keyOf(threadId, entry.id), entry);
    }
    await this.storage.delete('outbox');
    await this.storage.delete('first-messages');
  }
}

/** A message's parts as they outlast a reload, which a blob: URL doesn't: its images inline, from the input they became, and its uploaded files by where they are */
function lasting(parts: MessagePart[], input: UserInput[]): MessagePart[] {
  let image = 0;
  const images = input.filter((entry) => entry.type === 'image');
  return parts.map((part): MessagePart => {
    if (part.type !== 'media') return part;
    if (part.path) return { ...part, url: '' };
    if (!part.mimeType.startsWith('image/')) return part;
    const data = images[image++];
    return data ? { ...part, url: `data:${data.mimeType};base64,${data.data}` } : part;
  });
}
