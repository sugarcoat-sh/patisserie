/*
 * What the speech model hears: sound as 80 bands of loudness, a hundred times a second. This is NVIDIA
 * NeMo's log-mel front end, which the model was trained with, so it has to match to the letter
 */

export const SAMPLE_RATE = 16_000
export const BANDS = 80

const FFT = 512
const HOP = 160
const WINDOW = 400
const BINS = FFT / 2 + 1
const PRE_EMPHASIS = 0.97

export type Features = {
  /** `frames` rows of BANDS values */
  data: Float32Array
  frames: number
  /** How many of the frames are sound: the last is only padding */
  valid: number
}

const hann = Float64Array.from({ length: WINDOW }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (WINDOW - 1)))
const cosines = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos((2 * Math.PI * i) / FFT))
const sines = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.sin((2 * Math.PI * i) / FFT))
const reversed = Uint16Array.from({ length: FFT }, (_, i) => {
  let out = 0
  for (let bit = 0; bit < Math.log2(FFT); bit++) out |= ((i >> bit) & 1) << (Math.log2(FFT) - 1 - bit)
  return out
})

/** Slaney's mel scale: linear up to 1 kHz, logarithmic from there */
const LOG_STEP = Math.log(6.4) / 27
const toMel = (hz: number) => (hz < 1000 ? hz / (200 / 3) : 15 + Math.log(hz / 1000) / LOG_STEP)
const toHz = (mel: number) => (mel < 15 ? mel * (200 / 3) : 1000 * Math.exp(LOG_STEP * (mel - 15)))

/** Each band's triangle over the spectrum, with where it starts: the rest of it is zeros */
export const filters = Array.from({ length: BANDS }, (_, band) => {
  const edge = (i: number) => toHz((toMel(SAMPLE_RATE / 2) * i) / (BANDS + 1))
  const [low, middle, high] = [edge(band), edge(band + 1), edge(band + 2)]
  const weights = Array.from({ length: BINS }, (_, bin) => {
    const hz = (bin * SAMPLE_RATE) / FFT
    return Math.max(0, Math.min((hz - low) / (middle - low), (high - hz) / (high - middle))) * (2 / (high - low))
  })
  const start = weights.findIndex((weight) => weight > 0)
  return { start, weights: Float64Array.from(weights.filter((weight) => weight > 0)) }
})

/** `samples`: mono, at SAMPLE_RATE, from -1 to 1 */
export function features(samples: Float32Array): Features {
  const frames = Math.floor(samples.length / HOP) + 1
  const valid = Math.max(1, frames - 1)
  const data = new Float32Array(frames * BANDS)
  const real = new Float64Array(FFT)
  const imaginary = new Float64Array(FFT)
  const power = new Float64Array(BINS)

  for (let frame = 0; frame < frames; frame++) {
    real.fill(0)
    imaginary.fill(0)
    // Frames are centred on their time, so the first reaches back before the sound begins
    const start = frame * HOP - WINDOW / 2
    for (let i = Math.max(0, -start); i < WINDOW && start + i < samples.length; i++) {
      const at = start + i
      const emphasized = samples[at]! - (at > 0 ? PRE_EMPHASIS * samples[at - 1]! : 0)
      real[reversed[(FFT - WINDOW) / 2 + i]!] = emphasized * hann[i]!
    }
    transform(real, imaginary)
    for (let bin = 0; bin < BINS; bin++) power[bin] = real[bin]! ** 2 + imaginary[bin]! ** 2
    for (let band = 0; band < BANDS; band++) {
      const { start, weights } = filters[band]!
      let sum = 0
      for (let i = 0; i < weights.length; i++) sum += weights[i]! * power[start + i]!
      data[frame * BANDS + band] = Math.log(sum + 2 ** -24)
    }
  }

  // Each band against its own average, so how loud somebody speaks makes no difference
  for (let band = 0; band < BANDS; band++) {
    let mean = 0
    for (let frame = 0; frame < valid; frame++) mean += data[frame * BANDS + band]! / valid
    let variance = 0
    for (let frame = 0; frame < valid; frame++) variance += (data[frame * BANDS + band]! - mean) ** 2
    const deviation = Math.sqrt(variance / Math.max(1, valid - 1)) + 1e-5
    for (let frame = 0; frame < frames; frame++) {
      const at = frame * BANDS + band
      data[at] = frame < valid ? (data[at]! - mean) / deviation : 0
    }
  }
  return { data, frames, valid }
}

/** A Fourier transform in place, of values already in bit-reversed order */
function transform(real: Float64Array, imaginary: Float64Array): void {
  for (let size = 2; size <= FFT; size *= 2) {
    const half = size / 2
    const step = FFT / size
    for (let block = 0; block < FFT; block += size) {
      for (let i = 0; i < half; i++) {
        const [cos, sin, a, b] = [cosines[i * step]!, sines[i * step]!, block + i, block + i + half]
        const re = real[b]! * cos + imaginary[b]! * sin
        const im = imaginary[b]! * cos - real[b]! * sin
        real[b] = real[a]! - re
        imaginary[b] = imaginary[a]! - im
        real[a]! += re
        imaginary[a]! += im
      }
    }
  }
}
