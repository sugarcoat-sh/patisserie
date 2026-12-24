/** Whether this browser can unpack what a server sends compressed */
export const canUnpack = typeof DecompressionStream !== 'undefined'

/** Text that came compressed, in zlib's format (what core's `Subscribe` calls batches) */
export async function unpack(data: Uint8Array): Promise<string> {
  const unpacked = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream('deflate'))
  return new Response(unpacked).text()
}

/** Text, compressed as `unpack` takes it */
export async function pack(text: string): Promise<Uint8Array> {
  const packed = new Blob([text]).stream().pipeThrough(new CompressionStream('deflate'))
  return new Uint8Array(await new Response(packed).arrayBuffer())
}
