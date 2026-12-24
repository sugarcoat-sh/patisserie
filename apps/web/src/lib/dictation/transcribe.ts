import type { InferenceSession, Tensor, TypedTensor } from 'onnxruntime-web/wasm'

import { BANDS, features } from './features'

/** The three parts of the model: what hears, what it has written so far, and what joins the two into the next word piece */
export type Model = {
  encoder: InferenceSession
  decoder: InferenceSession
  joint: InferenceSession
  /** The word pieces, by id */
  pieces: string[]
}

/** "Nothing more here": move on through the sound. One past the last word piece */
const BLANK = 1024
const ENCODED = 512
const STATE = 640
/** So that it can't stay in one place writing forever */
const MOST_AT_ONCE = 10

/**
 * Speech to text: Kirinki-110M, a transducer that hears all of `samples` at once, then walks through it
 * writing word pieces, each saying how far on to go. Unlike models that write freely (Whisper), it has
 * nothing to write where nothing is said, so silence doesn't come out as words
 */
export async function transcribe(tensor: typeof Tensor, model: Model, samples: Float32Array): Promise<string> {
  const { data, frames, valid } = features(samples)
  const encoded = await model.encoder.run({
    input_features: new tensor('float32', data, [1, frames, BANDS]),
    attention_mask: new tensor('int64', new BigInt64Array(frames).fill(1n, 0, valid), [1, frames]),
  })
  const sound = encoded.last_hidden_state!.data as Float32Array
  const length = Number((encoded.encoder_lengths!.data as BigInt64Array)[0])

  let h = new tensor('float32', new Float32Array(STATE), [1, 1, STATE]) as Tensor
  let c = new tensor('float32', new Float32Array(STATE), [1, 1, STATE]) as Tensor
  const write = (piece: number) => model.decoder.run({
    input_ids: new tensor('int64', BigInt64Array.of(BigInt(piece)), [1, 1]) as TypedTensor<'int64'>, 'past_state.h': h, 'past_state.c': c,
  })
  // It's told that it begins, but the state that comes of that isn't kept: that's how it was trained
  let written = (await write(BLANK)).decoder_hidden_states!

  const pieces: number[] = []
  let atOnce = 0
  for (let at = 0; at < length;) {
    const next = await model.joint.run({
      encoder_hidden_states: new tensor('float32', sound.subarray(at * ENCODED, (at + 1) * ENCODED), [1, 1, ENCODED]),
      decoder_hidden_states: written,
    })
    const piece = highest(next.token_logits!.data as Float32Array)
    const onward = highest(next.duration_logits!.data as Float32Array)
    if (piece === BLANK) {
      at += Math.max(1, onward)
      atOnce = 0
      continue
    }
    pieces.push(piece)
    const state = await write(piece)
    written = state.decoder_hidden_states!
    h = state['present_state.h']!
    c = state['present_state.c']!
    atOnce = onward > 0 ? 0 : atOnce + 1
    at += atOnce === MOST_AT_ONCE ? 1 : onward
    if (atOnce === MOST_AT_ONCE) atOnce = 0
  }
  return pieces.map((piece) => model.pieces[piece] ?? '').join('').replaceAll('▁', ' ').trim()
}

function highest(values: Float32Array): number {
  let best = 0
  for (let i = 1; i < values.length; i++) if (values[i]! > values[best]!) best = i
  return best
}
