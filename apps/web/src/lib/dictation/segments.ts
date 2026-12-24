import { SAMPLE_RATE } from './features'

/** A stretch of speech, transcribed as one */
export type Segment = {
  id: number
  samples: Float32Array
  /** Where the last speech in it ends */
  spoken: number
}

/** Loudness is judged this many samples at a time (20 ms) */
const FRAME = SAMPLE_RATE / 50
const seconds = (value: number) => Math.round(value * SAMPLE_RATE)

/** Kept from before the first word, whose start is often too quiet to notice */
const LEAD = seconds(0.4)
/** Nothing is said until this much of the last `LEAD` was loud: a key or a cough isn't speech */
const ONSET = seconds(0.1)
/** A pause this long ends a segment… */
const PAUSE = seconds(0.8)
/** …once there's this much of it: the model punctuates better with more to go on */
const ENOUGH = seconds(4)
/** Somebody who has stopped for this long has finished what they were saying, however short */
const LONG_PAUSE = seconds(1.6)
/** Longer than this without a pause, it's cut at its quietest: the model was trained on 15 seconds at most */
const LONGEST = seconds(15)
const CUT_WITHIN = seconds(5)
/** Quieter than this is silence however quiet the room (in dB of full scale) */
const SILENT = -62

/** Splits what the microphone hears where the speaker pauses, so that what's done is transcribed once and only what's being said again and again */
export class Segmenter {
  private buffer = new Float32Array(LONGEST * 2)
  private length = 0
  /** How much of the buffer has been judged, a frame at a time */
  private judged = 0
  private levels: number[] = []
  /** Which frames were speech */
  private loud: boolean[] = []
  private spoken = 0
  private heard = false
  private id = 0
  /** How loud the room is, and the speaker. Followed as they change, so neither a fan nor a soft voice confuses it */
  private room = -50
  private voice = -30

  /** What's being said now. Null while nobody has spoken since the last segment */
  public get open(): Segment | null {
    return this.heard ? { id: this.id, samples: this.buffer.slice(0, this.length), spoken: this.spoken } : null
  }

  /** Returns the segments that ended */
  public push(samples: Float32Array): Segment[] {
    const ended: Segment[] = []
    // In pieces, so a long stretch at once (from before the model was ready) is split as it would have been live
    for (let at = 0; at < samples.length; at += FRAME) {
      const piece = samples.subarray(at, at + FRAME)
      if (this.length + piece.length > this.buffer.length) this.grow()
      this.buffer.set(piece, this.length)
      this.length += piece.length
      while (this.judged + FRAME <= this.length) {
        this.judge()
        const segment = this.end()
        if (segment) ended.push(segment)
      }
    }
    return ended
  }

  /** End the segment here, if there's any speech in it */
  public cut(at = this.length): Segment | null {
    const segment = this.heard ? { id: this.id++, samples: this.buffer.slice(0, at), spoken: Math.min(this.spoken, at) } : null
    this.drop(at)
    return segment
  }

  private judge(): void {
    let sum = 0
    for (let i = this.judged; i < this.judged + FRAME; i++) sum += this.buffer[i]! ** 2
    const level = 10 * Math.log10(sum / FRAME + 1e-10)
    this.judged += FRAME
    // Down at once and up slowly for the room; the other way round for the voice
    this.room += level < this.room ? 0.3 * (level - this.room) : 0.06
    this.voice = Math.max(this.room + 12, this.voice + (level > this.voice ? 0.3 * (level - this.voice) : -0.04))
    const loud = level > Math.max(SILENT, this.room + 0.35 * (this.voice - this.room))
    this.levels.push(level)
    this.loud.push(loud)
    if (loud) this.spoken = this.judged
    if (this.heard) return
    if (this.loud.slice(-LEAD / FRAME).filter(Boolean).length * FRAME >= ONSET) this.heard = true
    else if (this.length > LEAD) this.drop(this.length - LEAD)
  }

  private end(): Segment | null {
    if (!this.heard) return null
    const pause = this.judged - this.spoken
    if (pause >= LONG_PAUSE || (pause >= PAUSE && this.spoken >= ENOUGH)) return this.cut(this.judged)
    return this.judged >= LONGEST ? this.cut(this.quietest()) : null
  }

  /** The middle of the quietest moment (100 ms) lately */
  private quietest(): number {
    const width = 5
    let [best, least] = [this.levels.length, Infinity]
    for (let i = Math.max(0, this.levels.length - CUT_WITHIN / FRAME); i + width <= this.levels.length; i++) {
      const level = this.levels.slice(i, i + width).reduce((sum, value) => sum + value, 0)
      if (level < least) [best, least] = [i + width / 2, level]
    }
    return Math.floor(best * FRAME)
  }

  /** Forget everything before `at`. What's after it may be speech already, as when a long segment was cut */
  private drop(at: number): void {
    this.buffer.copyWithin(0, at, this.length)
    this.length -= at
    const frames = Math.min(this.levels.length, Math.floor(at / FRAME))
    this.levels.splice(0, frames)
    this.loud.splice(0, frames)
    this.judged = this.levels.length * FRAME
    this.spoken = (this.loud.lastIndexOf(true) + 1) * FRAME
    this.heard = this.loud.filter(Boolean).length * FRAME >= ONSET
  }

  private grow(): void {
    const larger = new Float32Array(this.buffer.length * 2)
    larger.set(this.buffer)
    this.buffer = larger
  }
}
