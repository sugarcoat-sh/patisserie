import { ref, type Ref } from "vue";

/** Receives dictated text as it's recognised (a word or phrase at a time) */
export type DictationListener = (text: string) => void;

/**
 * Speech-to-text.
 * TODO: Replace the mock with a real recogniser. The interface (listening, start, stop) is what the UI uses.
 */
export class Dictation {
  public listening: Ref<boolean> = ref(false);

  private timer: ReturnType<typeof setInterval> | null = null;

  static async from(): Promise<Dictation> {
    return new Dictation();
  }

  public start(listener: DictationListener): void {
    if (this.listening.value) this.stop();
    this.listening.value = true;

    // Mock: "hear" a sentence word by word, then stop
    const words = 'Can you also check the staging logs for any errors since the last deploy?'.split(' ');
    let index = 0;
    this.timer = setInterval(() => {
      listener((index === 0 ? '' : ' ') + words[index]);
      index += 1;
      if (index >= words.length) this.stop();
    }, 160);
  }

  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.listening.value = false;
  }
}
