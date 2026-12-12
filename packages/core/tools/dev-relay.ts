#!/usr/bin/env node
/*
 * A minimal in-memory Nostr relay for local development and tests. Not for production:
 * it keeps everything in memory and forgets it on exit. Usage: npm run relay [-- port], or import { startRelay } from '@patisserie/core/dev-relay'
 */
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { matchFilter, type Filter } from 'nostr-tools/filter'
import { WebSocketServer, type WebSocket } from 'ws'

const isEphemeral = (kind: number) => kind >= 20000 && kind < 30000
const isReplaceable = (kind: number) => kind >= 30000 && kind < 40000
const dTag = (event: Event) => event.tags.find(([name]) => name === 'd')?.[1] ?? ''

export type DevRelay = {
  port: number
  /** Whether the relay has received a subscription for this recipient's ephemeral events */
  subscribed: (kind: number, recipient: string) => boolean
  stop: () => Promise<void>
}

export type DevRelayOptions = {
  /** Return at most this many stored events per query, newest first, as public relays do */
  cap?: number
}

export async function startRelay(port = 7777, { cap = Infinity }: DevRelayOptions = {}): Promise<DevRelay> {
  const stored = new Map<string, Event>()
  const clients = new Map<WebSocket, Map<string, Filter[]>>()
  /** NIP-09: ids deleted, and per slot the time up to which its versions are */
  const deletedIds = new Set<string>()
  const deletedSlots = new Map<string, number>()

  const store = (event: Event) => {
    if (isEphemeral(event.kind)) return
    const key = isReplaceable(event.kind) ? `${event.kind}:${event.pubkey}:${dTag(event)}` : event.id
    if (deletedIds.has(event.id) || (deletedSlots.get(key) ?? -Infinity) >= event.created_at) return
    if (event.kind === 5) {
      for (const [name, value = ''] of event.tags) {
        if (name === 'e') {
          const held = [...stored].find(([, candidate]) => candidate.id === value)
          if (held && held[1].pubkey !== event.pubkey) continue
          deletedIds.add(value)
          if (held) stored.delete(held[0])
        } else if (name === 'a' && value.split(':')[1] === event.pubkey) {
          deletedSlots.set(value, Math.max(event.created_at, deletedSlots.get(value) ?? -Infinity))
          if ((stored.get(value)?.created_at ?? Infinity) <= event.created_at) stored.delete(value)
        }
      }
    }
    const held = stored.get(key)
    if (!held || held.created_at <= event.created_at) stored.set(key, event)
  }

  const server = new WebSocketServer({ port })
  await new Promise<void>((resolve, reject) => server.once('listening', resolve).once('error', reject))

  server.on('connection', (socket) => {
    const subscriptions = new Map<string, Filter[]>()
    clients.set(socket, subscriptions)
    socket.on('close', () => clients.delete(socket))
    socket.on('message', (raw) => {
      const [type, ...rest] = JSON.parse(String(raw))
      if (type === 'EVENT') {
        const event = rest[0] as Event
        const valid = verifyEvent(event)
        socket.send(JSON.stringify(['OK', event.id, valid, valid ? '' : 'invalid: bad signature']))
        if (!valid) return
        store(event)
        for (const [client, subs] of clients) {
          for (const [id, filters] of subs) {
            if (filters.some((filter) => matchFilter(filter, event))) client.send(JSON.stringify(['EVENT', id, event]))
          }
        }
      } else if (type === 'REQ') {
        const [id, ...filters] = rest as [string, ...Filter[]]
        subscriptions.set(id, filters)
        const limit = Math.min(cap, ...filters.map((filter) => filter.limit ?? Infinity))
        const matching = [...stored.values()].filter((event) => filters.some((filter) => matchFilter(filter, event)))
          .sort((a, b) => b.created_at - a.created_at).slice(0, limit)
        for (const event of matching) socket.send(JSON.stringify(['EVENT', id, event]))
        socket.send(JSON.stringify(['EOSE', id]))
      } else if (type === 'CLOSE') {
        subscriptions.delete(rest[0])
      }
    })
  })

  const address = server.address()
  return {
    port: typeof address === 'object' && address ? address.port : port,
    subscribed: (kind, recipient) => [...clients.values()].some((subscriptions) =>
      [...subscriptions.values()].some((filters) => filters.some((filter) =>
        filter.kinds?.includes(kind) && filter['#p']?.includes(recipient)))),
    stop: () => new Promise((resolve) => {
      for (const client of clients.keys()) client.terminate()
      server.close(() => resolve())
    }),
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const relay = await startRelay(Number(process.argv[2] ?? 7777))
  console.log(`Dev relay on ws://localhost:${relay.port}`)
}
