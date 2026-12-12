import { schnorr } from '@noble/curves/secp256k1.js'
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure'
import { decode, npubEncode } from 'nostr-tools/nip19'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'

export { bytesToHex as toHex, hexToBytes as fromHex }

/** A secp256k1 x-only public key, hex encoded. Accounts, devices and nodes are all addressed by one */
export type Pubkey = string

export type Keypair = {
  readonly secret: Uint8Array
  readonly pubkey: Pubkey
}

export const generateKeypair = (): Keypair => keypairFrom(generateSecretKey())

export const keypairFrom = (secret: Uint8Array | string): Keypair => {
  const bytes = typeof secret === 'string' ? hexToBytes(secret) : secret
  return { secret: bytes, pubkey: getPublicKey(bytes) }
}

/**
 * The account's root key, from the 32-byte seed behind its 24 words.
 * Never change what a label derives: a new scheme gets a new label. (The label keeps the app's first
 * name, Agint: renaming it would make every account key a different key.)
 */
export const accountKeyFromSeed = (seed: Uint8Array): Keypair =>
  keypairFrom(hkdf(sha256, seed, undefined, utf8ToBytes('agint/v1/nostr'), 32))

/** People paste either form, so accept both: hex or npub */
export function parsePubkey(text: string): Pubkey {
  const trimmed = text.trim()
  if (/^[0-9a-f]{64}$/.test(trimmed)) return trimmed
  const decoded = trimmed.startsWith('npub1') ? decode(trimmed) : null
  if (decoded?.type === 'npub') return decoded.data
  throw new Error(`Not a public key: ${text}`)
}

export const toNpub = (pubkey: Pubkey): string => npubEncode(pubkey)

/** A fresh symmetric key, e.g. the mesh key */
export const randomKey = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32))

const FINGERPRINT_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'

/**
 * A short code people compare by eye, like Bluetooth pairing: "K7Q2-MX".
 * A node prints it in its logs and the client shows it next to the node's advert.
 */
export const fingerprint = (pubkey: Pubkey): string => {
  const chars = [...sha256(hexToBytes(pubkey)).slice(0, 6)].map((byte) => FINGERPRINT_ALPHABET[byte % 32])
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`
}

/** Bind an otherwise private child's identity to its server, so another server cannot
 * claim that identity when exchanging directories over authenticated channels. */
export function bindChild(child: Keypair, parent: Pubkey): string {
  return bytesToHex(schnorr.sign(binding(parent), child.secret))
}

export function validChildBinding(child: Pubkey, parent: Pubkey, proof: string): boolean {
  try {
    return schnorr.verify(hexToBytes(proof), binding(parent), hexToBytes(child))
  } catch {
    return false
  }
}

const binding = (parent: Pubkey) => sha256(utf8ToBytes(`patisserie private child v1:${parent}`))
