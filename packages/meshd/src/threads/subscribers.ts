import { deflate } from 'node:zlib'
import { promisify } from 'node:util'

import type { Channel, StreamMessage, Subscribe } from '@patisserie/core'

/*
 * Whoever is watching a thread (its `events:<threadId>` channels, see core's events.ts): what each has
 * missed, how the thread is now, then everything as it happens.
 */

/** A replay smaller than this goes as it is: packing it saves nothing worth the wait */
const PACK_FROM = 8 * 1024
/** How much of a replay goes in one batch, as JSON: enough to pack well, and small enough to show as it arrives */
const BATCH_SIZE = 512 * 1024

const pack = promisify(deflate)

/** A replay in batches: events as JSON, in order, packed (see `Subscribe`'s `batches`) */
async function* batchesOf(events: string[]): AsyncGenerator<Uint8Array> {
  let batch: string[] = []
  let size = 0
  for (const [index, event] of events.entries()) {
    batch.push(event)
    size += event.length
    if (size < BATCH_SIZE && index < events.length - 1) continue
    yield await pack(`[${batch.join()}]`)
    batch = []
    size = 0
  }
}

class Subscriber {
  private readonly channel: Channel
  /** What happened while what came before was still being sent, to go after it */
  private held: string[] | null = null

  public constructor(channel: Channel) {
    this.channel = channel
  }

  public send(message: string): void {
    if (this.held) this.held.push(message)
    else this.pass(message)
  }

  /** What it missed: events as JSON, in order. Whatever is sent from here on goes after them */
  public replay(events: string[], batches: boolean): void {
    if (!batches || events.reduce((size, event) => size + event.length, 0) < PACK_FROM) {
      for (const event of events) this.send(event)
      return
    }
    const held = this.held = this.held ?? []
    void (async () => {
      for await (const batch of batchesOf(events)) await this.channel.send(batch)
      this.held = null
      for (const message of held) this.pass(message)
    })().catch(() => this.close())
  }

  public close(): void {
    this.channel.close()
  }

  /** A channel that has closed is on its way out of here */
  private pass(message: string): void {
    this.channel.send(message).catch(() => {})
  }
}

/** One thread's subscribers */
export class Subscribers {
  private readonly all = new Set<Subscriber>()

  /**
   * Serve one, from when it says what it holds. `join` gives what the thread has after `sinceSeq` (its
   * events as JSON, in order) and how it is now, or nothing when the thread is gone. It's asked and
   * joined in one synchronous step, so no event can slip between them
   */
  public serve(channel: Channel, join: (sinceSeq: number) => { events: string[]; now: Extract<StreamMessage, { type: 'snapshot' }> } | undefined): void {
    const subscriber = new Subscriber(channel)
    channel.onmessage = (data) => {
      const { sinceSeq, batches } = JSON.parse(String(data)) as Subscribe
      const joined = join(sinceSeq)
      if (!joined) return subscriber.close()
      subscriber.replay(joined.events, batches === true)
      subscriber.send(JSON.stringify(joined.now))
      this.all.add(subscriber)
    }
    void channel.closed.then(() => this.all.delete(subscriber))
  }

  public send(message: StreamMessage): void {
    if (!this.all.size) return
    const data = JSON.stringify(message)
    for (const subscriber of this.all) subscriber.send(data)
  }

  public close(): void {
    for (const subscriber of this.all) subscriber.close()
  }
}
