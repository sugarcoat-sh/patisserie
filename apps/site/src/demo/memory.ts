import { BaseStorage } from '@/utils/base-storage'
import type { Channel, ChannelData, Relays } from '@patisserie/core'
import { Mailbox } from '@patisserie/core'

/*
 * What the demo has in place of a browser's storage, a relay and a network. All of it lives as long as
 * the page: the demo may be served from the same origin as the app, whose storage it must never touch.
 */

/** Holds JSON, as localStorage does, and forgets it with the page */
export class MemoryStorage extends BaseStorage {
  private readonly data = new Map<string, string>()

  public constructor(contents: Record<string, unknown> = {}) {
    super()
    for (const [key, value] of Object.entries(contents)) this.data.set(key, JSON.stringify(value))
  }

  public async get(key: string) { return this.data.has(key) ? JSON.parse(this.data.get(key)!) : null }
  public async set(key: string, value: unknown) { this.data.set(key, JSON.stringify(value)) }
  public async delete(key: string) { this.data.delete(key) }
  public async clear() { this.data.clear() }
  public async has(key: string) { return this.data.has(key) }
  public async keys(prefix: string) { return [...this.data.keys()].filter((key) => key.startsWith(prefix)) }
}

type Event = Parameters<Relays['publish']>[0]
type Filter = Parameters<Relays['query']>[0]

const matches = (filter: Filter, event: Event): boolean =>
  (!filter.ids || filter.ids.includes(event.id))
  && (!filter.kinds || filter.kinds.includes(event.kind))
  && (!filter.authors || filter.authors.includes(event.pubkey))
  && (!filter.since || event.created_at >= filter.since)
  && (!filter.until || event.created_at <= filter.until)
  && Object.entries(filter).every(([key, values]) => !key.startsWith('#')
    || event.tags.some(([name, value]) => name === key.slice(1) && (values as string[]).includes(value!)))

/** One relay, in this page: the mesh's records are real ones, signed and sealed, that go nowhere */
export class MemoryRelay implements Relays {
  public readonly urls = ['wss://relay.example']
  private readonly events = new Map<string, Event>()
  private readonly watching = new Set<{ filter: Filter; onEvent: (event: Event) => void }>()

  public async publish(event: Event): Promise<void> {
    this.events.set(event.id, event)
    for (const { filter, onEvent } of this.watching) if (matches(filter, event)) onEvent(event)
  }

  public subscribe(filter: Filter, onEvent: (event: Event) => void): () => void {
    const watcher = { filter, onEvent }
    this.watching.add(watcher)
    queueMicrotask(() => {
      if (this.watching.has(watcher)) for (const event of this.events.values()) if (matches(filter, event)) onEvent(event)
    })
    return () => void this.watching.delete(watcher)
  }

  public async query(filter: Filter): Promise<Event[]> {
    return [...this.events.values()].filter((event) => matches(filter, event))
  }
}

/** Two ends of a channel in the same page. What goes in one comes out of the other, a moment later */
export function pipe(label: string): [here: Channel, there: Channel] {
  let close = () => {}
  let open = true
  const closed = new Promise<void>((resolve) => (close = () => {
    open = false
    resolve()
  }))
  const boxes = [new Mailbox<ChannelData>(), new Mailbox<ChannelData>()] as const
  const end = (mine: Mailbox<ChannelData>, theirs: Mailbox<ChannelData>): Channel => ({
    label,
    closed,
    close,
    get onmessage() { return mine.current },
    set onmessage(listener) { mine.listen(listener) },
    send: async (data) => {
      if (!open) throw new Error('Connection closed')
      queueMicrotask(() => theirs.deliver(data))
    },
  })
  return [end(boxes[0], boxes[1]), end(boxes[1], boxes[0])]
}
