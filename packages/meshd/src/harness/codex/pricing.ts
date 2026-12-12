import type { Usage } from '@patisserie/core'

/*
 * What a Codex turn would cost on OpenAI's API. Codex reports tokens but not dollars (on a ChatGPT
 * plan there's no bill per turn), so its turns are priced here from OpenAI's published list prices,
 * the way Claude Code prices its own turns whether or not it's on a subscription.
 *
 * Standard tier, short context (up to 272K input tokens), from
 * https://developers.openai.com/api/docs/pricing as of December 2026; the older Codex-only models
 * no longer listed there are at the prices they had. A turn is many requests added up, so the long
 * context rate, which goes by each request's size, can't be told apart and isn't used; nor are the
 * Fast and Flex tiers. A model missing from here goes unpriced, so add new ones as they come out.
 */

/** Dollars per million tokens. `cacheWrite` absent: writes to the cache cost the same as input */
export type Price = { input: number; cachedInput: number; cacheWrite?: number; output: number }

const PRICES: Record<string, Price> = {
  'gpt-6.3-astra': { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, cacheWrite: 10, output: 40 },
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  'gpt-6.1-sol': { input: 2, cachedInput: 0.1, cacheWrite: 2.5, output: 10 },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, cacheWrite: 1.25, output: 5 },
  'gpt-6-astra': { input: 10, cachedInput: 1, cacheWrite: 12.5, output: 50 },
  'gpt-6-sol': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 10 },
  'gpt-6-luna': { input: 0.1, cachedInput: 0.01, cacheWrite: 0.125, output: 0.5 },
  'gpt-5.6-sol': { input: 5, cachedInput: 0.5, cacheWrite: 6.25, output: 30 },
  'gpt-5.6-terra': { input: 2, cachedInput: 0.2, cacheWrite: 2.5, output: 12 },
  'gpt-5.6-luna': { input: 0.2, cachedInput: 0.02, cacheWrite: 0.25, output: 1.2 },
  'gpt-5.5': { input: 5, cachedInput: 0.5, output: 30 },
  'gpt-5.4': { input: 2.5, cachedInput: 0.25, output: 15 },
  'gpt-5.4-mini': { input: 0.75, cachedInput: 0.075, output: 4.5 },
  'gpt-5.4-nano': { input: 0.2, cachedInput: 0.02, output: 1.25 },
  'gpt-5.3-codex': { input: 1.75, cachedInput: 0.175, output: 14 },
  'gpt-5.2': { input: 1.75, cachedInput: 0.175, output: 14 },
  'gpt-5.2-codex': { input: 1.75, cachedInput: 0.175, output: 14 },
  'gpt-5.1': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5.1-codex': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5.1-codex-max': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5.1-codex-mini': { input: 0.25, cachedInput: 0.025, output: 2 },
  'gpt-5': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5-codex': { input: 1.25, cachedInput: 0.125, output: 10 },
  'gpt-5-mini': { input: 0.25, cachedInput: 0.025, output: 2 },
  'gpt-5-nano': { input: 0.05, cachedInput: 0.005, output: 0.4 },
  'o3': { input: 2, cachedInput: 0.5, output: 8 },
  'gpt-4.1': { input: 2, cachedInput: 0.5, output: 8 },
}

/** A model's price, by its id or a dated snapshot of it (`gpt-5-2025-08-07`); undefined when unknown */
export function priceOf(model: string | undefined): Price | undefined {
  if (!model) return undefined
  const id = model.toLowerCase()
  return PRICES[id] ?? PRICES[id.replace(/-\d{4}-\d{2}-\d{2}$/, '')]
}

/**
 * What tokens cost, in dollars. Codex follows OpenAI's API in counting cache reads and writes
 * within input (and reasoning within output), so input is priced net of them
 */
export function costOf(usage: Usage, price: Price): number {
  const read = usage.cacheReadTokens ?? 0
  const written = usage.cacheWriteTokens ?? 0
  const fresh = Math.max(0, usage.inputTokens - read - written)
  const dollars = fresh * price.input + read * price.cachedInput + written * (price.cacheWrite ?? price.input) + usage.outputTokens * price.output
  return dollars / 1_000_000
}
