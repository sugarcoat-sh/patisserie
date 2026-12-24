/*
 * The speech model, kept on this device once it's downloaded: Kirinki-110M by Feanor Labs (CC BY 4.0), made
 * for dictation from NVIDIA's parakeet-tdt_ctc-110m, as converted to ONNX by BricksDisplay. English only.
 *
 * Its files are at one revision and checked against their hashes, so what runs is what was tested whatever
 * becomes of the repository. A new model goes in as new addresses here, and the old one's files are let go
 */
const FROM = 'https://huggingface.co/BricksDisplay/kirinki-110m-ONNX/resolve/46d31a7d3e7640fe96b68f37751e17a35e68c759/'

type ModelFile = { url: string; bytes: number; sha256: string }

export const MODEL = {
  encoder: { url: `${FROM}onnx/encoder_model_quantized.onnx`, bytes: 131_269_650, sha256: 'd1c4734311d0e27e358fa1a34d5bc080cf31af0f8f900a0d70395c53cd9a5002' },
  decoder: { url: `${FROM}onnx/decoder_model_quantized.onnx`, bytes: 3_955_467, sha256: '00224b805f375ccdcfa552bf5a310958d008dad83f32e44beefbb8b4c17d1267' },
  joint: { url: `${FROM}onnx/joint_model_quantized.onnx`, bytes: 1_412_367, sha256: '80fe0fad58a0e119f28b940b4dec9157a142985185e1eee7c74ea036acd07276' },
  tokenizer: { url: `${FROM}tokenizer.json`, bytes: 36_140, sha256: '5a86f7a84094993538a22618fa39c874190caf13b53ce3ab301e69ddba31ebcc' },
} satisfies Record<string, ModelFile>

export type ModelPart = keyof typeof MODEL
const files: ModelFile[] = Object.values(MODEL)
export const MODEL_BYTES = files.reduce((sum, { bytes }) => sum + bytes, 0)

/** Apart from the app's own files, whose cache is replaced with each version of the app (tools/service-worker.ts) */
const CACHE = 'dictation'

/** Whether all of it is on this device */
export async function modelKept(): Promise<boolean> {
  if (!(await caches.has(CACHE))) return false
  const cache = await caches.open(CACHE)
  const found = await Promise.all(files.map(({ url }) => cache.match(url)))
  return found.every(Boolean)
}

/** It was here, and isn't any more: another window removed it, or the browser did for want of space */
export class ModelMissing extends Error {
  public override name = 'ModelMissing'
}

/** In a private window, Safari keeps a cache only while something has it open: whoever has the answer does */
export const holdModel = (): Promise<Cache> => caches.open(CACHE)

export const forgetModel = (): Promise<boolean> => caches.delete(CACHE)

/** The model's files, from this device or else, when `download` is set, downloaded. `onprogress` is told how many of its bytes are here */
export async function modelFiles(download: boolean, onprogress: (bytes: number) => void): Promise<Record<ModelPart, Uint8Array<ArrayBuffer>>> {
  const cache = await caches.open(CACHE)
  const here = new Map<string, number>()
  const parts = await Promise.all(Object.entries(MODEL).map(async ([part, file]) => [part, await modelFile(cache, file, download, (bytes) => {
    here.set(file.url, bytes)
    onprogress([...here.values()].reduce((sum, value) => sum + value, 0))
  })] as const))
  return Object.fromEntries(parts) as Record<ModelPart, Uint8Array<ArrayBuffer>>
}

async function modelFile(cache: Cache, file: ModelFile, download: boolean, onprogress: (bytes: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const kept = await cache.match(file.url)
  if (kept) {
    onprogress(file.bytes)
    return new Uint8Array(await kept.arrayBuffer())
  }
  if (!download) throw new ModelMissing('the speech model isn’t on this device any more')
  const response = await fetch(file.url, { credentials: 'omit', referrerPolicy: 'no-referrer' })
  if (!response.ok || !response.body) throw new Error(`the speech model’s site answered ${response.status}`)
  // Straight into place: pieces put together at the end would take twice the memory
  const data = new Uint8Array(file.bytes)
  let at = 0
  const reader = response.body.getReader()
  for (let read = await reader.read(); !read.done; read = await reader.read()) {
    if (at + read.value.length > data.length) throw new Error('the speech model isn’t the one expected')
    data.set(read.value, at)
    at += read.value.length
    onprogress(at)
  }
  const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  if (at !== data.length || hash !== file.sha256) throw new Error('the speech model isn’t the one expected')
  await cache.put(file.url, new Response(data))
  return data
}

/** What runs the model, from the app's own site. Kept with it: it's of no use to those who never dictate, so the app doesn't come with it */
export async function runtimeFile(url: string): Promise<ArrayBuffer> {
  const cache = await caches.open(CACHE)
  const kept = await cache.match(url)
  if (kept) return kept.arrayBuffer()
  const response = await fetch(url)
  if (!response.ok) throw new Error(`the app’s site answered ${response.status}`)
  await cache.put(url, response.clone())
  return response.arrayBuffer()
}

/** Let go of older versions of what runs the model, and of the files of a model before this one */
export async function forgetOlder(runtime: string): Promise<void> {
  const cache = await caches.open(CACHE)
  const current = new Set([runtime, ...files.map(({ url }) => url)])
  await Promise.all((await cache.keys()).filter(({ url }) => !current.has(url)).map((request) => cache.delete(request)))
}
