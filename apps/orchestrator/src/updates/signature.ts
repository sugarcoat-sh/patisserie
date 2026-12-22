import { createHash, createPublicKey, verify } from 'node:crypto'

/*
 * Whether a release is ours. The Environment workflow signs its manifest with the key that signs the
 * desktop app's updates (minisign, as `tauri signer sign` does it), and the manifest says what the
 * package's checksum is. So whoever gets to change the site the releases are on can't have servers run
 * something else.
 */

/** The public half, as in apps/desktop/updater-key.pub */
export const RELEASE_KEY = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDZEQTYxQjZERUUzNjE2NTAKUldSUUZqYnViUnVtYlI0eWVFTVVNVFZRejlrQWZmR3R6ZHB3ZTVPc3EzV05xeE9sR1FNU25CV3AK'

/** What comes before an Ed25519 public key in the form Node takes (SPKI) */
const SPKI = Buffer.from('302a300506032b6570032100', 'hex')

/** The second line of a minisign key or signature: the algorithm (2 bytes), the key's ID (8), then the key or signature. All in base64, as Tauri keeps them */
function parse(text: string, length: number): { algorithm: string; id: string; value: Buffer } {
  const bytes = Buffer.from(Buffer.from(text.trim(), 'base64').toString().split('\n')[1] ?? '', 'base64')
  if (bytes.length !== 10 + length) throw new Error('Not a minisign key or signature')
  return { algorithm: bytes.toString('latin1', 0, 2), id: bytes.toString('hex', 2, 10), value: bytes.subarray(10) }
}

/** Whether the holder of `key` signed this. `ED`: they signed its BLAKE2b hash, the only way that's been used for years */
export function isSigned(bytes: Buffer, signature: string, key: string): boolean {
  try {
    const [by, signed] = [parse(key, 32), parse(signature, 64)]
    if (signed.algorithm !== 'ED' || signed.id !== by.id) return false
    const publicKey = createPublicKey({ key: Buffer.concat([SPKI, by.value]), format: 'der', type: 'spki' })
    return verify(null, createHash('blake2b512').update(bytes).digest(), publicKey, signed.value)
  } catch {
    return false
  }
}
