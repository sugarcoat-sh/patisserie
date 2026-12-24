import { promisify } from 'node:util'
import { deflate } from 'node:zlib'

/** Text shorter than this goes as it is: packing it saves nothing worth the wait */
const PACK_FROM = 4 * 1024
const pack = promisify(deflate)

/** A message for an app that can unpack: as it is, or compressed in zlib's format (binary) when it's long */
export const packed = async (text: string): Promise<string | Uint8Array> => (text.length < PACK_FROM ? text : pack(text))
