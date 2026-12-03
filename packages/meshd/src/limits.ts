import type { HarnessId, HarnessLimits } from '@patisserie/core'

import type { HarnessAdapter } from './harness/harness'

export type PlanLimitsDeps = {
  harnesses: HarnessAdapter[]
  /** The credentials harnesses run with now */
  env: () => Record<string, string>
  now?: () => number
}

/** A reading is reused this long: each one starts a harness process, and the windows move slowly */
const FRESH_MS = 60_000
/** A harness that doesn't answer in this long gets an answer saying so */
const READ_TIMEOUT_MS = 45_000

/**
 * How much of each harness's subscription is used (`harness.limits`). Every reading starts the
 * harness just to ask, so readings are kept a minute, and several askers at once share one
 */
export class PlanLimits {
  private readonly harnesses: HarnessAdapter[]
  private readonly env: () => Record<string, string>
  private readonly now: () => number
  private readonly readings = new Map<HarnessId, { at: number; reading: Promise<HarnessLimits> }>()

  public constructor(deps: PlanLimitsDeps) {
    this.harnesses = deps.harnesses
    this.env = deps.env
    this.now = deps.now ?? Date.now
  }

  /** Every harness that can say (or just `harness`), from the cache unless `fresh` */
  public read({ harness, fresh = false }: { harness?: HarnessId; fresh?: boolean } = {}): Promise<HarnessLimits[]> {
    const asked = this.harnesses.filter((adapter) => adapter.limits && (!harness || adapter.id === harness))
    return Promise.all(asked.map((adapter) => this.reading(adapter, fresh)))
  }

  private reading(adapter: HarnessAdapter, fresh: boolean): Promise<HarnessLimits> {
    const cached = this.readings.get(adapter.id)
    const at = this.now()
    // A fresh reading still shares one already under way
    if (cached && (at - cached.at < FRESH_MS) && (!fresh || at - cached.at < 1_000)) return cached.reading
    const reading = this.ask(adapter, at)
    this.readings.set(adapter.id, { at, reading })
    return reading
  }

  /** Never fails: a harness that can't say answers why */
  private async ask(adapter: HarnessAdapter, at: number): Promise<HarnessLimits> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('It took too long to answer')), READ_TIMEOUT_MS)
    })
    try {
      return { harness: adapter.id, at, ...await Promise.race([adapter.limits!(this.env()), timeout]) }
    } catch (error) {
      // Not kept: the next asker tries again
      this.readings.delete(adapter.id)
      return { harness: adapter.id, at, unavailable: `Couldn’t read the plan’s usage: ${error instanceof Error ? error.message : String(error)}` }
    } finally {
      clearTimeout(timer)
    }
  }
}
