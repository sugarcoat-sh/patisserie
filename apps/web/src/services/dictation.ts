import { ref, type Ref } from "vue";

import { DictatedText } from "@/lib/dictation/draft";
import type { Listening, SpeechEngine } from "@/lib/dictation/engine";
import type { Heard } from "@/lib/dictation/recognizer";

import type { Composer } from "./composer";

export type DictationDeps = {
  composer: Composer;
  /** What turns speech into text. Without one (the landing page's demo) there's no dictation */
  engine?: SpeechEngine | undefined;
}

/**
 *  - `downloading`: getting the speech model, the first time
 *  - `starting`: asking for the microphone
 *  - `finishing`: the microphone is off, and the last of what was said is on its way
 */
export type DictationState = 'off' | 'downloading' | 'starting' | 'listening' | 'finishing';

/** With nothing said for this long, whoever was speaking has left: don't go on listening */
const FORGOTTEN_MS = 60_000;
/** The model takes some 400 MB of memory: give it back once dictating seems over */
const UNLOAD_MS = 3 * 60_000;
/** The last of what was said takes a fraction of a second. Past this, the user may well not want to wait. Not before, or tapping twice would lose it */
const SLOW_MS = 2000;

/**
 * Speech to text for the composer. All of it happens on this device: the model is downloaded once
 * (lib/dictation/model.ts), and what's said goes nowhere but into the draft
 */
export class Dictation {
  private readonly composer: Composer;
  private readonly engine: SpeechEngine | undefined;

  public readonly available: boolean;
  /** The size of the download it takes before the first time */
  public readonly bytes: number;

  public readonly state: Ref<DictationState> = ref('off');
  /** Whose draft it's going into */
  public readonly threadId: Ref<string | null> = ref(null);
  /** The model is on this device. Null until that's been looked up */
  public readonly downloaded: Ref<boolean | null> = ref(null);
  /** How much of the model has been downloaded, from 0 to 1 */
  public readonly progress: Ref<number> = ref(0);
  /** How loud it is, from 0 to 1 */
  public readonly level: Ref<number> = ref(0);
  /** It's taking long over the last of what was said: the user can `giveUp` on it */
  public readonly slow: Ref<boolean> = ref(false);
  public readonly error: Ref<string> = ref('');
  /** The thread it went wrong in. Null when that was getting the model */
  private readonly failedIn: Ref<string | null> = ref(null);

  private text: DictatedText | null = null;
  private listening: Listening | null = null;
  private finished: Promise<boolean> | null = null;
  /** Nothing of what was said has been lost, to a failure or to the user giving up on it */
  private whole = true;
  /** While the user is composing a character: what was heard meanwhile, by stretch */
  private held: Map<number, Heard> | null = null;
  private forgotten: ReturnType<typeof setTimeout> | undefined;
  private unloading: ReturnType<typeof setTimeout> | undefined;
  private slowly: ReturnType<typeof setTimeout> | undefined;

  public constructor(deps: DictationDeps) {
    this.composer = deps.composer;
    this.engine = deps.engine;
    this.available = deps.engine?.supported ?? false;
    this.bytes = deps.engine?.bytes ?? 0;
    if (this.available) void deps.engine!.kept().catch(() => false).then((kept) => (this.downloaded.value ??= kept));
  }

  /** Whether what's said now goes into this thread's draft */
  public in(threadId: string): boolean {
    return this.threadId.value === threadId;
  }

  /** What went wrong dictating into this thread, until the next time */
  public errorIn(threadId: string): string {
    return this.failedIn.value === threadId ? this.error.value : '';
  }

  public dismissError(): void {
    this.error.value = '';
  }

  /** Get the model, before the first time. True once it's here */
  public async download(): Promise<boolean> {
    if (!this.engine || this.state.value !== 'off') return false;
    this.error.value = '';
    this.failedIn.value = null;
    this.progress.value = 0;
    this.state.value = 'downloading';
    try {
      await this.engine.download((part) => (this.progress.value = part));
      this.downloaded.value = true;
    } catch (error) {
      // Called off: nothing went wrong
      if (this.state.value === 'downloading') this.error.value = `Couldn’t get dictation ready: ${reason(error)}`;
      // Called off with all of it here, it stays, and can be removed
      this.downloaded.value = await this.engine.kept().catch(() => false);
    }
    this.state.value = 'off';
    this.unloadLater();
    return this.downloaded.value === true;
  }

  public cancelDownload(): void {
    if (this.state.value !== 'downloading') return;
    this.state.value = 'off';
    this.engine?.unload();
  }

  /** Start listening, what's said taking the place of the selection in the thread's draft. Call it as the user taps */
  public async start(threadId: string, selectionStart?: number, selectionEnd?: number): Promise<void> {
    if (!this.engine || this.state.value !== 'off') return;
    clearTimeout(this.unloading);
    this.error.value = '';
    this.failedIn.value = threadId;
    this.whole = true;
    this.level.value = 0;
    this.state.value = 'starting';
    this.threadId.value = threadId;
    this.text = new DictatedText(this.composer.for(threadId).draft, selectionStart, selectionEnd);
    try {
      const listening = this.engine.listen({
        onheard: (heard) => this.heard(heard),
        onlevel: (level) => (this.level.value = level),
        onend: () => void this.finish(),
        onfail: (error) => this.fail(error),
      });
      // Meanwhile, so it's ready about when they've said something. What's said before then waits
      this.engine.load().catch((error: unknown) => this.fail(error));
      this.listening = await listening;
    } catch (error) {
      if (this.state.value === 'starting') this.fail(error);
      this.reset();
      return;
    }
    // The model failed, or the user went elsewhere, while the browser asked about the microphone
    if (this.state.value !== 'starting') {
      await this.listening.finish().catch(() => {});
      this.reset();
      return;
    }
    this.state.value = 'listening';
    this.expectSpeech();
  }

  /** Stop listening. Resolves once what was said is in the draft: with false when some of it won't be */
  public finish(): Promise<boolean> {
    if (this.state.value === 'starting') {
      // The microphone isn't open yet, so nothing was said: `start` sees that it's no longer wanted
      this.state.value = 'finishing';
      this.threadId.value = null;
      return Promise.resolve(true);
    }
    if (this.state.value !== 'listening') return this.finished ?? Promise.resolve(true);
    this.state.value = 'finishing';
    clearTimeout(this.forgotten);
    this.slowly = setTimeout(() => (this.slow.value = true), SLOW_MS);
    this.finished = this.listening!.finish().catch((error: unknown) => this.fail(error)).then(() => {
      this.release();
      this.reset();
      return this.whole;
    });
    return this.finished;
  }

  /** Don't wait any longer for the last of what was said */
  public giveUp(): void {
    if (!this.slow.value) return;
    this.whole = false;
    this.engine?.unload();
  }

  /** The user is composing a character, which text put in meanwhile would break off: what's heard waits for `release` */
  public hold(): void {
    this.held ??= new Map();
  }

  public release(): void {
    const held = this.held;
    this.held = null;
    for (const heard of [...(held?.values() ?? [])].sort((a, b) => a.id - b.id)) this.write(heard);
  }

  /** Where a caret in the draft goes with the latest words in, from where it was before them */
  public follow(at: number): number {
    return this.text?.follow(at) ?? at;
  }

  /** Give back the space the model takes on this device. Dictating again downloads it again */
  public async remove(): Promise<void> {
    const finished = this.finish();
    // Removing it stops it, however much there was still to do
    this.whole = false;
    await this.engine?.forget();
    await finished;
    clearTimeout(this.unloading);
    this.downloaded.value = false;
  }

  private heard(heard: Heard): void {
    if (heard.text) this.expectSpeech();
    if (this.held) this.held.set(heard.id, heard);
    else this.write(heard);
  }

  private write(heard: Heard): void {
    if (!this.text || !this.threadId.value) return;
    const composer = this.composer.for(this.threadId.value);
    if (composer.draft !== this.text.draft) this.text.edited(composer.draft);
    composer.draft = this.text.hear(heard);
  }

  private expectSpeech(): void {
    clearTimeout(this.forgotten);
    if (this.state.value === 'listening') this.forgotten = setTimeout(() => void this.finish(), FORGOTTEN_MS);
  }

  private fail(error: unknown): void {
    // Only the first one matters, and none does once it isn't wanted any more
    if (this.state.value === 'off' || !this.whole || (this.state.value === 'finishing' && !this.listening)) return;
    this.whole = false;
    if (error instanceof Error && error.name === 'ModelMissing') this.downloaded.value = false;
    this.error.value = `Couldn’t listen: ${reason(error)}`;
    if (this.state.value === 'starting' || this.state.value === 'listening') void this.finish();
  }

  private reset(): void {
    clearTimeout(this.forgotten);
    clearTimeout(this.slowly);
    this.slow.value = false;
    this.text = this.listening = this.finished = null;
    this.threadId.value = null;
    this.state.value = 'off';
    this.level.value = 0;
    this.unloadLater();
  }

  private unloadLater(): void {
    clearTimeout(this.unloading);
    this.unloading = setTimeout(() => this.engine?.unload(), UNLOAD_MS);
  }
}

function reason(error: unknown): string {
  const name = error instanceof Error || error instanceof DOMException ? error.name : '';
  if (name === 'NotAllowedError') return 'the microphone is blocked. Allow it for Patisserie in your browser’s or system’s settings.';
  if (name === 'NotFoundError') return 'no microphone was found.';
  if (name === 'NotReadableError') return 'another app is using the microphone.';
  if (name === 'ModelMissing') return 'the speech model isn’t on this device any more. Tap the microphone to download it again.';
  if (name === 'QuotaExceededError') return 'there isn’t enough space on this device.';
  const message = error instanceof Error ? error.message : String(error);
  if (/bad_alloc|out of memory/i.test(message)) return 'this device ran out of memory for it.';
  return /[.?!]$/.test(message) ? message : `${message}.`;
}
