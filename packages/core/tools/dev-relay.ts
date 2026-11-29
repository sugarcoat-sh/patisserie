#!/usr/bin/env bun
/*
 * A minimal in-memory Nostr relay for local development and tests. Not for production:
 * it keeps everything in memory and forgets it on exit. Usage: npm run relay [-- port], or import { startRelay } from '@agint/core/dev-relay'
 */
import { verifyEvent, type Event } from 'nostr-tools/pure'
import { matchFilter, type Filter } from 'nostr-tools/filter'
import type { ServerWebSocket } from 'bun'

type Client = { subscriptions: Map<string, Filter[]> }

const isEphemeral = (kind: number) => kind >= 20000 && kind < 30000
const isReplaceable = (kind: number) => kind >= 30000 && kind < 40000
const dTag = (event: Event) => event.tags.find(([name]) => name === 'd')?.[1] ?? ''

export function startRelay(port = 7777) {
  const stored = new Map<string, Event>()
  const clients = new Set<ServerWebSocket<Client>>()

  const store = (event: Event) => {
    if (isEphemeral(event.kind)) return
    const key = isReplaceable(event.kind) ? `${event.kind}:${event.pubkey}:${dTag(event)}` : event.id
    const held = stored.get(key)
    if (!held || held.created_at <= event.created_at) stored.set(key, event)
  }

  return Bun.serve<Client>({
    port,
    fetch: (request, server) => (server.upgrade(request, { data: { subscriptions: new Map() } }) ? undefined : new Response('Nostr relay')),
    websocket: {
      open: (socket) => void clients.add(socket),
      close: (socket) => void clients.delete(socket),
      message(socket, raw) {
        const [type, ...rest] = JSON.parse(String(raw))
        if (type === 'EVENT') {
          const event = rest[0] as Event
          const valid = verifyEvent(event)
          socket.send(JSON.stringify(['OK', event.id, valid, valid ? '' : 'invalid: bad signature']))
          if (!valid) return
          store(event)
          for (const client of clients) {
            for (const [id, filters] of client.data.subscriptions) {
              if (filters.some((filter) => matchFilter(filter, event))) client.send(JSON.stringify(['EVENT', id, event]))
            }
          }
        } else if (type === 'REQ') {
          const [id, ...filters] = rest as [string, ...Filter[]]
          socket.data.subscriptions.set(id, filters)
          for (const event of stored.values()) {
            if (filters.some((filter) => matchFilter(filter, event))) socket.send(JSON.stringify(['EVENT', id, event]))
          }
          socket.send(JSON.stringify(['EOSE', id]))
        } else if (type === 'CLOSE') {
          socket.data.subscriptions.delete(rest[0])
        }
      },
    },
  })
}

if (import.meta.main) {
  const server = startRelay(Number(process.argv[2] ?? 7777))
  console.log(`Dev relay on ws://localhost:${server.port}`)
}
