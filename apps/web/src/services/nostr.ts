import { computed, shallowRef, type ComputedRef, type ShallowRef } from "vue";
import { fingerprint, KIND, type Event, type NostrCleanup, type Pubkey, type RelayActivity, type RelayPool, type RelayStatus } from "@patisserie/core";

import type { Connections } from "./connections";
import type { Identity } from "./identity";
import type { Mesh } from "./mesh";

/*
 * The Nostr relays as this device sees them: how each is treating us (taking what we send, out of
 * reach, or refusing us), what went to and came from each, and, asked for in developer mode, what
 * each holds for the account.
 */

export type NostrDeps = {
  relays: RelayPool;
  identity: Identity;
  mesh: Mesh;
  connections: Connections;
};

/** One of the account's records, and how each relay holds it */
export type HeldRecord = {
  /** Its d-tag: what it is and who it's about */
  tag: string;
  type: string;
  /** Who it's about, by name when known (a link: from → to) */
  about: string | null;
  /** Who signed the newest copy */
  author: string;
  /** The newest copy any relay holds (seconds) */
  at: number;
  bytes: number;
  /** When relays may drop it (NIP-40), if ever */
  expires: number | null;
  /** Per relay, in the order of `RelayContents.urls`: the newest copy, an older one, or none */
  copies: ("newest" | "older" | "missing")[];
};

export type RelayContents = { urls: string[]; records: HeldRecord[]; readAt: number };

/** The log changes often while connecting; the page needn't redraw for every line */
const REDRAW_MS = 250;

export class Nostr {
  public status: ShallowRef<RelayStatus[]> = shallowRef([]);
  /** Newest first */
  public log: ShallowRef<RelayActivity[]> = shallowRef([]);
  /** Relays refusing what we send: a rate limit, a ban, one that wants payment */
  public blocking: ComputedRef<RelayStatus[]> = computed(() => this.status.value.filter((relay) => relay.state === "blocking"));

  private readonly deps: NostrDeps;
  private redraw: ReturnType<typeof setTimeout> | null = null;

  public constructor(deps: NostrDeps) {
    this.deps = deps;
    this.update();
    deps.relays.watch.onchange(() => {
      this.redraw ??= setTimeout(() => {
        this.redraw = null;
        this.update();
      }, REDRAW_MS);
    });
  }

  /** Ask each relay for everything it holds for the account. Only on request: it's a query to each */
  public async contents(): Promise<RelayContents> {
    const account = this.deps.identity.keys.value?.account;
    if (!account) throw new Error("Not signed in");
    const held = await this.deps.relays.queryEach({ kinds: [KIND.record], "#p": [account] });

    const slots = new Map<string, Event[]>();
    for (const { events } of held) {
      for (const event of events) {
        const key = `${event.pubkey}:${tag(event)}`;
        slots.set(key, [...slots.get(key) ?? [], event]);
      }
    }
    const records = [...slots.values()].map((copies) => {
      const newest = copies.reduce((a, b) => (b.created_at > a.created_at ? b : a));
      const [type, subjects] = splitTag(tag(newest));
      const expiration = newest.tags.find(([name]) => name === "expiration")?.[1];
      return {
        tag: tag(newest),
        type,
        about: subjects.length > 0 ? subjects.map((subject) => this.name(subject)).join(" → ") : null,
        author: this.name(newest.pubkey),
        at: newest.created_at,
        bytes: JSON.stringify(newest).length,
        expires: expiration ? Number(expiration) : null,
        copies: held.map(({ events }) => {
          const copy = events.find((event) => event.pubkey === newest.pubkey && tag(event) === tag(newest));
          return !copy ? "missing" : copy.created_at >= newest.created_at ? "newest" : "older";
        }),
      } satisfies HeldRecord;
    }).sort((a, b) => a.type.localeCompare(b.type) || b.at - a.at);
    return { urls: held.map(({ url }) => url), records, readAt: Date.now() };
  }

  /**
   * Ask a server which of the relay records it signed nothing uses any more, and unless `dryRun`,
   * to delete them. Only it can: deletions must be signed by a record's author
   */
  public async cleanup(server: Pubkey, dryRun: boolean): Promise<NostrCleanup> {
    return (await this.deps.connections.rpc(server)).call("nostr.cleanup", { dryRun });
  }

  /** A key, by the name the mesh knows it by */
  public name(pubkey: Pubkey): string {
    const view = this.deps.mesh.view.value;
    if (pubkey === this.deps.identity.keys.value?.account) return "the account";
    if (pubkey === this.deps.identity.keys.value?.device.pubkey) return "this device";
    return view?.nodes.get(pubkey)?.name ?? view?.admins.get(pubkey)?.name ?? fingerprint(pubkey);
  }

  private update(): void {
    this.status.value = this.deps.relays.status();
    this.log.value = [...this.deps.relays.watch.log].reverse();
  }
}

const tag = (event: Event) => event.tags.find(([name]) => name === "d")?.[1] ?? "";

/** `node:<pubkey>` → ['node', [pubkey]]; links name two (`link:<from>:<to>`) */
function splitTag(d: string): [string, Pubkey[]] {
  const [type = d, ...rest] = d.split(":");
  return [type, rest.filter((part) => /^[0-9a-f]{64}$/.test(part))];
}
