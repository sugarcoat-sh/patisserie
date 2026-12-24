import * as ort from 'onnxruntime-web/wasm'

import { forgetOlder, modelFiles, runtimeFile } from './model'
import { Recognizer, type Heard } from './recognizer'
import { Resampler } from './resample'
import { transcribe, type Model } from './transcribe'

/*
 * Runs the speech model away from the page, which would freeze for each pass otherwise. Sound may come
 * before the model is loaded: it waits, so nothing said while it loads is lost
 */

export type ToWorker =
  /** Get the model ready, downloading it if it isn't kept and `download` is set. `runtime`: where the app has what runs it */
  | { type: 'load'; runtime: string; download: boolean }
  /** The user is speaking, with the microphone at `rate` */
  | { type: 'start'; rate: number }
  | { type: 'sound'; samples: Float32Array<ArrayBuffer> }
  | { type: 'finish' }

export type FromWorker =
  | { type: 'progress'; bytes: number }
  | { type: 'ready' }
  | { type: 'heard'; heard: Heard }
  /** Everything said is text */
  | { type: 'finished' }
  | { type: 'failed'; name: string; message: string }

const post = (message: FromWorker) => postMessage(message)
const failed = (error: unknown) => {
  // What it is goes by its name (no space left, say): the browser's message may not be fit to show
  const { name, message } = error instanceof Error || error instanceof DOMException ? error : new Error(String(error))
  post({ type: 'failed', name, message })
}

let model: Promise<Model> | undefined
let resampler: Resampler | undefined
let recognizer: Recognizer | undefined

async function load(runtime: string, download: boolean): Promise<Model> {
  const [files, wasmBinary] = await Promise.all([modelFiles(download, (bytes) => post({ type: 'progress', bytes })), runtimeFile(runtime)])
  ort.env.wasm.wasmBinary = wasmBinary
  // More would need the page isolated from other sites, which the app's host can't say
  ort.env.wasm.numThreads = 1
  ort.env.logLevel = 'error'
  const session = async (data: Uint8Array<ArrayBuffer>) => {
    const created = await ort.InferenceSession.create(data, { executionProviders: ['wasm'] })
    // It has a copy of its own by now. Browsers take their time to let go of this one, which is as large as the model
    if ('transfer' in data.buffer) (data.buffer as { transfer: (bytes: number) => unknown }).transfer(0)
    return created
  }
  const vocabulary = JSON.parse(new TextDecoder().decode(files.tokenizer)) as { model: { vocab: [piece: string, score: number][] } }
  return {
    encoder: await session(files.encoder),
    decoder: await session(files.decoder),
    joint: await session(files.joint),
    pieces: vocabulary.model.vocab.map(([piece]) => piece),
  }
}

addEventListener('message', ({ data: message }: MessageEvent<ToWorker>) => {
  switch (message.type) {
    case 'load':
      model ??= load(message.runtime, message.download)
      model.then(() => {
        post({ type: 'ready' })
        // Only housekeeping: it can go wrong without anybody minding
        forgetOlder(message.runtime).catch(() => {})
      }, failed)
      break
    case 'start':
      resampler = new Resampler(message.rate)
      recognizer = new Recognizer({
        ready: model,
        transcribe: async (samples) => transcribe(ort.Tensor, await model!, samples),
        onheard: (heard) => post({ type: 'heard', heard }),
        onerror: failed,
        // To the back of the queue, behind the sound that came in meanwhile
        breathe: () => new Promise((resolve) => setTimeout(resolve)),
      })
      break
    case 'sound':
      if (resampler) recognizer?.push(resampler.push(message.samples))
      break
    case 'finish': {
      const finishing = recognizer
      recognizer = undefined
      void Promise.resolve(finishing?.finish()).then(() => post({ type: 'finished' }))
    }
  }
})
