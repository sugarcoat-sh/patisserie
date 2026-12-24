import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'

import { afterEach, describe, expect, test, vi } from 'vitest'
import type { Channel, Envelope, ThreadMeta, UsageNews, UsageSince } from '@patisserie/core'

import type { HarnessAdapter, LimitsReading } from '../src/harness/harness'
import { PlanLimits } from '../src/limits'
import { LimitsLog } from '../src/limits-log'
import { UsageLog } from '../src/threads/usage-log'
import { UsageFeed } from '../src/usage-feed'

/*
 * What's used, pushed to the apps that follow: with every request an agent makes, and every turn that
 * ends, from where each app left off
 */

const HOUR = 60 * 60_000
const window = (usedPercent: number, resetsAt = Date.now() + 3 * HOUR) => ({ usedPercent, windowMinutes: 300, resetsAt })

async function setUp(read: () => Promise<LimitsReading> = async () => ({ session: window(10) })) {
  const path = join(await mkdtemp(join(tmpdir(), 'usage-feed-')), 'meshd.db')
  const calls = { count: 0 }
  const harness = { id: 'claude', limits: () => (calls.count++, read()) } as unknown as HarnessAdapter
  const limits = new PlanLimits({ harnesses: [harness], env: () => ({}), log: new LimitsLog(path) })
  const usage = new UsageLog(path)
  const feed = new UsageFeed(limits, usage)
  const turn = (turnId: string, threadId = 't') => usage.turnEnded({ id: threadId, title: 'T', harness: 'claude' } as ThreadMeta, [
    { type: 'turn.completed', turnId, status: 'completed', seq: 1, threadId, ts: Date.now(), usage: { inputTokens: 1, outputTokens: 1 } } as Envelope,
  ])
  return { limits, usage, feed, turn, calls }
}

/** An app that says what it has. `held`: its connection takes nothing in until `release` */
function follow(feed: UsageFeed, since: UsageSince = {}, { held = false } = {}) {
  const news: UsageNews[] = []
  let binary = 0
  let release = () => {}
  const free = held ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve()
  let close!: () => void
  const channel = {
    label: 'usage', onmessage: null as ((data: string) => void) | null,
    closed: new Promise<void>((resolve) => (close = resolve)),
    send: async (data: string | Uint8Array) => {
      if (typeof data !== 'string') binary++
      news.push(JSON.parse(typeof data === 'string' ? data : inflateSync(data).toString()))
      await free
    },
    close: () => close(),
  }
  feed.serve(channel as unknown as Channel)
  channel.onmessage!(JSON.stringify(since))
  return { news, release, close: channel.close, packed: () => binary, turns: () => news.flatMap(({ turns }) => turns?.turns.map(({ turnId }) => turnId) ?? []), used: () => news.flatMap(({ limits }) => limits?.map(({ session }) => session?.usedPercent) ?? []) }
}

const feeds: UsageFeed[] = []
afterEach(() => {
  for (const feed of feeds.splice(0)) feed.stop()
  vi.useRealTimers()
})

describe('an app that follows what’s used', () => {
  test('hears of each request’s reading and each turn as they come, without asking', async () => {
    const { limits, feed, turn, calls } = await setUp()
    feeds.push(feed)
    limits.heard({ harness: 'claude', at: Date.now(), session: window(12) })
    turn('before')
    const app = follow(feed)
    await vi.waitFor(() => expect([app.used(), app.turns()]).toEqual([[12], ['before']]))
    expect(app.news[0]!.history).toMatchObject([{ harness: 'claude', session: [{ usedPercent: 12 }], weekly: [] }])
    expect(app.news[1]!.turns!.all).toBe(true)

    limits.heard({ harness: 'claude', at: Date.now(), session: window(14) })
    await vi.waitFor(() => expect(app.used()).toEqual([12, 14]))
    // Only what's new of the history
    expect(app.news.at(-1)!.history![0]!.session.at(-1)!.usedPercent).toBe(14)
    turn('after')
    await vi.waitFor(() => expect(app.turns()).toEqual(['before', 'after']))
    expect(app.news.at(-1)!.turns!.all).toBeUndefined()
    // It was there to be had: no harness was started for it
    expect(calls.count).toBe(0)
  })

  test('is sent what it’s missing when it comes back, and everything by a server whose state was reset', async () => {
    const { feed, turn } = await setUp()
    feeds.push(feed)
    turn('one')
    const app = follow(feed)
    await vi.waitFor(() => expect(app.turns()).toEqual(['one']))
    const { cursor } = app.news.findLast(({ turns }) => turns)!.turns!
    app.close()
    turn('two')

    const back = follow(feed, { turns: cursor })
    await vi.waitFor(() => expect(back.turns()).toEqual(['two']))
    expect(back.news.find(({ turns }) => turns)!.turns!.all).toBeUndefined()

    // Another log, with as many turns: the same number means others there
    const reset = await setUp()
    feeds.push(reset.feed)
    reset.turn('other')
    reset.turn('another')
    const again = follow(reset.feed, { turns: cursor })
    await vi.waitFor(() => expect(again.turns()).toEqual(['other', 'another']))
    expect(again.news.find(({ turns }) => turns)!.turns!.all).toBe(true)
  })

  test('on a slow connection gets the latest once it can, not everything in between', async () => {
    const { limits, feed } = await setUp()
    feeds.push(feed)
    limits.heard({ harness: 'claude', at: Date.now(), session: window(10) })
    const app = follow(feed, {}, { held: true })
    await vi.waitFor(() => expect(app.news).toHaveLength(1))
    for (let used = 11; used <= 30; used++) limits.heard({ harness: 'claude', at: Date.now(), session: window(used) })
    expect(app.news).toHaveLength(1)
    app.release()
    await vi.waitFor(() => expect(app.used()).toEqual([10, 30]))
  })

  test('gets many turns compressed', async () => {
    const { feed, turn } = await setUp()
    feeds.push(feed)
    for (let i = 0; i < 100; i++) turn(`turn-${i}`)
    const app = follow(feed)
    await vi.waitFor(() => expect(app.turns()).toHaveLength(100))
    expect(app.packed()).toBe(1)
  })

  test('has what was never read, read as it comes, and why when that can’t be', async () => {
    const { feed, calls } = await setUp(async () => ({ unavailable: 'can’t', canSignIn: true }))
    feeds.push(feed)
    const app = follow(feed)
    await vi.waitFor(() => expect(app.news.flatMap(({ limits }) => limits ?? [])).toMatchObject([{ harness: 'claude', unavailable: 'can’t', canSignIn: true }]))
    app.close()
    // Coming and going doesn't start a harness each time
    follow(feed)
    expect(calls.count).toBe(1)
  })

  test('has a window that starts over read again, as no agent may be there to say; for nobody, it isn’t', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const { limits, feed, calls } = await setUp(async () => ({ session: window(0, Date.now() + 5 * HOUR) }))
    feeds.push(feed)
    limits.heard({ harness: 'claude', at: Date.now(), session: window(80, Date.now() + 5 * 60_000) })
    const app = follow(feed)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(calls.count).toBe(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(calls.count).toBe(1)
    expect(app.used()).toEqual([80, 0])

    app.close()
    await vi.advanceTimersByTimeAsync(6 * HOUR)
    expect(calls.count).toBe(1)
    // Whoever comes next has it read
    follow(feed)
    expect(calls.count).toBe(2)
  })
})
