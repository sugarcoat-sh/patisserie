import type { EffortLevel, HarnessInfo, HarnessLimits, LimitPoint, LimitsHistory, LimitWindow, ModelInfo, Question, TurnUsage, UserInput } from '@patisserie/core'

import { DemoServer, type DemoThread, type Script } from './server'
import { breakdownPage } from './breakdown-page'

/*
 * Who's in the demo and what they're up to: someone's online shop, Larder, and the agents working on it
 * on their workstation and their Mac.
 */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

const says = (text: string): UserInput[] => [{ type: 'text', text }]

const level = (id: string, label: string, description: string): EffortLevel => ({ id, label, description })
const LEVELS = [
  level('low', 'Low', 'Quick answers with a little thinking. Best for simple edits and questions.'),
  level('medium', 'Medium', 'Balanced thinking for most tasks.'),
  level('high', 'High', 'Thinks longer before acting. Best for tricky bugs and bigger changes.'),
]
const model = (id: string, label: string, defaultEffort = 'medium'): ModelInfo => ({ id, label, efforts: LEVELS, defaultEffort })
const harness = (id: HarnessInfo['id'], ...models: ModelInfo[]): HarnessInfo => ({ id, models, installed: true, authed: true, supports: { steer: true, approvals: true, resume: true } })

const CLAUDE = harness('claude', model('claude-opus-5-6', 'Opus 5.6', 'high'), model('claude-sonnet-5-6', 'Sonnet 5.6'), model('claude-haiku-5-5', 'Haiku 5.5', 'low'))
const CODEX = harness('codex', model('gpt-6.3-astra', 'GPT-6.3 Astra', 'high'), model('gpt-6.2-sol', 'GPT-6.2 Sol'))
const PI = harness('pi', model('gpt-6.1-terra', 'GPT-6.1 Terra'), model('claude-haiku-5-5', 'Haiku 5.5', 'low'))
const ANTIGRAVITY = harness('antigravity', model('gemini-4-neon', 'Gemini 4 Neon', 'high'))

const limits = (now: number): HarnessLimits[] => [
  { harness: 'claude', at: now, plan: 'max', account: 'a', session: { usedPercent: 38, windowMinutes: 300, resetsAt: now + 2.4 * HOUR }, weekly: { usedPercent: 41, windowMinutes: 10_080, resetsAt: now + 4.2 * DAY } },
  { harness: 'codex', at: now, plan: 'plus', account: 'b', session: { usedPercent: 12, windowMinutes: 300, resetsAt: now + 3.8 * HOUR }, weekly: { usedPercent: 55, windowMinutes: 10_080, resetsAt: now + 2.1 * DAY } },
]

/** How those windows filled up: in bursts, and not at all at night */
const limitsHistory = (now: number): LimitsHistory[] => limits(now).map(({ harness, account, session, weekly }) => {
  const filled = (window: LimitWindow, steps: number): LimitPoint[] => {
    const resetsAt = window.resetsAt!
    const start = resetsAt - window.windowMinutes * MINUTE
    const every = (now - start) / steps
    const busy = Array.from({ length: steps }, (_, step) => {
      const hour = new Date(start + step * every).getHours()
      return window.windowMinutes > 300 && (hour < 8 || hour > 20) ? 0 : 1 + Math.sin(step * 1.7) * 0.9
    })
    const all = busy.reduce((sum, amount) => sum + amount, 0) || 1
    let used = 0
    return busy.map((amount, step) => {
      used += (window.usedPercent * amount) / all
      return { at: start + step * every, until: start + (step + 0.3) * every, usedPercent: Math.round(used * 10) / 10, resetsAt }
    })
  }
  return { harness, account, session: filled(session!, 24), weekly: filled(weekly!, 60) }
})

/** Someone writes to an agent, or starts a thread of their own */
const improvise: Script = async (agent, input) => {
  await agent.think('A message from whoever is looking at the demo. There’s no model here to answer it, so I’ll say what I am.', 900)
  await agent.run(`echo "${input.replace(/["\\$`]/g, '').split('\n')[0]!.slice(0, 60)}"`, input.split('\n')[0]!.slice(0, 200), { ms: 500 })
  await agent.say('You’ve reached a script. This is the real Patisserie app, but the servers behind it are made up and live in this page, so nothing you type here goes anywhere.\n\nWith a server of your own, that message would have gone straight to the agent on your machine. The rest works, so have a look round: start a thread, pick a folder, switch models, or open **Usage** and **Settings**.')
}

const DOUBLE_CHARGE_DIFF = `--- a/src/checkout/pay.ts
+++ b/src/checkout/pay.ts
@@ -18,9 +18,9 @@ export async function pay(basket: Basket, card: CardToken) {
-  const key = crypto.randomUUID()
+  // The basket's, not the attempt's: pressing Pay again is the same payment
+  const key = \`\${basket.id}:\${basket.revision}\`
   return withRetry(() =>
     payments.charge({
       amount: basket.total,
       source: card.id,
       idempotencyKey: key,
     }),
   )
`
const DOUBLE_CHARGE_TEST = `--- /dev/null
+++ b/test/checkout/pay-twice.test.ts
@@ -0,0 +1,12 @@
+import { expect, test } from 'vitest'
+import { pay } from '../../src/checkout/pay'
+import { basket, card, gateway } from '../fixtures'
+
+test('paying again after a timeout charges once', async () => {
+  gateway.timeOutAfterCharging()
+  await expect(pay(basket, card)).rejects.toThrow('timeout')
+
+  await pay(basket, card)
+
+  expect(gateway.charges).toHaveLength(1)
+})
`

/** The one that's open to begin with: it works while you watch, and stops to ask */
const doubleCharge: Script = async (agent) => {
  await agent.think('Charged twice after a timeout points at the idempotency key. If each attempt makes a new one, the gateway can’t tell a retry from a second payment.')
  await agent.use('Grep', { pattern: 'idempotencyKey' }, 'src/checkout/pay.ts:24')
  await agent.read('src/checkout/pay.ts', 'src/lib/with-retry.ts')
  await agent.say('Found it. `pay()` makes a new idempotency key each time it’s called. Our own retries share one, but when the customer presses **Pay** again they get another, and the gateway takes it for a second payment.')
  await agent.edit('src/checkout/pay.ts', DOUBLE_CHARGE_DIFF)
  await agent.edit('test/checkout/pay-twice.test.ts', DOUBLE_CHARGE_TEST, 'add')
  await agent.run('npm test -- checkout', ' ✓ test/checkout/totals.test.ts (9 tests) 41ms\n ✓ test/checkout/pay.test.ts (6 tests) 88ms\n ✓ test/checkout/pay-twice.test.ts (1 test) 12ms\n\n Test Files  3 passed (3)\n      Tests  16 passed (16)', { ms: 1_500 })
  const pushed = await agent.run('git push origin fix/double-charge', 'To github.com:larder/shop.git\n * [new branch]      fix/double-charge -> fix/double-charge', { ask: true })
  await agent.say(pushed
    ? 'Fixed and pushed to `fix/double-charge`.\n\n- The key now comes from the basket and its revision, so paying again for the same basket is the same payment. Changing the basket makes a new one.\n- A new test times out after the charge goes through, pays again, and checks there’s one charge.\n\nThis stops new double charges. Customers already charged twice still need refunds: shall I list them?'
    : 'I’ve left it unpushed. The fix is committed on `fix/double-charge` in this folder, with a test that pays twice after a timeout and checks there’s one charge.')
}

const POSTGRES: Question = {
  id: 'when',
  header: 'Cutover',
  question: 'Moving to Postgres 18 needs the shop to stop taking orders for a while. Which way do you want to go?',
  options: [
    { label: 'Short outage', description: 'Dump and restore on Sunday night. About 12 minutes offline, and the simplest to undo.' },
    { label: 'Logical replication', description: 'Copy while the shop runs, then switch. Seconds offline, two more days of work.' },
    { label: 'Wait', description: 'Postgres 16 has support until 2028. Note the plan and come back to it.' },
  ],
}

export type Cast = {
  servers: { server: DemoServer; name: string }[]
  /** The thread that's open to begin with */
  first: string
  /** Set the agents that are still at work going */
  start: () => void
}

/** `pace`: how many times faster than usual agents work */
export async function cast(ids: { workstation: string; mac: string }, pace = 1): Promise<Cast> {
  const now = Date.now()
  const dir = (name: string, isGitRepo = false) => ({ name, kind: 'dir' as const, isGitRepo })
  const workstation = new DemoServer({
    id: ids.workstation, name: 'workstation', workspace: '/home/sam/code', harnesses: [CLAUDE, CODEX, ANTIGRAVITY, PI], limits: limits(now), limitsHistory: limitsHistory(now), improvise, pace,
    folders: {
      '/': [dir('home')], '/home': [dir('sam')], '/home/sam': [dir('code')],
      '/home/sam/code': [dir('larder', true), dir('larder-infra', true), dir('recipes', true), dir('scratch')],
      '/home/sam/code/larder': [dir('src'), dir('test')], '/home/sam/code/larder-infra': [dir('terraform')], '/home/sam/code/recipes': [dir('content')], '/home/sam/code/scratch': [],
    },
  })
  const mac = new DemoServer({
    id: ids.mac, name: 'mac-mini', workspace: '/Users/sam/code', harnesses: [CLAUDE, CODEX], limits: [], improvise, pace,
    folders: { '/': [dir('Users')], '/Users': [dir('sam')], '/Users/sam': [dir('code')], '/Users/sam/code': [dir('larder-ios', true)], '/Users/sam/code/larder-ios': [dir('Larder'), dir('LarderTests')] },
  })
  const [shop, infra, ios] = ['/home/sam/code/larder', '/home/sam/code/larder-infra', '/Users/sam/code/larder-ios']

  /** A thread whose turns are over */
  const over = async (server: DemoServer, thread: DemoThread, asked: string, script: Script, ago: number) => {
    await server.play(thread, says(asked), script, { past: now - ago })
    return thread
  }

  // Newest last here: the list goes by when each was last written to
  await over(workstation, workstation.open({ threadId: 'retry-queue', title: 'How the retry queue works', harness: 'antigravity', model: 'gemini-4-neon', effort: 'high', cwd: shop }, now - 2 * DAY),
    'Walk me through what happens when an order email fails to send.', async (agent) => {
      await agent.read('src/queue/worker.ts', 'src/queue/backoff.ts')
      await agent.say('A failed email goes back on the queue with a delay that doubles each time, from 30 seconds up to an hour. After eight tries it moves to `dead_letters`, where nothing looks at it: that’s worth an alert.\n\n1. `worker.ts` takes the job and sends it\n2. On an error it calls `backoff(attempt)` and writes the job back\n3. On the eighth, it gives up')
    }, 2 * DAY)

  await over(workstation, workstation.open({ threadId: 'dependencies', title: 'Weekly dependency updates', harness: 'pi', model: 'gpt-6.1-terra', effort: 'medium', cwd: infra }, now - 26 * HOUR),
    'Update what’s safe to update, run the checks, and tell me what’s left.', async (agent) => {
      await agent.run('npm outdated', 'zod     4.1.0  4.3.2\nvite    8.2.0  8.3.0\nfastify 5.6.1  6.0.0', { ms: 2_000 })
      await agent.run('npm update && npm test', ' Tests  212 passed (212)', { ms: 48_000 })
      await agent.say('Two updated, one left for you. `zod` and `vite` are up to date and all 212 tests pass. `fastify` 6 drops the callback style that `src/plugins/session.ts` uses, so it wants a change of its own.')
    }, 26 * HOUR)

  await over(mac, mac.open({ threadId: 'basket-to-cart', title: 'Rename basket to cart in the iOS app', harness: 'codex', model: 'gpt-6.3-astra', effort: 'high', cwd: ios }, now - 5 * HOUR),
    'The US store calls it a cart. Rename it in the UI, but leave the API names alone.', async (agent) => {
      await agent.use('Grep', { pattern: 'Basket' }, '31 matches')
      await agent.edit('Larder/Resources/en-US.strings', '--- a/Larder/Resources/en-US.strings\n+++ b/Larder/Resources/en-US.strings\n@@ -4,3 +4,3 @@\n-"basket.title" = "Your basket";\n-"basket.empty" = "Your basket is empty";\n+"basket.title" = "Your cart";\n+"basket.empty" = "Your cart is empty";\n "basket.pay" = "Pay";\n')
      await agent.run('xcodebuild test -scheme Larder', '** TEST SUCCEEDED ** [64.2 sec]', { ms: 64_000 })
      await agent.say('Done, in the US strings only. The UK app still says basket, and no key or API name changed. The tests pass in the simulator.')
    }, 5 * HOUR)

  await over(workstation, workstation.open({ threadId: 'slow-checkout', title: 'Where checkout spends its time', harness: 'claude', model: 'claude-opus-5-6', effort: 'high', cwd: shop }, now - 70 * MINUTE),
    'Checkout feels slow. Show me where the time goes, and what a stock cache would get us.', async (agent) => {
      await agent.run('node tools/trace-report.mjs --route /checkout --last 24h', 'stock 412ms · tax 96ms · payment 318ms · email 141ms · render 58ms', { ms: 6_000 })
      await agent.read('src/checkout/stock.ts')
      await agent.show('Where checkout spends its time', breakdownPage)
      await agent.say('Checking stock takes the longest: it asks the warehouse once for every item in the basket. Drag the slider to see what caching those answers would save.\n\nThe confirmation email is the easier win. Customers wait for it to send, and they needn’t.')
    }, 70 * MINUTE)

  // Waits for an answer, for as long as the page is open
  const postgres = workstation.open({ threadId: 'postgres', title: 'Plan the move to Postgres 18', harness: 'claude', model: 'claude-opus-5-6', effort: 'high', cwd: infra }, now - 24 * MINUTE)
  const release = workstation.open({ threadId: 'ios-release', title: 'Release 4.2 on web and iOS', harness: 'claude', model: 'claude-opus-5-6', effort: 'high', cwd: shop }, now - 9 * MINUTE)
  const archive = mac.open({ threadId: 'ios-archive', title: 'Archive Larder 4.2 and upload it to TestFlight', harness: 'claude', model: 'claude-sonnet-5-6', effort: 'medium', cwd: ios }, now - 6 * MINUTE)
  const charge = workstation.open({ threadId: 'double-charge', title: 'Customers charged twice', harness: 'claude', model: 'claude-opus-5-6', effort: 'high', cwd: shop }, now)

  void workstation.play(postgres, says('We’re on Postgres 16. Plan the move to 18.'), async (agent) => {
    await agent.run('psql -c "select pg_size_pretty(pg_database_size(current_database()))"', ' 41 GB')
    await agent.read('terraform/database.tf')
    const { answers, unanswered } = await agent.ask(POSTGRES)
    const picked = answers[POSTGRES.id]?.join(', ')
    await agent.say(unanswered || !picked
      ? 'No rush. I’ve written both options up in `docs/postgres-18.md`, for when you’re ready to choose.'
      : `**${picked}** it is. I’ve written the steps up in \`docs/postgres-18.md\`, with how to go back at each one. Nothing has been changed yet.`)
  }, { past: now - 24 * MINUTE })

  void workstation.play(release, says('Release 4.2. The web app from here, and the iOS app from the Mac.'), async (agent) => {
    await agent.plan([{ text: 'Tag 4.2 and deploy the web app', status: 'done' }, { text: 'Archive and upload the iOS app on mac-mini', status: 'in_progress' }, { text: 'Write the release notes', status: 'pending' }])
    await agent.run('npm run deploy -- --tag v4.2.0', 'Deployed v4.2.0 to production in 38s', { ms: 38_000 })
    await agent.run('meshd spawn-thread --on mac-mini "Archive Larder 4.2 and upload it to TestFlight. Report the build number."', 'Started thread ios-archive on mac-mini. It reports back when it’s done.', { ms: 900 })
    agent.parentOf(archive)
    await agent.say('The web app is live on 4.2. Xcode only runs on the Mac, so I’ve started an agent on **mac-mini** to build and upload the iOS app. I’ll write the release notes once it reports back.')
  }, { past: now - 9 * MINUTE })
  // Ongoing, for as long as anyone's watching
  void mac.play(archive, says('Archive Larder 4.2 and upload it to TestFlight. Report the build number.'), async (agent) => {
    await agent.run('git fetch --tags && git checkout v4.2.0', 'HEAD is now at 9c1f2ae Larder 4.2')
    await agent.say('On 4.2. Archiving now.')
    await new Promise(() => {})
  }, { past: now - 6 * MINUTE })

  workstation.pastUsage.push(...pastTurns(now))

  let started = false
  return {
    servers: [{ server: workstation, name: 'workstation' }, { server: mac, name: 'mac-mini' }],
    first: charge.meta.id,
    start: () => {
      if (started) return
      started = true
      void workstation.play(charge, says('Some customers are charged twice when checkout times out and they press Pay again. Find out why and fix it.'), doubleCharge)
    },
  }
}

/** A month of work, for the Usage page. The same every time */
function pastTurns(now: number): TurnUsage[] {
  let seed = 7
  const random = () => (seed = (seed * 16_807) % 2_147_483_647) / 2_147_483_647
  const titles = ['Checkout copy', 'Flaky search test', 'Stock import', 'Refund emails', 'Gift cards', 'Tidy the admin']
  const agents = [['claude', 'claude-opus-5-6'], ['claude', 'claude-opus-5-6'], ['codex', 'gpt-6.3-astra'], ['claude', 'claude-sonnet-5-6'], ['pi', 'gpt-6.1-terra'], ['antigravity', 'gemini-4-neon']] as const
  return Array.from({ length: 30 }, (_, day) => 30 - day).flatMap((day) => {
    const weekend = [0, 6].includes(new Date(now - day * DAY).getDay())
    return Array.from({ length: Math.round((weekend ? 2 : 9) * (0.6 + random())) }, (_, turn): TurnUsage => {
      const [id, modelId] = agents[Math.floor(random() * agents.length)]!
      const outputTokens = Math.round(1_500 + random() * 14_000)
      const inputTokens = Math.round(6_000 + random() * 30_000)
      const cacheReadTokens = Math.round(200_000 + random() * 1_400_000)
      // Codex and Antigravity count the cache within input
      const within = id === 'codex' || id === 'antigravity' ? cacheReadTokens + inputTokens : 0
      const usage = { inputTokens: inputTokens + within, outputTokens, cacheReadTokens, cacheWriteTokens: inputTokens, costUsd: inputTokens * 5e-6 + outputTokens * 25e-6 + cacheReadTokens * 5e-7 }
      return {
        threadId: `past-${day}-${turn % 4}`, turnId: `past-${day}-${turn}`, title: titles[Math.floor(random() * titles.length)]!, harness: id, model: modelId,
        at: now - day * DAY + turn * 40 * MINUTE, durationMs: Math.round((1 + random() * 11) * MINUTE), status: 'completed', tools: Math.round(4 + random() * 30),
        usage: { ...usage, models: { [modelId]: usage } },
      }
    })
  })
}
