import { SAMPLE_RATE } from './features'
import { Segmenter, type Segment } from './segments'
import { tidy } from './tidy'

/** What was heard of one stretch of speech. Its text may still change until it's `final` */
export type Heard = { id: number; text: string; final: boolean }

export type RecognizerDeps = {
  /** Once the model is loaded. Until then, sound waits */
  ready?: Promise<unknown> | undefined
  transcribe: (samples: Float32Array) => Promise<string>
  onheard: (heard: Heard) => void
  onerror: (error: unknown) => void
  /** Let what's waiting be handled (more sound, being told to stop) between one pass and the next */
  breathe: () => Promise<void>
  now?: () => number
}

/** How much of the silence after the last word the model gets: it goes by it for the full stop */
const TAIL = 0.3 * SAMPLE_RATE
/** How much more must have been said for what's being said to be worth transcribing again */
const MORE = 0.4 * SAMPLE_RATE

/**
 * Turns sound into text while it's still coming in. What's being said is transcribed over and over as it
 * grows, so the words show as they're spoken, and once more when the speaker pauses, for good
 */
export class Recognizer {
  private readonly deps: RecognizerDeps
  private readonly segmenter = new Segmenter()
  private readonly ended: Segment[] = []
  /** The last pass over what's being said */
  private latest = { id: -1, end: 0, text: '' }
  /** On a slow device a pass takes a while: rest as long as the last one took, or it would never do anything else */
  private restUntil = 0
  private busy = false
  private working = Promise.resolve()

  public constructor(deps: RecognizerDeps) {
    this.deps = deps
  }

  public push(samples: Float32Array): void {
    this.ended.push(...this.segmenter.push(samples))
    this.work()
  }

  /** No more sound is coming: resolves once all of it is text */
  public async finish(): Promise<void> {
    const segment = this.segmenter.cut()
    if (segment) this.ended.push(segment)
    this.work()
    await this.working
  }

  private work(): void {
    if (this.busy) return
    this.busy = true
    this.working = this.loop().catch(this.deps.onerror)
  }

  private async loop(): Promise<void> {
    try {
      await this.deps.ready
      for (;;) {
        if (await this.pass()) await this.deps.breathe()
        // More may have come while it found nothing to do, and been left to this loop
        else if (this.ended.length === 0) return
      }
    } finally {
      this.busy = false
    }
  }

  /** One pass over what most needs it. False when nothing does */
  private async pass(): Promise<boolean> {
    const now = this.deps.now ?? (() => performance.now())
    const done = this.ended.shift()
    const segment = done ?? this.segmenter.open
    if (!segment) return false
    const end = Math.min(segment.samples.length, segment.spoken + TAIL)
    const more = this.latest.id === segment.id ? end - this.latest.end : Infinity
    // At a pause it's worth it for less: that's when people stop, and then there's nothing left to wait for
    const paused = segment.samples.length >= segment.spoken + TAIL
    if (!done && (more === 0 || (more < MORE && !paused) || now() < this.restUntil)) return false

    // Nothing said since the last pass: it has it all, and stopping takes no time
    if (more !== 0) {
      const began = now()
      const text = tidy(await this.deps.transcribe(segment.samples.subarray(0, end)))
      this.restUntil = now() + (now() - began)
      this.latest = { id: segment.id, end, text }
    }
    this.deps.onheard({ id: segment.id, text: this.latest.text, final: done !== undefined })
    return true
  }
}
