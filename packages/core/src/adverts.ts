import { finalizeEvent, verifyEvent, type Event } from 'nostr-tools/pure'

import { fingerprint, type Keypair, type Pubkey } from './keys'
import type { Capability } from './mesh'
import { KIND, now } from './nostr'

/**
 * What a node says about itself while it waits to be adopted.
 *
 * Adverts are signed but not encrypted. Encrypting to the account key would leave them unreadable:
 * the account key stays cold, and the admin devices that list adverts don't hold it. Nothing here is
 * secret (the SSH key is a public key); the cost is that relays can see a node's name.
 */
export type Advert = {
  name: string
  capabilities: Capability[]
  sshKey?: string
  version: string
}

export type SeenAdvert = Advert & {
  pubkey: Pubkey
  /** The code the node also prints in its logs, to compare before adopting */
  fingerprint: string
  seenAt: number
}

export const ADVERT_INTERVAL_SECONDS = 15

export const advertFilter = (account: Pubkey) => ({ kinds: [KIND.advert], '#p': [account] })

export const createAdvert = (advert: Advert, node: Keypair, account: Pubkey): Event =>
  finalizeEvent({ kind: KIND.advert, created_at: now(), tags: [['p', account]], content: JSON.stringify(advert) }, node.secret)

export function readAdvert(event: Event): SeenAdvert | null {
  try {
    if (!verifyEvent(event)) return null
    const advert: Advert = JSON.parse(event.content)
    return { ...advert, pubkey: event.pubkey, fingerprint: fingerprint(event.pubkey), seenAt: event.created_at }
  } catch {
    return null
  }
}
