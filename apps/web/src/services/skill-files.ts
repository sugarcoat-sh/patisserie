import { shallowRef, type ShallowRef } from "vue";
import {
  deletionRequests, KIND, openSkill, packFiles, sealSkill, skillFilter, skillHash,
  type Event, type Filter, type Keypair, type Relays, type SkillFile, type StoredSkill,
} from "@patisserie/core";

import type { BaseStorage } from "@/utils/base-storage";
import { pack, unpack } from "@/lib/unpack";

export type SkillFilesDeps = {
  relays: Relays;
  /** Where the records are kept between starts, so they're read from the relays once */
  storage?: BaseStorage;
};

/** Where a skill's files are, for the vault to hold */
export type StoredFiles = Pick<StoredSkill, "id" | "key" | "parts" | "bytes" | "hash">;

/** How long after starting relays are given the records they lack: rarely matters, so it's out of the way */
const FILL_DELAY_MS = 2 * 60_000;

/** Where the records of all of these are */
const filterFor = (skills: StoredSkill[]): Filter => ({ kinds: [KIND.record], "#d": skills.flatMap((skill) => skillFilter(skill)["#d"] ?? []) });

/**
 * The files of the vault's skills. Each skill's are records of their own on the relays (see skills.ts in
 * @patisserie/core), which say nothing without the key the vault has for them. Only the app reads them:
 * servers are pushed the files.
 */
export class SkillFiles {
  /** Files by their hash. Replaced, never changed */
  public files: ShallowRef<ReadonlyMap<string, SkillFile[]>> = shallowRef(new Map());

  private readonly relays: Relays;
  private readonly storage?: BaseStorage;
  /** The records held, by skill id */
  private readonly events = new Map<string, Event[]>();
  private wanted: StoredSkill[] = [];
  private stop: (() => void) | undefined;
  private filling: ReturnType<typeof setTimeout> | undefined;

  public constructor({ relays, storage }: SkillFilesDeps) {
    this.relays = relays;
    this.storage = storage;
  }

  /** Have the files of these skills, and no others: from this device, or else the relays, as they come */
  public async want(skills: StoredSkill[]): Promise<void> {
    this.wanted = skills;
    const ids = new Set(skills.map((skill) => skill.id));
    for (const id of [...this.events.keys()].filter((id) => !ids.has(id))) this.events.delete(id);
    await Promise.all(skills.filter((skill) => !this.events.has(skill.id)).map(async (skill) => {
      const kept = await this.storage?.get(skill.id).catch(() => null) as Event[] | null | undefined;
      if (kept && !this.events.has(skill.id)) this.events.set(skill.id, kept);
      await this.open(skill);
    }));
    if (this.wanted !== skills) return;
    this.listen();
    this.fillLater();
    void this.tidy(ids);
  }

  /** Whether every wanted skill's files are here */
  public get complete(): boolean {
    return this.wanted.every((skill) => this.files.value.has(skill.hash));
  }

  /** Put a skill's files on the relays */
  public async store(files: SkillFile[], signer: Keypair): Promise<StoredFiles> {
    const packed = await pack(packFiles(files));
    const { events, ...stored } = sealSkill(packed, signer);
    // One at a time: relays turn away a client that writes in bursts
    for (const event of events) await this.relays.publish(event);
    const hash = skillHash(files);
    this.events.set(stored.id, events);
    this.files.value = new Map(this.files.value).set(hash, files);
    await this.keep(stored.id);
    return { ...stored, hash, bytes: packed.length };
  }

  /** Ask the relays to drop a skill's records, as nothing refers to them any more. Only their writer can: others stay, unreadable */
  public async remove(skill: StoredSkill, signer: Keypair): Promise<void> {
    const events = this.events.get(skill.id) ?? [];
    this.events.delete(skill.id);
    await this.storage?.delete(skill.id).catch(() => {});
    for (const request of deletionRequests(events, signer)) await this.relays.publish(request).catch(() => {});
  }

  public clear(): void {
    this.stop?.();
    this.stop = undefined;
    clearTimeout(this.filling);
    this.wanted = [];
    this.events.clear();
    this.files.value = new Map();
  }

  /** Follow the relays for what's missing, until it's here: another device may still be writing it */
  private listen(): void {
    this.stop?.();
    this.stop = undefined;
    const missing = this.wanted.filter((skill) => !this.files.value.has(skill.hash));
    if (missing.length === 0) return;
    const byTag = new Map(missing.flatMap((skill) => (skillFilter(skill)["#d"] ?? []).map((tag) => [tag, skill] as const)));
    this.stop = this.relays.subscribe(filterFor(missing), (event) => {
      const skill = byTag.get(event.tags.find(([name]) => name === "d")?.[1] ?? "");
      if (!skill || this.files.value.has(skill.hash)) return;
      const held = this.events.get(skill.id) ?? [];
      if (held.some((other) => other.id === event.id)) return;
      this.events.set(skill.id, [...held, event]);
      void this.open(skill).then((opened) => {
        if (opened) void this.keep(skill.id);
        if (this.complete) {
          this.stop?.();
          this.stop = undefined;
        }
      });
    });
  }

  /** Read a skill's files out of the records held. What isn't what the vault says it is doesn't count */
  private async open(skill: StoredSkill): Promise<boolean> {
    if (this.files.value.has(skill.hash)) return true;
    try {
      const packed = openSkill(skill, this.events.get(skill.id) ?? []);
      if (!packed) return false;
      const files = JSON.parse(await unpack(packed)) as SkillFile[];
      if (skillHash(files) !== skill.hash) return false;
      this.files.value = new Map(this.files.value).set(skill.hash, files);
      return true;
    } catch {
      return false;
    }
  }

  private async keep(id: string): Promise<void> {
    // Not kept (no room, say): they're read from the relays again next time
    await this.storage?.set(id, this.events.get(id) ?? []).catch(() => {});
  }

  /** Drop what this device kept of skills that are gone */
  private async tidy(ids: Set<string>): Promise<void> {
    const kept = await this.storage?.keys("").catch(() => []) ?? [];
    for (const id of kept) if (!ids.has(id) && !this.events.has(id)) await this.storage?.delete(id).catch(() => {});
  }

  /** A relay that was down when a skill was saved, or added since, gets its records too */
  private fillLater(): void {
    clearTimeout(this.filling);
    if (this.wanted.length === 0) return;
    this.filling = setTimeout(() => {
      const whole = this.wanted.filter((skill) => this.events.get(skill.id)?.length === skill.parts);
      void this.relays.fill?.(filterFor(whole), whole.flatMap((skill) => this.events.get(skill.id)!)).catch(() => {});
    }, FILL_DELAY_MS);
  }
}
