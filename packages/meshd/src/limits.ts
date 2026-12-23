import type { HarnessId, HarnessLimits, LimitsHistory, LimitWindow } from '@patisserie/core'

import type { HarnessAdapter } from './harness/harness'
import { sameWindow, type LimitsLog } from './limits-log'

export type PlanLimitsDeps = {
  harnesses: HarnessAdapter[]
  /** The credentials harnesses run with now */
  env: () => Record<string, string>
  /** Keeps what's read, for the chart and for the next start */
  log?: LimitsLog
  now?: () => number
}

/** A reading older than this is read again when it's asked for, or when an agent is working */
const FRESH_MS = 60_000
/**
 * The same, while agents work, for a harness whose requests say what's used (`heard`), or that can't
 * say: reading it starts a harness process, for little or nothing new
 */
const RARELY_MS = 10 * 60_000
/** A harness that doesn't answer in this long gets an answer saying so */
const READ_TIMEOUT_MS = 45_000
/** Within a window, less used than before by no more than this is the same number rounded differently */
const ROUNDING_POINTS = 1

const hasWindows = (limits: HarnessLimits | undefined): limits is HarnessLimits => Boolean(limits?.session || limits?.weekly)

const validWindow = (window: LimitWindow | undefined): LimitWindow | undefined =>
  (window && Number.isFinite(window.usedPercent) && Number.isFinite(window.windowMinutes) ? window : undefined)

/**
 * How much of each harness's subscription is used (`harness.limits`). There are two ways to know. The
 * provider says so with every request an agent makes, and harnesses that pass that on keep the reading
 * here up as they work (`heard`), at no cost. Or the harness is started just to ask, which takes
 * seconds: when the app asks and the reading is a minute old, and while agents of a harness that
 * doesn't pass it on are at work (`worked`). Either way whoever asks gets the latest there is at once
 */
export class PlanLimits {
  private readonly harnesses: HarnessAdapter[]
  private readonly env: () => Record<string, string>
  private readonly log: LimitsLog | undefined
  private readonly now: () => number
  /** The latest reading with windows in it */
  private readonly latest = new Map<HarnessId, HarnessLimits>()
  /** The last time each was asked, and its answer */
  private readonly asked = new Map<HarnessId, { at: number; reading: Promise<HarnessLimits>; done: boolean; failed?: boolean }>()
  /** Harnesses whose requests say what's used */
  private readonly telling = new Set<HarnessId>()

  public constructor(deps: PlanLimitsDeps) {
    this.harnesses = deps.harnesses
    this.env = deps.env
    this.log = deps.log
    this.now = deps.now ?? Date.now
    for (const limits of deps.log?.latest() ?? []) this.latest.set(limits.harness, limits)
  }

  /** Every harness that can say (or just `harness`): the latest known, or with `fresh`, read now */
  public read({ harness, fresh = false }: { harness?: HarnessId; fresh?: boolean } = {}): Promise<HarnessLimits[]> {
    const asked = this.harnesses.filter((adapter) => adapter.limits && (!harness || adapter.id === harness))
    return Promise.all(asked.map((adapter) => this.reading(adapter, fresh)))
  }

  /** How the windows filled up (`harness.limits.history`) */
  public history(since?: number): LimitsHistory[] {
    return this.log?.history(since) ?? []
  }

  /** What the provider said with a request of one of our agents, or of a child's */
  public heard({ harness, at, plan, ...said }: HarnessLimits): void {
    if (!this.harnesses.some((adapter) => adapter.id === harness)) return
    const session = validWindow(said.session)
    const weekly = validWindow(said.weekly)
    if (!session && !weekly) return
    this.telling.add(harness)
    const known = this.current(harness)
    // It doesn't say whose plan it is. As long as the windows are the ones we know, it's still that one's
    const same = (a?: LimitWindow, b?: LimitWindow) => !a || !b || sameWindow(a, b)
    const account = !known || (same(known.session, session) && same(known.weekly, weekly)) ? this.latest.get(harness)?.account : undefined
    const before = known?.account === account ? known : undefined
    this.keep({
      harness, at: Math.min(at, this.now()),
      ...(plan ?? before?.plan ? { plan: plan ?? before?.plan } : {}),
      ...(account ? { account } : {}),
      ...(session ?? before?.session ? { session: session ?? before?.session } : {}),
      ...(weekly ?? before?.weekly ? { weekly: weekly ?? before?.weekly } : {}),
    })
  }

  /** An agent got something done, so more of its plan is used: read it again, unless its requests say, or it was just read */
  public worked(harness: HarnessId | undefined): void {
    const adapter = this.harnesses.find(({ id }) => id === harness)
    if (!adapter?.limits) return
    const last = this.asked.get(adapter.id)
    const every = this.telling.has(adapter.id) || last?.failed ? RARELY_MS : FRESH_MS
    if (last && this.now() - last.at < every) return
    void this.ask(adapter)
  }

  private async reading(adapter: HarnessAdapter, fresh: boolean): Promise<HarnessLimits> {
    const known = this.current(adapter.id)
    const last = this.asked.get(adapter.id)
    const recent = last !== undefined && this.now() - last.at < FRESH_MS
    if (fresh) return this.ask(adapter)
    if (known) {
      if (this.now() - known.at >= FRESH_MS && !recent) void this.ask(adapter)
      return known
    }
    return last && recent ? last.reading : this.ask(adapter)
  }

  /** The latest reading, without windows that have started over since: how much of the new one is used isn't known */
  private current(harness: HarnessId): HarnessLimits | undefined {
    const known = this.latest.get(harness)
    if (!known) return undefined
    const { session, weekly, ...rest } = known
    const open = (window?: LimitWindow) => (window && (window.resetsAt === undefined || window.resetsAt > this.now()) ? window : undefined)
    const current: HarnessLimits = { ...rest, ...(open(session) ? { session } : {}), ...(open(weekly) ? { weekly } : {}) }
    return hasWindows(current) ? current : undefined
  }

  private keep(limits: HarnessLimits): HarnessLimits {
    const known = this.latest.get(limits.harness)
    const steady = (window?: LimitWindow, before?: LimitWindow) => {
      if (!window || !before || known?.account !== limits.account || !sameWindow(window, before)) return window
      const less = before.usedPercent - window.usedPercent
      return less > 0 && less <= ROUNDING_POINTS ? { ...window, usedPercent: before.usedPercent } : window
    }
    const session = steady(limits.session, known?.session)
    const weekly = steady(limits.weekly, known?.weekly)
    const kept: HarnessLimits = { ...limits, ...(session ? { session } : {}), ...(weekly ? { weekly } : {}) }
    this.latest.set(limits.harness, kept)
    try {
      this.log?.record(kept)
    } catch (error) {
      console.warn(`Couldn’t keep how much of the plan is used: ${error instanceof Error ? error.message : error}`)
    }
    return kept
  }

  /** Start the harness to ask. Several who ask at once share one answer */
  private ask(adapter: HarnessAdapter): Promise<HarnessLimits> {
    const under = this.asked.get(adapter.id)
    if (under && !under.done) return under.reading
    const asking: { at: number; reading: Promise<HarnessLimits>; done: boolean; failed?: boolean } = {
      at: this.now(),
      done: false,
      reading: this.start(adapter, this.now()).then(({ limits, threw }) => {
        asking.done = true
        if (hasWindows(limits)) return this.keep(limits)
        asking.failed = true
        // It broke, rather than answering: the next to ask tries again
        if (threw) this.asked.delete(adapter.id)
        // A sign-in that can only run the model can't be asked, but what its requests said still stands
        return this.current(adapter.id) ?? limits
      }),
    }
    this.asked.set(adapter.id, asking)
    return asking.reading
  }

  /** Never fails: a harness that can't say answers why */
  private async start(adapter: HarnessAdapter, at: number): Promise<{ limits: HarnessLimits; threw?: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('It took too long to answer')), READ_TIMEOUT_MS)
    })
    try {
      return { limits: { harness: adapter.id, at, ...await Promise.race([adapter.limits!(this.env()), timeout]) } }
    } catch (error) {
      return { threw: true, limits: { harness: adapter.id, at, unavailable: `Couldn’t read the plan’s usage: ${error instanceof Error ? error.message : String(error)}` } }
    } finally {
      clearTimeout(timer)
    }
  }
}
