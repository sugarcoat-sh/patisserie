import type { Envelope } from "@patisserie/core";

import type { BaseStorage } from "@/utils/base-storage";

const PREFIX = 'events/';
/** Events a piece holds */
const PIECE = 100;

/** A run of a thread's events. `after`: the seq of the one before its first, by which it's known to follow what came before */
type Piece = { after: number; events: Envelope[] };

const piecesOf = (threadId: string) => `${PREFIX}${threadId}/`;
const keyOf = (threadId: string, piece: number) => `${piecesOf(threadId)}${String(piece).padStart(8, '0')}`;
const pieceOf = (event: Envelope) => Math.floor(event.seq / PIECE);

/**
 * The events of each thread this device has seen, kept so a conversation shows at once, and without
 * its server. In pieces of a hundred events, as writing holds the app up for as long as it takes to
 * copy what's written: a long conversation whole, each time it grew, was long enough to feel
 */
export class ConversationCache {
  public readonly storage: BaseStorage;
  /** The seq of the last event kept, by thread */
  private readonly kept = new Map<string, number>();
  /** Threads still kept as an earlier version of the app did: every event under the thread's own id */
  private readonly whole = new Set<string>();
  /** What's being written of each thread, one thing after another */
  private readonly writing = new Map<string, Promise<void>>();

  public constructor(storage: BaseStorage) {
    this.storage = storage;
  }

  /** Every thread with anything kept */
  public async threads(): Promise<Set<string>> {
    const keys = await this.storage.keys('');
    return new Set(keys.map((key) => (key.startsWith(PREFIX) ? key.slice(PREFIX.length, key.lastIndexOf('/')) : key)));
  }

  /** The seq of the last event kept of a thread, 0 when there's none: how far this device is with it, without reading it all */
  public async head(threadId: string): Promise<number> {
    const kept = this.kept.get(threadId);
    if (kept) return kept;
    const last = (await this.storage.keys(piecesOf(threadId))).sort().at(-1);
    const events = last ? ((await this.storage.get(last)) as Piece | null)?.events : (await this.storage.get(threadId)) as Envelope[] | null;
    return events?.at(-1)?.seq ?? 0;
  }

  /** What's kept of a thread, oldest first */
  public async load(threadId: string): Promise<Envelope[]> {
    const [whole, keys] = await Promise.all([this.storage.get(threadId) as Promise<Envelope[] | null>, this.storage.keys(piecesOf(threadId))]);
    const events = whole ?? [];
    if (whole) this.whole.add(threadId);
    const pieces = await Promise.all(keys.sort().map((key) => this.storage.get(key) as Promise<Piece | null>));
    for (const piece of pieces) {
      const last = events.at(-1)?.seq ?? 0;
      // Written by another window of the app that had fewer events: what comes after a gap is asked for again
      if (!piece || piece.after > last) break;
      for (const event of piece.events) if (event.seq > last) events.push(event);
    }
    this.kept.set(threadId, whole ? 0 : events.at(-1)?.seq ?? 0);
    return events;
  }

  /** Keep a thread's events, all of which are given: those that aren't yet are written, with the rest of the piece they start in */
  public save(threadId: string, events: Envelope[]): Promise<void> {
    return this.inTurn(threadId, async () => {
      const kept = this.kept.get(threadId) ?? 0;
      let start = events.length;
      while (start > 0 && events[start - 1]!.seq > kept) start--;
      const last = events.at(-1);
      if (!last || start === events.length) return;
      while (start > 0 && pieceOf(events[start - 1]!) === pieceOf(events[start]!)) start--;
      while (start < events.length) {
        const piece = pieceOf(events[start]!);
        let end = start;
        while (end < events.length && pieceOf(events[end]!) === piece) end++;
        await this.storage.set(keyOf(threadId, piece), { after: events[start - 1]?.seq ?? 0, events: events.slice(start, end) } satisfies Piece);
        start = end;
      }
      this.kept.set(threadId, last.seq);
      if (this.whole.delete(threadId)) await this.storage.delete(threadId);
    });
  }

  /** Forget a thread */
  public delete(threadId: string): Promise<void> {
    return this.inTurn(threadId, async () => {
      this.kept.delete(threadId);
      this.whole.delete(threadId);
      await this.storage.delete(threadId);
      for (const key of await this.storage.keys(piecesOf(threadId))) await this.storage.delete(key);
    });
  }

  /** After whatever is being written of the thread already. Never fails: what couldn't be kept is only slower to get, from its server */
  private inTurn(threadId: string, write: () => Promise<void>): Promise<void> {
    const before = this.writing.get(threadId) ?? Promise.resolve();
    const writing = before.then(write).catch((error: unknown) => console.warn(`Couldn’t keep thread ${threadId} on this device:`, error));
    this.writing.set(threadId, writing);
    void writing.then(() => {
      if (this.writing.get(threadId) === writing) this.writing.delete(threadId);
    });
    return writing;
  }
}
