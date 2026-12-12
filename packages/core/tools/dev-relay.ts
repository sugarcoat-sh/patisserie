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

export async function startRelay(port = 7777): Promise<DevRelay> {
  const stored = new Map<string, Event>()
  const clients = new Map<WebSocket, Map<string, Filter[]>>()

  const store = (event: Event) => {
    if (isEphemeral(event.kind)) return
    const key = isReplaceable(event.kind) ? `${event.kind}:${event.pubkey}:${dTag(event)}` : event.id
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
        for (const event of stored.values()) {
          if (filters.some((filter) => matchFilter(filter, event))) socket.send(JSON.stringify(['EVENT', id, event]))
        }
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
