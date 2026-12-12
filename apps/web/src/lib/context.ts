import type { ContextUsage, ThreadMeta } from '@patisserie/core'

/*
 * How full an agent's context is, and what's about to happen to it: for the context ring in the agents
 * card, and the line in the composer that says the conversation will be compacted (and offers not to)
 */

/** From this much of the way to where it compacts by itself (or of the window), the context counts as nearly full */
export const NEARLY_FULL = 0.85

/** How much of the window the context takes, 0–1 (or more, over it). Undefined: the window isn't known */
export function contextFraction(context: ContextUsage): number | undefined {
  return context.window ? context.tokens / context.window : undefined
}

/** Nearly at where the harness compacts by itself, or else at the window's edge */
export function isNearlyFull(context: ContextUsage): boolean {
  const limit = context.compactAt ?? context.window
  return Boolean(limit && context.tokens >= limit * NEARLY_FULL)
}

/**
 * What's about to happen to a thread's conversation, for the composer to say:
 *  - `planned`: its node will compact it at `at`, before the prompt cache expires, unless a message comes first
 *  - `auto`: the context is nearly where the harness compacts by itself, so the next turn may well;
 *    `over`: it's past that already, so it will. `skippable`: the user can say not to for the next turn
 */
export type CompactionOutlook =
  | { kind: 'planned'; at: number; tokens: number }
  | { kind: 'auto'; percent: number; over: boolean; skippable: boolean }

export function compactionOutlook(meta: Pick<ThreadMeta, 'context' | 'compaction' | 'activity'>, now = Date.now()): CompactionOutlook | null {
  const { context, compaction } = meta
  if (!context) return null
  const planned = compaction?.plannedAt
  if (planned && planned > now && meta.activity === 'idle') return { kind: 'planned', at: planned, tokens: context.tokens }
  if (!context.compactAt || context.tokens < context.compactAt * NEARLY_FULL) return null
  return {
    kind: 'auto',
    percent: Math.round((context.tokens / (context.window ?? context.compactAt)) * 100),
    over: context.tokens >= context.compactAt,
    skippable: Boolean(compaction?.skip),
  }
}

/** "12 min", "1 h 5 min", "<1 min": how long until `at` */
export function durationUntil(at: number, now = Date.now()): string {
  const minutes = Math.round((at - now) / 60_000)
  if (minutes < 1) return '<1 min'
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} h ${rest} min` : `${hours} h`
}

/** "in 12 min", "in 1 h 5 min", "in under a minute": how long until `at` */
export function untilLabel(at: number, now = Date.now()): string {
  const duration = durationUntil(at, now)
  return duration === '<1 min' ? 'in under a minute' : `in ${duration}`
}
