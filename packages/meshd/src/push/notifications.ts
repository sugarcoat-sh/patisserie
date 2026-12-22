import { createHash } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'

import { RpcError, type Envelope, type Pubkey, type PushMessage, type PushTarget, type ThreadMeta } from '@patisserie/core'

import { PushError, sendPush } from './web-push'

/*
 * Notifications: a server tells the user's devices when an agent of its threads (its own, and its
 * children's) is done or needs them, whether or not the app is open there. A device that wants them
 * says where to send them (`push.subscribe`); see web-push.ts for how they travel.
 *
 * Nobody is told of what they're looking at: apps say which thread is in front of the user, for as long
 * as they're using it (`push.presence`). While they are, only the devices they're using hear of the
 * rest, unless those can't.
 */

/** What's worth saying waits this long, in case it's over by then: the next message's turn starts, or the user answers */
const SETTLE_MS = 3_000
/** An app that's in use says so again every 20 seconds: one that hasn't for longer is gone, as when the phone stopped it */
const PRESENT_MS = 45_000
/** A child that was out of reach reports what happened meanwhile, which is news only for so long */
const NEWS_MS = 5 * 60_000
const RETRY_MS = 10_000
const TITLE_LENGTH = 100
const BODY_LENGTH = 180

export type NotificationsDeps = {
  /** Where the devices to notify are kept */
  file: string
  /** A thread's summary, whoever runs it */
  meta: (threadId: string) => ThreadMeta | undefined
  isAdmin: (device: Pubkey) => boolean
  fetch?: typeof fetch
  /** How long what's worth saying waits (ms) */
  settleMs?: number
  warn?: (message: string) => void
}

type Presence = { device: Pubkey; threadId?: string; until: number }

export class Notifications {
  private readonly deps: NotificationsDeps
  private readonly targets: Map<Pubkey, PushTarget>
  /** Windows of the app the user is using now */
  private readonly present = new Map<string, Presence>()
  /** What there is to say once it has settled, by the request it's of, or by its thread for a turn's end */
  private readonly settling = new Map<string, { threadId: string; timer: ReturnType<typeof setTimeout> }>()
  /** Turns that only compact a conversation: nothing of the user's got done */
  private readonly compacting = new Map<string, string>()
  private stopped = false

  public constructor(deps: NotificationsDeps) {
    this.deps = deps
    this.targets = new Map(existsSync(deps.file) ? Object.entries(read(deps.file)) : [])
  }

  /** Send a device notifications there from now on, in place of anywhere before; or (null) no more */
  public subscribe(device: Pubkey, target: PushTarget | null): void {
    if (target) this.targets.set(device, checked(target))
    else if (!this.targets.delete(device)) return
    this.save()
  }

  /** The user is using a window of the app on a device, with this thread in front of them if any; or (`active` false) no longer */
  public presence(device: Pubkey, { window, active, threadId }: { window: string; active: boolean; threadId?: string }): void {
    const key = `${device}:${window}`
    for (const [other, { until }] of this.present) if (until < Date.now()) this.present.delete(other)
    if (active) this.present.set(key, { device, threadId, until: Date.now() + PRESENT_MS })
    else this.present.delete(key)
  }

  /** Send a device one now, to see that they reach it. Fails with why they don't */
  public async test(device: Pubkey): Promise<void> {
    const target = this.targets.get(device)
    if (!target) throw RpcError.invalid('This device hasn’t turned notifications on')
    try {
      await this.send(device, target, { title: 'Patisserie', body: 'Notifications from your servers reach this device.' })
    } catch (error) {
      throw new RpcError(-32000, error instanceof Error ? error.message : String(error))
    }
  }

  /** For the stores' `onRecorded`: every event of every thread here, as it's kept */
  public heard(meta: ThreadMeta, event: Envelope): void {
    if (this.stopped) return
    if (event.type === 'approval.resolved') return this.forget((key) => key === event.approvalId)
    if (event.type === 'question.answered' || event.type === 'secret.resolved') return this.forget((key) => key === event.requestId)
    // What a turn asked is over with it, and its end is no news once the next has started
    if (event.type === 'turn.completed' || event.type === 'turn.started') this.forget((_, { threadId }) => threadId === meta.id)
    if (event.type === 'turn.started') {
      if (event.origin === 'compact') this.compacting.set(meta.id, event.turnId)
      else this.compacting.delete(meta.id)
      return
    }
    const compacted = event.type === 'turn.completed' && this.compacting.get(meta.id) === event.turnId
    if (compacted) this.compacting.delete(meta.id)
    if (compacted || !this.targets.size || event.ts < Date.now() - NEWS_MS) return
    const message = worthSaying(meta, event)
    if (!message) return
    const key = event.type === 'approval.requested' ? event.approvalId : event.type === 'question.asked' || event.type === 'secret.requested' ? event.requestId : meta.id
    const timer = setTimeout(() => {
      this.settling.delete(key)
      const now = this.deps.meta(meta.id)
      if (now && !now.archived && !(event.type === 'turn.completed' && goesOn(now))) this.notify(now, message(now))
    }, this.deps.settleMs ?? SETTLE_MS)
    this.settling.set(key, { threadId: meta.id, timer })
  }

  /** What was going to be said, and needn't be any more */
  private forget(which: (key: string, about: { threadId: string }) => boolean): void {
    for (const [key, about] of this.settling) {
      if (!which(key, about)) continue
      clearTimeout(about.timer)
      this.settling.delete(key)
    }
  }

  public stop(): void {
    this.stopped = true
    this.forget(() => true)
  }

  private notify(meta: ThreadMeta, body: string): void {
    const using = [...this.present.values()].filter(({ until }) => until >= Date.now())
    if (using.some(({ threadId }) => threadId === meta.id)) return
    const devices = [...this.targets].filter(([device]) => this.deps.isAdmin(device))
    const inUse = devices.filter(([device]) => using.some((presence) => presence.device === device))
    const message: PushMessage = { title: cut(meta.title, TITLE_LENGTH), body: cut(plain(body), BODY_LENGTH), threadId: meta.id }
    for (const [device, target] of inUse.length ? inUse : devices) void this.deliver(device, target, message)
  }

  private async deliver(device: Pubkey, target: PushTarget, message: PushMessage, again = true): Promise<void> {
    try {
      await this.send(device, target, message)
    } catch (error) {
      if (again && !this.stopped && error instanceof PushError && error.retry) {
        setTimeout(() => void this.deliver(device, target, message, false), RETRY_MS)
        return
      }
      this.deps.warn?.(`Couldn’t notify device ${device.slice(0, 8)}: ${error instanceof Error ? error.message : error}`)
    }
  }

  private async send(device: Pubkey, target: PushTarget, message: PushMessage): Promise<void> {
    try {
      const topic = createHash('sha256').update(message.threadId ?? '').digest('base64url').slice(0, 32)
      await sendPush(target, JSON.stringify(message), topic, this.deps.fetch)
    } catch (error) {
      // It takes them there no longer: it says where again when the app is next opened, if it still wants them
      if (error instanceof PushError && error.gone && this.targets.get(device) === target) this.subscribe(device, null)
      throw error
    }
  }

  private save(): void {
    const next = `${this.deps.file}.new`
    writeFileSync(next, JSON.stringify(Object.fromEntries(this.targets)), { mode: 0o600 })
    renameSync(next, this.deps.file)
  }
}

/** What an event has to tell the user, said of the thread as it is by then; undefined when it's nothing they'd want to be called for */
function worthSaying(meta: ThreadMeta, event: Envelope): ((now: ThreadMeta) => string) | undefined {
  switch (event.type) {
    case 'approval.requested': {
      const input = (event.request.input ?? {}) as Record<string, unknown>
      const what = [input.command, input.file_path, input.path, input.url].find((value) => typeof value === 'string')
      return () => `Needs your approval: ${event.request.tool}${what ? ` ${what}` : ''}`
    }
    case 'question.asked': return () => event.questions[0]?.question ?? 'Has a question for you'
    case 'secret.requested': return () => `Asks for a secret, ${event.name}${event.reason ? `: ${event.reason}` : ''}`
    case 'turn.completed':
      // One another thread's agent started reports to that agent. One the user stopped, they know of
      if (meta.parent || event.status === 'interrupted') return undefined
      if (event.status === 'failed') return () => `Failed${event.error ? `: ${event.error}` : ''}`
      return (now) => now.preview || 'Done'
    default: return undefined
  }
}

/**
 * Whether a thread whose turn ended isn't done yet: a monitor or subagent it left running wakes the
 * agent, which has more to say then. A command doesn't count, as it may be a dev server, which never ends
 */
const goesOn = (now: ThreadMeta) => now.background?.some((task) => task.kind !== 'local_bash') ?? false

function checked(target: PushTarget): PushTarget {
  const { endpoint, p256dh, auth, vapid } = target
  const bytes = (text: unknown) => (typeof text === 'string' ? Buffer.from(text, 'base64url').length : 0)
  if (typeof endpoint !== 'string' || !URL.canParse(endpoint) || new URL(endpoint).protocol !== 'https:') throw RpcError.invalid('Not the address of a push service')
  if (bytes(p256dh) !== 65 || bytes(auth) !== 16 || bytes(vapid?.publicKey) !== 65 || bytes(vapid?.privateKey) !== 32) throw RpcError.invalid('Not the keys of a push subscription')
  return { endpoint, p256dh, auth, vapid: { publicKey: vapid.publicKey, privateKey: vapid.privateKey } }
}

function read(file: string): Record<Pubkey, PushTarget> {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as Record<Pubkey, PushTarget>
  } catch {
    // Cut short by the machine going down, say: each device gives it again when the app is next opened
    return {}
  }
}

/** Not in the middle of an emoji, which takes two of a string's characters */
const cut = (text: string, length: number) => (text.length > length ? `${text.slice(0, length - 1).replace(/[\uD800-\uDBFF]$/, '').trimEnd()}…` : text)
/** A reply's Markdown as a line of text */
const plain = (text: string) => text
  .replace(/```[^\n]*\n?/g, '')
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
  .replace(/^\s*(#{1,6}|[-*+>]|\d+\.)\s+/gm, '')
  .replace(/(\*\*|__|`)/g, '')
  .replace(/\s+/g, ' ')
  .trim()
