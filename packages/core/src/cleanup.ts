import { finalizeEvent, type Event } from 'nostr-tools/pure'

import type { Keypair, Pubkey } from './keys'
import { openRecord, type MeshView } from './mesh'
import { KIND, now } from './nostr'

/*
 * Relays keep what nobody uses any more. A thread container's records (its node, its links, the keys
 * wrapped for it) outlive the container. Before records expired, every link a spawner drew stayed
 * forever. Records are signed, so only their author can ask relays to drop them (NIP-09). Each server
 * cleans up after itself, and every peer stops passing dead records on to relays that lack them.
 */

/** Why a record is no use to anyone */
export type CleanupReason =
  /** Past its NIP-40 expiration, which not every relay honours */
  | 'expired'
  /** A thread container's node record, after the container is gone */
  | 'gone-node'
  /** A link, unlink or link request naming a node that is gone */
  | 'gone-link'
  /** Mesh keys wrapped for a node that is gone */
  | 'gone-key'

export type Reclaimable = { event: Event; reason: CleanupReason }

export type ReclaimableOptions = {
  /** Whose records: only an author can ask relays to delete them */
  author: Pubkey
  view: MeshView
  meshKeys: Uint8Array[]
  /**
   * Keys the author knows still exist even when the view doesn't list them: its containers,
   * running or suspended. Lets a view that's missing records never cost a living node its own
   */
  alive: ReadonlySet<Pubkey>
  at?: number
}

const dTag = (event: Event) => event.tags.find(([name]) => name === 'd')?.[1] ?? ''
const expiration = (event: Event) => Number(event.tags.find(([name]) => name === 'expiration')?.[1] ?? Infinity)

/**
 * Records `author` signed that nothing can use any more. Only a node it spawned counts as gone,
 * or one the mesh revoked, and then only when it's neither a member nor alive. A server that a
 * view merely lacks (adopted again later, say) keeps its links. Admins draw links by hand, so
 * nothing an admin signed is reclaimed here.
 */
export function reclaimable(events: Event[], { author, view, meshKeys, alive, at = now() }: ReclaimableOptions): Reclaimable[] {
  if (view.isAdmin(author)) return []
  const mine = events.filter((event) => event.pubkey === author && event.kind === KIND.record)
  const opened = new Map(mine.map((event) => [event, openRecord(event, meshKeys)]))

  // A spawner signs another node's record, or a link from another node, only for its own children
  const children = new Set<Pubkey>()
  for (const signed of opened.values()) {
    const record = signed?.record
    if (record?.type === 'node' && record.subject !== author && record.parent === author) children.add(record.subject)
    if ((record?.type === 'link' || record?.type === 'unlink') && record.from !== author) children.add(record.from)
  }
  const exists = (key: Pubkey) => key === author || view.isMember(key) || alive.has(key)
  const gone = (key: Pubkey) => !exists(key) && (children.has(key) || view.revoked.has(key))

  return mine.flatMap((event): Reclaimable[] => {
    if (expiration(event) <= at) return [{ event, reason: 'expired' }]
    const d = dTag(event)
    if (d.startsWith('key:')) return gone(d.slice(4)) ? [{ event, reason: 'gone-key' }] : []
    const record = opened.get(event)?.record
    switch (record?.type) {
      case 'node': return record.subject !== author && gone(record.subject) ? [{ event, reason: 'gone-node' }] : []
      case 'link':
      case 'unlink':
      case 'link-request': return gone(record.from) || gone(record.to) ? [{ event, reason: 'gone-link' }] : []
      // Revocations stay: a relay that ignores deletions keeps the node record they answer
      default: return []
    }
  })
}

/**
 * Whether relay repair should pass a record on to a relay that lacks it. Records about revoked
 * nodes, and a spawner's records about nodes no longer in the mesh, would only be deleted again.
 * Anything we can't open (the vault, keys for others) is passed on as before.
 */
export function worthRepairing(event: Event, view: MeshView, meshKeys: Uint8Array[], at = now()): boolean {
  if (expiration(event) <= at) return false
  const d = dTag(event)
  if (d.startsWith('key:')) return !view.revoked.has(d.slice(4))
  const signed = openRecord(event, meshKeys)
  if (!signed) return true
  const { record, signer } = signed
  // Only what's sure to be dead: a spawner's records about its nodes no longer in the mesh. A signer
  // the view doesn't place yet, or an admin, may be about a node that's coming back
  const bySpawner = view.spawners.has(signer)
  const usable = (key: Pubkey) => !view.revoked.has(key) && (!bySpawner || view.isMember(key))
  switch (record.type) {
    case 'node': return usable(record.subject)
    case 'link':
    case 'unlink':
    case 'link-request': return usable(record.from) && usable(record.to)
    default: return true
  }
}

/** Slots per deletion request: one small event instead of one per record */
const DELETION_BATCH = 50

/**
 * NIP-09 deletion requests for records the signer wrote. Each names the record's slot (`a`, which
 * covers every older version too) and the copies we saw (`e`, for relays that only go by id).
 */
export function deletionRequests(events: Event[], signer: Keypair, createdAt = now()): Event[] {
  const slots = new Map<string, Set<string>>()
  for (const event of events) {
    if (event.pubkey !== signer.pubkey) continue
    const coordinate = `${event.kind}:${event.pubkey}:${dTag(event)}`
    slots.set(coordinate, (slots.get(coordinate) ?? new Set()).add(event.id))
  }
  const entries = [...slots]
  const requests: Event[] = []
  for (let start = 0; start < entries.length; start += DELETION_BATCH) {
    const batch = entries.slice(start, start + DELETION_BATCH)
    requests.push(finalizeEvent({
      kind: KIND.deletion,
      created_at: createdAt,
      tags: [
        ...batch.flatMap(([coordinate, ids]) => [...[...ids].map((id) => ['e', id]), ['a', coordinate]]),
        ['k', String(KIND.record)],
      ],
      content: 'No longer used',
    }, signer.secret))
  }
  return requests
}
