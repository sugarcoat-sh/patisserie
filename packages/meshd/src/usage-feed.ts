import type { Channel, UsageNews, UsageSince } from '@patisserie/core'

import type { PlanLimits } from './limits'
import { packed } from './pack'
import { sleep } from './platform'
import type { UsageLog } from './threads/usage-log'

/** Agents at work make several requests a second between them: after some news, what comes in this long goes together */
const TOGETHER_MS = 150

/** An app that follows, and what it's still to be sent: the history from `history` on, turns after `cursor` */
type Follower = { channel: Channel; cursor?: string; history?: number; turns: boolean; sending: boolean }

/**
 * What's used, pushed to every app as it changes (see USAGE_CHANNEL in core): how full each plan's
 * windows are, with every request the agents make, and what each turn used, as it ends
 */
export class UsageFeed {
  private readonly limits: PlanLimits
  private readonly usage: UsageLog
  private readonly followers = new Set<Follower>()
  private unwatch: (() => void) | null = null

  public constructor(limits: PlanLimits, usage: UsageLog) {
    this.limits = limits
    this.usage = usage
  }

  /** An app's `usage` channel: what it's missing, then the news until it closes */
  public serve(channel: Channel): void {
    channel.onmessage = (data) => {
      channel.onmessage = null
      const { history = 0, turns: cursor } = JSON.parse(String(data)) as UsageSince
      const follower: Follower = { channel, history, turns: true, sending: false, ...(cursor ? { cursor } : {}) }
      this.followers.add(follower)
      this.unwatch ??= this.watch()
      void channel.closed.then(() => {
        this.followers.delete(follower)
        if (!this.followers.size) this.stopWatching()
      })
      void this.send(follower)
      this.limits.wanted()
    }
  }

  public stop(): void {
    this.stopWatching()
    for (const { channel } of this.followers) channel.close()
  }

  /** Only while someone follows: plans aren't read again for nobody */
  private watch(): () => void {
    const unwatchLimits = this.limits.watch((since) => this.due((follower) => (follower.history = Math.min(since, follower.history ?? since))))
    const unwatchTurns = this.usage.watch(() => this.due((follower) => (follower.turns = true)))
    return () => {
      unwatchLimits()
      unwatchTurns()
    }
  }

  private stopWatching(): void {
    this.unwatch?.()
    this.unwatch = null
  }

  private due(mark: (follower: Follower) => void): void {
    for (const follower of this.followers) {
      mark(follower)
      void this.send(follower)
    }
  }

  /** Send what's due, until nothing is. One on a slow connection gets less often what the others do, and as much */
  private async send(follower: Follower): Promise<void> {
    if (follower.sending) return
    follower.sending = true
    const say = async (news: UsageNews) => follower.channel.send(await packed(JSON.stringify(news)))
    try {
      while (this.followers.has(follower) && (follower.history !== undefined || follower.turns)) {
        const { history: since, turns } = follower
        follower.history = undefined
        follower.turns = false
        if (since !== undefined) {
          const [limits, history] = [this.limits.known(), this.limits.history(since)]
          if (limits.length || history.length) await say({ limits, ...(history.length ? { history } : {}) })
        }
        if (turns) {
          const news = await this.usage.since(follower.cursor)
          if (news.all || news.turns.length) await say({ turns: news })
          follower.cursor = news.cursor
        }
        await sleep(TOGETHER_MS)
      }
    } catch {
      // It opens another, and says again what it has
      follower.channel.close()
    } finally {
      follower.sending = false
    }
  }
}
