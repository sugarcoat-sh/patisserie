import { SAMPLE_RATE } from './features'

/** How many of the slower rate's samples the filter looks to each side: enough that nothing audible folds back */
const REACH = 16

/**
 * Sound from the microphone's rate to the model's, chunk by chunk. An AudioContext could be asked for the
 * model's rate, but Firefox won't connect a microphone to one that isn't at its own
 */
export class Resampler {
  /** Output sample n is at n * step / phases of the input */
  private readonly phases: number
  private readonly step: number
  private readonly half: number
  /** The filter at each of the places between two samples an output can fall */
  private readonly kernels: Float32Array[]
  /** What's come in and is still in reach, starting (as if after silence) `half` before the first sample */
  private held: Float32Array
  /** The next output's place in `held`, in phases */
  private next: number

  public constructor(from: number) {
    const divisor = gcd(from, SAMPLE_RATE)
    this.phases = SAMPLE_RATE / divisor
    this.step = from / divisor
    const ratio = Math.max(1, from / SAMPLE_RATE)
    this.half = Math.ceil(REACH * ratio)
    this.kernels = Array.from({ length: this.phases }, (_, phase) => {
      const kernel = Float32Array.from({ length: this.half * 2 }, (_, i) => {
        const distance = i - this.half + 1 - phase / this.phases
        const x = (Math.PI * distance) / ratio
        const window = Math.abs(distance) < this.half ? 0.5 + 0.5 * Math.cos((Math.PI * distance) / this.half) : 0
        return (x === 0 ? 1 : Math.sin(x) / x) * window
      })
      const sum = kernel.reduce((total, weight) => total + weight, 0)
      return kernel.map((weight) => weight / sum)
    })
    this.held = new Float32Array(this.half - 1)
    this.next = (this.half - 1) * this.phases
  }

  public push(chunk: Float32Array): Float32Array {
    if (this.phases === 1 && this.step === 1) return chunk
    const input = new Float32Array(this.held.length + chunk.length)
    input.set(this.held)
    input.set(chunk, this.held.length)
    // The last output whose filter doesn't reach past what's here
    const count = Math.max(0, Math.ceil(((input.length - this.half) * this.phases - this.next) / this.step))
    const out = new Float32Array(count)
    for (let n = 0; n < count; n++, this.next += this.step) {
      const kernel = this.kernels[this.next % this.phases]!
      const first = Math.floor(this.next / this.phases) - this.half + 1
      let sum = 0
      for (let i = 0; i < kernel.length; i++) sum += kernel[i]! * input[first + i]!
      out[n] = sum
    }
    const done = Math.min(input.length, Math.floor(this.next / this.phases) - this.half + 1)
    this.held = input.slice(done)
    this.next -= done * this.phases
    return out
  }
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))
