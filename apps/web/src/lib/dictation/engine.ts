import runtime from 'onnxruntime-web/ort-wasm-simd-threaded.wasm?url'

import capture from './capture.worklet?worker&url'
import { forgetModel, holdModel, MODEL_BYTES, modelKept } from './model'
import type { Heard } from './recognizer'
import type { FromWorker, ToWorker } from './worker'

export type ListenEvents = {
  onheard: (heard: Heard) => void
  /** How loud it is, from 0 to 1 */
  onlevel: (level: number) => void
  /** The microphone was taken away (unplugged, a call came in) */
  onend: () => void
  /** Nothing more will be heard: the model failed, or was stopped */
  onfail: (error: Error) => void
}

export type Listening = {
  /** Stop listening. Resolves once all that was said has been heard */
  finish: () => Promise<void>
}

/** Speech to text on this device: what services/dictation.ts goes by, so that tests and the landing page's demo can do without a browser's */
export type SpeechEngine = {
  /** The browser has all it takes */
  supported: boolean
  /** How much there is to download before the first time */
  bytes: number
  /** Whether that's been downloaded */
  kept: () => Promise<boolean>
  /** Get the model onto this device, and ready. `onprogress`: how much of it is here, from 0 to 1 */
  download: (onprogress: (part: number) => void) => Promise<void>
  /** Get ready. Fails with `ModelMissing` when the model isn't on this device (any more): it's a lot to download unasked */
  load: () => Promise<void>
  /** Open the microphone. Called from a tap or a key: browsers ask for one */
  listen: (events: ListenEvents) => Promise<Listening>
  /** Give back the memory (it takes a second to load again) */
  unload: () => void
  /** Give back the space on this device */
  forget: () => Promise<unknown>
}

/** Audio starts at once where it's going to */
const AUDIO_MS = 5000
/** People stop it as they say the last word, and sound takes a moment to arrive */
const LAST_WORD_MS = 200

export function speechEngine(): SpeechEngine {
  let worker: Worker | undefined
  let loading: Promise<void> | undefined
  /** The model on this device, held on to for when the worker is let go */
  const held = new Set<Cache>()
  /** Whoever waits for the worker, told when it can't go on */
  const waiting = new Set<(error: Error) => void>()

  const stop = (reason: Error) => {
    worker?.terminate()
    worker = loading = undefined
    for (const reject of [...waiting]) reject(reason)
    waiting.clear()
  }

  const start = (): Worker => {
    if (worker) return worker
    const started = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module', name: 'dictation' })
    started.addEventListener('message', ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'failed' && worker === started) stop(Object.assign(new Error(data.message), { name: data.name }))
    })
    started.addEventListener('error', (event) => {
      if (worker === started) stop(new Error(event.message || 'the speech model couldn’t be started'))
    })
    return (worker = started)
  }
  const send = (message: ToWorker, transfer: Transferable[] = []) => worker?.postMessage(message, transfer)

  /** Resolves with the worker's next message of a type */
  const next = (type: FromWorker['type']) => new Promise<void>((resolve, reject) => {
    const from = start()
    const listener = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type !== type) return
      from.removeEventListener('message', listener)
      waiting.delete(reject)
      resolve()
    }
    from.addEventListener('message', listener)
    waiting.add(reject)
  })

  const load = (download: boolean, onprogress?: (part: number) => void): Promise<void> => {
    const from = start()
    const listener = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'progress') onprogress?.(data.bytes / MODEL_BYTES)
    }
    from.addEventListener('message', listener)
    if (!loading) {
      loading = next('ready')
      holdModel().then((cache) => held.add(cache), () => {})
      send({ type: 'load', runtime: new URL(runtime, location.href).href, download })
    }
    return loading.finally(() => from.removeEventListener('message', listener))
  }

  const listen = async ({ onheard, onlevel, onend, onfail }: ListenEvents): Promise<Listening> => {
    // Before anything is waited for: iOS only lets a context run that was made as the user tapped
    const context = new AudioContext()
    let stream: MediaStream | undefined
    let from: Worker | undefined
    const listener = ({ data }: MessageEvent<FromWorker>) => {
      if (data.type === 'heard') onheard(data.heard)
    }
    /** Turn the microphone off */
    const close = () => {
      context.onstatechange = null
      for (const track of stream?.getTracks() ?? []) track.stop()
      if (context.state !== 'closed') void context.close()
    }
    const leave = () => {
      from?.removeEventListener('message', listener)
      waiting.delete(onfail)
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1 } })
      await context.audioWorklet.addModule(capture)
      // With no sound hardware at all, some browsers never answer
      await Promise.race([context.resume(), new Promise((_, reject) => setTimeout(() => reject(new Error('the browser’s audio didn’t start')), AUDIO_MS))])

      from = start()
      from.addEventListener('message', listener)
      waiting.add(onfail)
      send({ type: 'start', rate: context.sampleRate })

      const microphone = new AudioWorkletNode(context, 'capture', { channelCount: 1, channelCountMode: 'explicit' })
      microphone.port.onmessage = ({ data }: MessageEvent<Float32Array<ArrayBuffer>>) => {
        onlevel(loudness(data))
        send({ type: 'sound', samples: data }, [data.buffer])
      }
      context.createMediaStreamSource(stream).connect(microphone)
      // It plays nothing, but what leads nowhere isn't run by every browser
      microphone.connect(context.destination)
      for (const track of stream.getTracks()) track.onended = onend
      context.onstatechange = () => context.state !== 'running' && onend()
    } catch (error) {
      close()
      leave()
      throw error
    }

    return {
      finish: async () => {
        if (context.state === 'running') await new Promise((resolve) => setTimeout(resolve, LAST_WORD_MS))
        close()
        try {
          // Stopped meanwhile, by a failure: what was heard is all there is
          if (worker !== from) return
          const finished = next('finished')
          send({ type: 'finish' })
          await finished
        } finally {
          leave()
        }
      },
    }
  }

  return {
    supported: typeof Worker === 'function' && typeof WebAssembly === 'object' && typeof AudioWorkletNode === 'function'
      && typeof caches === 'object' && Boolean(navigator.mediaDevices?.getUserMedia),
    bytes: MODEL_BYTES,
    kept: modelKept,
    download: (onprogress) => load(true, onprogress),
    load: () => load(false),
    listen,
    unload: () => stop(new Error('it was stopped')),
    forget: async () => {
      stop(new Error('it was removed'))
      held.clear()
      await forgetModel()
    },
  }
}

/** Speech is mostly between -50 and -14 dB of full scale */
function loudness(samples: Float32Array): number {
  let sum = 0
  for (const sample of samples) sum += sample * sample
  const level = 10 * Math.log10(sum / samples.length + 1e-10)
  return Math.min(1, Math.max(0, (level + 50) / 36))
}
