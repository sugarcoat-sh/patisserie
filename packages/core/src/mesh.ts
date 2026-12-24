import { finalizeEvent, verifyEvent, type Event } from 'nostr-tools/pure'
import * as nip44 from 'nostr-tools/nip44'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'

import type { Keypair, Pubkey } from './keys'
import { KIND, now } from './nostr'

/*
 * The mesh is one logical document (who the admins are, which nodes exist, who may SSH where),
 * stored as many small signed records so several writers never overwrite each other.
 * Every peer reads the same records and folds them into the same MeshView.
 */

export type HarnessId = 'claude' | 'codex' | 'pi' | 'antigravity'

/** What a peer says it can do. Saying so grants nothing: authority comes from signed records */
/** `update`: it updates itself from the release feed (see UpdateStatus) */
/**
 * `children`: a spawner that answers for its children's threads (their list, events and calls), so a
 * client only ever talks to it. Spawners from before it are passed through to the child
 */
/** `nostr-cleanup`: it deletes the relay records it signed that nothing uses any more (`nostr.cleanup`) */
/**
 * `resend`: a new thread asked for again (`spawn.thread`, `thread.create`), as the answer was lost on
 * the way, is started once. Servers from before it start another container. For messages to a thread
 * that's there, see ThreadMeta's `messageIds`
 */
/** `clear-data`: it gives back the disk space that deleted threads left taken (`data.clear`) */
/** `push`: it notifies the user's devices of its threads, those that ask it to (`push.subscribe`) */
/** `mcp`, `skills`: it takes the vault's MCP servers and skills (`creds.push`), and finds skills in git repositories (`skills.find`) */
/** `secrets`: it takes vault secrets (`creds.push` with `secrets`) and agents' requests for them (`secret.provide`) */
export type Capability = 'ui' | 'spawn' | 'children' | 'ssh' | 'relay' | 'gpu' | 'update' | 'secrets' | 'files' | 'mcp' | 'skills' | 'limits' | 'limits-history' | 'usage' | 'scratch' | 'harness-updates' | 'nostr-cleanup' | 'resend' | 'push' | 'clear-data' | 'threads-since' | 'usage-live' | 'lint' | `harness:${HarnessId}`

export type Role = 'admin' | 'spawner'

/** Glob patterns (`*` matches anything) limiting what a delegation covers. Absent = unlimited */
export type Scope = { paths?: string[]; tags?: string[] }

export type NodeRecord = {
  type: 'node'
  subject: Pubkey
  name: string
  capabilities: Capability[]
  tags: string[]
  /** OpenSSH public key: the node's SSH identity and its host key */
  sshKey?: string
  /** The spawner that created this node, if one did */
  parent?: Pubkey
  /** Older siblings linked at birth by this child's spawner. Absent on legacy children. */
  siblingLinks?: Pubkey[]
  /** Epoch seconds. Spawned children expire so dead ones don't pile up */
  expires?: number
}

export type Delegation = {
  type: 'delegation'
  subject: Pubkey
  role: Role
  scope?: Scope
  expires?: number
  /** What to call it, e.g. "Firefox on macOS" for an admin device */
  name?: string
}
/** `expires`: only when what it revokes lapses then anyway (a thread's container), so relays may drop it after */
export type Revocation = { type: 'revocation'; subject: Pubkey; at: number; expires?: number }
export type Link = { type: 'link' | 'unlink'; from: Pubkey; to: Pubkey; expires?: number }
export type MeshSettings = { type: 'settings'; relays: string[]; stun: string[] }
/** A node asking to reach another over SSH. Signed by the node itself; an admin answers with a link or unlink */
export type LinkRequest = { type: 'link-request'; from: Pubkey; to: Pubkey; reason: string }

/**
 * The nodes a node is connected to, so others can find a path through the mesh to a node they can't
 * reach directly (relay.ts). Signed by the node itself, and renewed while it runs
 */
export type NeighborsRecord = { type: 'neighbors'; subject: Pubkey; nodes: Pubkey[]; expires: number }

export type MeshRecord = Delegation | Revocation | NodeRecord | Link | LinkRequest | MeshSettings | NeighborsRecord

/** A record as read back from a relay: who signed it, and when */
export type Signed<R extends MeshRecord = MeshRecord> = { record: R; signer: Pubkey; at: number }

/** Each d-tag holds one record; across writers the newest valid one wins */
export function recordTag(record: MeshRecord): string {
  switch (record.type) {
    case 'delegation': return `delegation:${record.subject}`
    case 'revocation': return `revoke:${record.subject}`
    case 'node': return `node:${record.subject}`
    case 'link':
    case 'unlink': return `link:${record.from}:${record.to}`
    case 'link-request': return `link-request:${record.from}:${record.to}`
    case 'settings': return 'settings'
    case 'neighbors': return `neighbors:${record.subject}`
  }
}

/*
 * Symmetric keys. The mesh key seals every record; it is rotated when a member is revoked, so peers
 * hold a ring of them, newest first. Each sealed event names the key it used, so older records
 * still open after a rotation, while the revoked member can't read anything new.
 */

/** A short, stable name for a key, so an event can say which one sealed it */
export const keyId = (key: Uint8Array): string => bytesToHex(sha256(key)).slice(0, 16)

/*
 * Records are replaceable events: per author and d-tag, the newest replaces the rest. Writing the
 * same slot twice within a second needs the second to say so, hence the optional `createdAt`.
 */

/** Sign a payload under a d-tag, encrypted with a symmetric key. NIP-44 takes any 32-byte key, so it is used directly */
export function sealWithKey(d: string, payload: unknown, signer: Keypair, account: Pubkey, key: Uint8Array, createdAt = now(), expires?: number): Event {
  return finalizeEvent({
    kind: KIND.record,
    created_at: createdAt,
    // NIP-40: relays that honour it delete the record once it's no use to anyone
    tags: [['d', d], ['p', account], ['k', keyId(key)], ...(expires ? [['expiration', String(expires)]] : [])],
    content: nip44.encrypt(JSON.stringify(payload), key),
  }, signer.secret)
}

export type Opened<T> = { payload: T; d: string; signer: Pubkey; at: number }

/** The one of `keys` that an event says sealed it */
export function sealingKey(event: Event, keys: Uint8Array[]): Uint8Array | undefined {
  const id = tagValue(event, 'k')
  return id === undefined ? undefined : keys.find((candidate) => keyId(candidate) === id)
}

/** Verify and decrypt an event sealed with one of `keys`. Who may have written it is the caller's question */
export function openWithKeys<T>(event: Event, keys: Uint8Array[]): Opened<T> | null {
  try {
    const key = sealingKey(event, keys)
    if (!key || !verifyEvent(event)) return null
    return { payload: JSON.parse(nip44.decrypt(event.content, key)), d: tagValue(event, 'd') ?? '', signer: event.pubkey, at: event.created_at }
  } catch {
    return null
  }
}

/** Sign a record and encrypt it with the newest mesh key */
export function sealRecord(record: MeshRecord, signer: Keypair, account: Pubkey, meshKeys: Uint8Array[], createdAt = now()): Event {
  // Not one that has already expired: that's how a grant is withdrawn, and the relay has to keep it
  const expires = 'expires' in record && record.expires && record.expires > createdAt ? record.expires : undefined
  return sealWithKey(recordTag(record), record, signer, account, meshKeys[0]!, createdAt, expires)
}

/** Decrypt and verify a record event. Whether its signer had the authority is decided by foldMesh */
export function openRecord(event: Event, meshKeys: Uint8Array[]): Signed | null {
  const opened = openWithKeys<MeshRecord>(event, meshKeys)
  // A record may only occupy its own slot, or it could replace someone else's
  if (!opened || opened.d !== recordTag(opened.payload)) return null
  return { record: opened.payload, signer: opened.signer, at: opened.at }
}

/** Where the mesh keys wrapped for one member live */
export const meshKeysTag = (recipient: Pubkey) => `key:${recipient}`

/** The filter a member uses to find the keys wrapped for them under a tag */
export const wrappedKeysFilter = (account: Pubkey, d: string) => ({ kinds: [KIND.record], '#p': [account], '#d': [d] })

/** Hand symmetric keys to one recipient, encrypted to them alone */
export function wrapKeys(d: string, keys: Uint8Array[], signer: Keypair, recipient: Pubkey, account: Pubkey, createdAt = now()): Event {
  return finalizeEvent({
    kind: KIND.record,
    created_at: createdAt,
    tags: [['d', d], ['p', account]],
    content: nip44.encrypt(keys.map(bytesToHex).join(','), nip44.getConversationKey(signer.secret, recipient)),
  }, signer.secret)
}

/**
 * Recover keys wrapped for `me`, with who wrapped them.
 * Callers must check the wrapper may hand them out, or anyone could hand us a key.
 */
export function unwrapKeys(event: Event, me: Keypair): { keys: Uint8Array[]; wrappedBy: Pubkey } | null {
  try {
    if (!verifyEvent(event)) return null
    const hex = nip44.decrypt(event.content, nip44.getConversationKey(me.secret, event.pubkey))
    return { keys: hex.split(',').map(hexToBytes), wrappedBy: event.pubkey }
  } catch {
    return null
  }
}

const tagValue = (event: Event, name: string) => event.tags.find(([tag]) => tag === name)?.[1]

/** The folded mesh: what every peer agrees is true right now */
export class MeshView {
  public readonly account: Pubkey
  public readonly admins = new Map<Pubkey, Delegation>()
  public readonly spawners = new Map<Pubkey, Delegation>()
  public readonly nodes = new Map<Pubkey, NodeRecord>()
  /** Local routing entries that never receive account keys */
  public readonly privateNodes = new Set<Pubkey>()
  /** Revoked keys, with the moment their signatures stop counting */
  public readonly revoked = new Map<Pubkey, number>()
  /** `from` → the nodes it may SSH into */
  public readonly links = new Map<Pubkey, Set<Pubkey>>()
  /** Explicit links to renew with a child, only by their original signer */
  public readonly expiringLinks: Signed<Link>[] = []
  /** Requests for links nobody has answered yet */
  public readonly linkRequests: Signed<LinkRequest>[] = []
  /** Each node's connections to other nodes, as it last said: the mesh's map for routing */
  public readonly neighbors = new Map<Pubkey, Pubkey[]>()
  public settings: MeshSettings | undefined

  public constructor(account: Pubkey) {
    this.account = account
  }

  /** Anyone who may hold a connection with us: the account, its admins, and adopted nodes */
  public isMember(pubkey: Pubkey): boolean {
    return pubkey === this.account || this.admins.has(pubkey) || this.nodes.has(pubkey)
  }

  /** Everyone who should hold the mesh key */
  public members(): Pubkey[] {
    return [this.account, ...this.admins.keys(), ...[...this.nodes.keys()].filter((node) => !this.privateNodes.has(node))]
  }

  public isAdmin(pubkey: Pubkey): boolean {
    return pubkey === this.account || this.admins.has(pubkey)
  }

  public linked(from: Pubkey, to: Pubkey): boolean {
    return this.links.get(from)?.has(to) ?? false
  }

  /** Nodes `from` may SSH into */
  public targetsOf(from: Pubkey): NodeRecord[] {
    return [...this.links.get(from) ?? []].flatMap((to) => this.nodes.get(to) ?? [])
  }

  /** Nodes that may SSH into `to` */
  public sourcesOf(to: Pubkey): NodeRecord[] {
    return [...this.nodes.values()].filter((node) => this.linked(node.subject, to))
  }
}

/**
 * Fold signed records into a view, accepting only what each signer had the authority to write.
 *
 * Authority flows down one chain: account → admins → spawners → their children. Each step below
 * only depends on the ones before it, so a single pass in this order settles everything.
 * A revoked key's signatures count up to the moment of revocation; an expired grant counts not at all.
 * A node an admin adopts again after removing it is a member again.
 */
export function foldMesh(account: Pubkey, records: Signed[], at = now()): MeshView {
  const view = new MeshView(account)
  const ofType = <T extends MeshRecord['type']>(...types: T[]) =>
    records.filter((signed): signed is Signed<Extract<MeshRecord, { type: T }>> => types.includes(signed.record.type as T))

  // Grants outlive revocation here, so what a key signed before it was revoked still counts
  const admins = new Map<Pubkey, Delegation>()
  const spawners = new Map<Pubkey, Delegation>()
  const authority = ({ signer, at: signedAt }: Signed): 'account' | Role | null => {
    if (signer === account) return 'account'
    if (signedAt >= (view.revoked.get(signer) ?? Infinity)) return null
    if (admins.has(signer)) return 'admin'
    if (spawners.has(signer)) return 'spawner'
    return null
  }
  const byAdmin = (signed: Signed) => ['account', 'admin'].includes(authority(signed) ?? '')
  const unexpired = (record: { expires?: number }) => (record.expires ?? Infinity) > at
  const current = (record: { subject: Pubkey; expires?: number }) => unexpired(record) && !view.revoked.has(record.subject)
  /** When each key was last removed, which an adoption has to be newer than to take it back */
  const lastRevoked = new Map<Pubkey, number>()
  const revoke = ({ record }: Signed<Revocation>) => {
    view.revoked.set(record.subject, Math.min(record.at, view.revoked.get(record.subject) ?? Infinity))
    lastRevoked.set(record.subject, Math.max(record.at, lastRevoked.get(record.subject) ?? -Infinity))
  }

  // 1. Admins: only the account appoints or revokes them
  ofType('revocation').filter((signed) => signed.signer === account).forEach(revoke)
  for (const { record } of newestPerTag(ofType('delegation').filter((signed) => signed.signer === account))) {
    if (record.role === 'admin' && unexpired(record)) admins.set(record.subject, record)
  }

  // 2. Spawners: appointed by the account or an admin, and never wider than whoever appointed them
  ofType('revocation').filter((signed) => authority(signed) === 'admin' && !admins.has(signed.record.subject)).forEach(revoke)
  // A node removed and then adopted again is back: the adoption, newer than its last removal, lifts it.
  // Not an admin device, which only the account appoints
  for (const { record, at: adopted } of newestPerTag(ofType('node').filter(byAdmin))) {
    const removed = lastRevoked.get(record.subject)
    if (removed !== undefined && adopted > removed && !admins.has(record.subject)) view.revoked.delete(record.subject)
  }
  for (const { record, signer } of newestPerTag(ofType('delegation').filter(byAdmin))) {
    const issuerScope = admins.get(signer)?.scope
    if (record.role === 'spawner' && unexpired(record) && !admins.has(record.subject) && withinScope(record.scope, issuerScope)) {
      spawners.set(record.subject, record)
    }
  }

  // 3. Nodes: adopted by an admin, or born to a spawner within its scope
  const mayRegister = (signed: Signed<NodeRecord>) => byAdmin(signed) || (
    authority(signed) === 'spawner'
    && signed.record.parent === signed.signer
    && signed.record.tags.every((tag) => matchesScope(tag, spawners.get(signed.signer)?.scope?.tags))
  )
  const registered = newestPerTag(ofType('node').filter(mayRegister))
  for (const { record } of registered) {
    if (current(record)) view.nodes.set(record.subject, record)
  }

  // 4. Spawners revoke their own children, e.g. when a thread's container stops
  for (const signed of ofType('revocation')) {
    if (authority(signed) === 'spawner' && view.nodes.get(signed.record.subject)?.parent === signed.signer) {
      revoke(signed)
      view.nodes.delete(signed.record.subject)
    }
  }

  // 5. Links: admins draw them. A spawner may wire up its own children, but only pass on links it holds itself
  const links = ofType('link', 'unlink')
  const adminDrawn = linkSet(newestPerTag(links.filter(byAdmin)).filter(({ record }) => unexpired(record)))
  const ownedBy = (spawner: Pubkey, node: Pubkey) => node === spawner || view.nodes.get(node)?.parent === spawner
  const passedOn = (signed: Signed<Link>) => {
    const { signer, record } = signed
    if (authority(signed) !== 'spawner' || !ownedBy(signer, record.from)) return false
    return record.type === 'unlink' || ownedBy(signer, record.to) || adminDrawn.has(`${signer}>${record.to}`)
  }
  const decidedAt = new Map<string, number>()
  for (const signed of newestPerTag(links.filter((signed) => byAdmin(signed) || passedOn(signed)))) {
    const { record, at: decided } = signed
    decidedAt.set(`${record.from}>${record.to}`, decided)
    if (!unexpired(record) || record.type !== 'link' || !view.nodes.has(record.from) || !view.nodes.has(record.to)) continue
    if (record.expires) view.expiringLinks.push(signed)
    view.links.set(record.from, (view.links.get(record.from) ?? new Set()).add(record.to))
  }

  // A spawner can bundle sibling links in the node it signs. Explicit decisions always win,
  // even when a renewal gives the node a newer timestamp than an admin's unlink.
  for (const { record, signer } of registered) {
    const from = record.subject
    if (record.parent !== signer || !view.nodes.has(from) || !Array.isArray(record.siblingLinks)) continue
    for (const to of record.siblingLinks) {
      if (to === from || view.nodes.get(to)?.parent !== signer || decidedAt.has(`${from}>${to}`)) continue
      view.links.set(from, (view.links.get(from) ?? new Set()).add(to))
    }
  }

  // 6. Link requests: a node asks for itself, and the request stands until a link or unlink answers it
  for (const signed of newestPerTag(ofType('link-request'))) {
    const { record, signer, at: asked } = signed
    const answered = (decidedAt.get(`${record.from}>${record.to}`) ?? -Infinity) >= asked
    if (signer === record.from && view.nodes.has(signer) && view.nodes.has(record.to) && !answered) view.linkRequests.push(signed)
  }

  // 7. Settings: admins only
  view.settings = newestPerTag(ofType('settings').filter(byAdmin))[0]?.record

  // 8. Neighbors: a node speaks for itself only (filtered first, so nobody else's record can shadow it)
  for (const { record } of newestPerTag(ofType('neighbors').filter((signed) => signed.signer === signed.record.subject))) {
    if (view.nodes.has(record.subject) && unexpired(record)) view.neighbors.set(record.subject, record.nodes.filter((node) => view.nodes.has(node)))
  }

  // Membership, unlike past signatures, ends with revocation
  for (const [grants, members] of [[admins, view.admins], [spawners, view.spawners]] as const) {
    for (const [pubkey, grant] of grants) if (!view.revoked.has(pubkey)) members.set(pubkey, grant)
  }

  return view
}

/** Last writer wins: for each d-tag, the most recently signed record */
function newestPerTag<R extends MeshRecord>(records: Signed<R>[]): Signed<R>[] {
  const newest = new Map<string, Signed<R>>()
  for (const signed of records) {
    const tag = recordTag(signed.record)
    const held = newest.get(tag)
    if (!held || signed.at > held.at) newest.set(tag, signed)
  }
  return [...newest.values()]
}

const linkSet = (records: Signed<Link>[]) =>
  new Set(records.filter(({ record }) => record.type === 'link').map(({ record }) => `${record.from}>${record.to}`))

const globToRegExp = (pattern: string) =>
  new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`)

/** Does `value` fall inside the patterns? No patterns means no limit */
export const matchesScope = (value: string, patterns: string[] | undefined): boolean =>
  !patterns || patterns.some((pattern) => globToRegExp(pattern).test(value))

/** Attenuation: is every pattern in `inner` covered by `outer`? An unlimited scope only fits in another unlimited one */
export function withinScope(inner: Scope | undefined, outer: Scope | undefined): boolean {
  return (['paths', 'tags'] as const).every((key) => {
    if (!outer?.[key]) return true
    if (!inner?.[key]) return false
    return inner[key].every((pattern) => matchesScope(pattern, outer[key]))
  })
}
