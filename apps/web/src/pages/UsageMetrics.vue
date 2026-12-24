<!--
 Usage, pushed over the chat: what your agents used, as your servers recorded it.
  - Plan limits: how much of each subscription's 5-hour and weekly windows is left, how the window
    filled up, and where it's heading (see PlanLimits)
  - Spending, for a period (7 days, 30 days, everything): what it cost, the tokens behind that by kind
    (fresh input, cache reads and writes, output), a bar per day split by model, and each model's part
  - A breakdown by model, server, or the threads that used the most
 Each server keeps what the turns of its threads used, deleted threads' too, so every device shows
 the same (see UsageStats); one from before that, or that hasn't answered yet, counts what this device
 has seen of its threads. Servers send it as each turn ends, whichever page is open; those from before
 they did are asked on opening and every few seconds while open. Cost is what the
 harness reported: Claude and pi price their turns; Codex reports tokens only, so its node prices them
 at OpenAI's API list prices (nodes from before that don't, and leave them unpriced).
-->
<template>
  <PageShell title="Usage" wide>
    <PlanLimits />

    <section class="flex flex-col gap-2.5">
      <div class="flex flex-wrap items-center justify-between gap-3 px-1">
        <h2 class="text-sm font-semibold">Spending</h2>
        <SegmentedControl v-model="period" :options="periods" label="Period" />
      </div>

      <div v-if="!records.length" class="flex flex-col items-center gap-3 rounded-xl border bg-card px-6 py-16 text-center">
        <span class="grid size-12 place-items-center rounded-2xl bg-brand-soft text-brand">
          <RiBarChartBoxLine size="24" />
        </span>
        <h3 class="text-base font-semibold">Nothing used {{ period === 'all' ? 'yet' : 'in this period' }}</h3>
        <p class="max-w-sm text-sm text-muted-foreground">Once your agents finish turns, this shows their tokens, cost and time per day, model, server and thread.</p>
      </div>

      <div v-else class="@container flex flex-col gap-5 rounded-xl border bg-card p-4 sm:p-5">
        <div class="flex flex-col gap-x-10 gap-y-4 @2xl:flex-row @2xl:items-end">
          <div class="flex flex-col gap-1">
            <span class="text-4xl font-semibold tracking-tight @md:text-5xl">{{ byCost ? formatCost(sum.costUsd) : formatTokens(allTokens(sum)) }}</span>
            <span class="text-xs text-muted-foreground">{{ headline }}</span>
          </div>
          <dl class="grid flex-1 grid-cols-2 gap-x-6 gap-y-3 @md:grid-cols-4">
            <div v-for="kind in kinds" :key="kind.label" class="flex flex-col gap-0.5" :title="kind.title">
              <dt class="text-xs text-muted-foreground">{{ kind.label }}</dt>
              <dd class="text-lg font-semibold tracking-tight">{{ formatTokens(kind.tokens) }}</dd>
            </div>
          </dl>
        </div>

        <DailyChart :days="days" :series="series" :by-cost="byCost" />

        <!-- What the colours are, with what each came to -->
        <ul class="flex flex-wrap gap-x-5 gap-y-2 text-xs" aria-label="Models">
          <li v-for="entry in legend" :key="entry.key" class="flex items-center gap-1.5">
            <span class="size-2.5 shrink-0 rounded-[3px]" :style="{ background: entry.color }" aria-hidden="true" />
            <span class="text-muted-foreground">{{ entry.label }}</span>
            <span class="font-medium tabular-nums">{{ byCost && !entry.pricedTurns ? 'unpriced' : byCost ? formatCost(entry.costUsd) : formatTokens(allTokens(entry)) }}</span>
          </li>
        </ul>
      </div>
    </section>

    <section v-if="records.length" class="flex flex-col gap-2.5">
      <div class="flex flex-wrap items-center justify-between gap-3 px-1">
        <h2 class="text-sm font-semibold">Breakdown</h2>
        <SegmentedControl v-model="by" :options="groupings" label="Break down by" />
      </div>
      <div class="overflow-x-auto rounded-xl border bg-card">
        <table class="w-full text-sm whitespace-nowrap">
          <thead>
            <tr class="border-b text-right text-xs text-muted-foreground">
              <th class="sticky left-0 bg-card px-4 py-2.5 text-left font-medium">{{ table.column }}</th>
              <th class="px-3 py-2.5 font-medium">Cost</th>
              <th v-for="kind in kinds" :key="kind.label" class="px-3 py-2.5 font-medium" :title="kind.title">{{ kind.label }}</th>
              <th class="px-3 py-2.5 font-medium">Turns</th>
              <th class="py-2.5 pr-4 pl-3 font-medium">Working</th>
            </tr>
          </thead>
          <tbody class="divide-y">
            <tr v-for="group in table.rows" :key="group.key" class="group text-right tabular-nums">
              <td class="sticky left-0 max-w-40 bg-card px-4 py-2.5 text-left sm:max-w-64">
                <span class="flex items-center gap-2">
                  <span v-if="by === 'model'" class="size-2.5 shrink-0 rounded-[3px]" :style="{ background: colorOf(group.key) }" aria-hidden="true" />
                  <button v-if="by === 'thread' && app.threads.get(group.key)" type="button" class="truncate underline-offset-2 hover:underline" :title="group.label" @click="openThread(group.key)">{{ group.label }}</button>
                  <span v-else class="truncate" :title="group.label">{{ group.label }}</span>
                </span>
              </td>
              <td class="px-3 py-2.5 font-medium">{{ group.pricedTurns ? formatCost(group.costUsd) : '–' }}</td>
              <td v-for="kind in kinds" :key="kind.label" class="px-3 py-2.5 text-muted-foreground">{{ formatTokens(group[kind.key]) }}</td>
              <td class="px-3 py-2.5 text-muted-foreground">{{ group.turns || '–' }}</td>
              <td class="py-2.5 pr-4 pl-3 text-muted-foreground">{{ group.durationMs ? formatDuration(group.durationMs) : '–' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="px-1 text-xs text-muted-foreground">
        {{ source }} Cost is as the harness reported it, or for Codex, worked out from OpenAI’s API prices; on a subscription, it’s what the same use would cost on the API. A turn counts for the model that did most of it.
      </p>
    </section>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RiBarChartBoxLine } from '@remixicon/vue'

import { formatDuration } from '@/lib/format'
import { allTokens, byDay, formatCost, formatTokens, groupBy, groupByModel, modelColors, modelName, modelSeries, startOfDay, totals } from '@/lib/usage'
import { useAppService } from '@/services/app'
import { HARNESS_NAMES } from '@/services/composer'

import PageShell from '@/components/layout/PageShell.vue'
import DailyChart from '@/components/usage/DailyChart.vue'
import PlanLimits from '@/components/usage/PlanLimits.vue'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'

const app = useAppService()

const periods = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: 'all', label: 'All' },
]
const period = ref('30')

const all = computed(() => app.usage.records.value)

/** Where the numbers come from, naming any server only this device's count stands in for */
const source = computed(() => {
  const missing = app.usage.fromDevice.value.map((server) => server.name)
  if (!missing.length) return 'As your servers recorded it.'
  if (missing.length === app.servers.workspaces.value.length) return 'From the turns this device has seen.'
  return `As your servers recorded it; for ${missing.join(', ')}, from the turns this device has seen.`
})

/** For servers that don't send it themselves. They have it at hand, and say only what's new */
const REFRESH_MS = 10_000
let refresher: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void app.usage.refresh()
  refresher = setInterval(() => void app.usage.refresh(), REFRESH_MS)
})
onBeforeUnmount(() => clearInterval(refresher))
// A server that connects while the page is open is asked straight away
watch(() => app.usage.asking.value.map((server) => server.id).join(), (ids, previous) => {
  if (ids && ids !== previous) void app.usage.refresh()
})

const from = computed(() => {
  if (period.value === 'all') return startOfDay(all.value[0]?.at ?? Date.now())
  const date = new Date()
  date.setDate(date.getDate() - (Number(period.value) - 1))
  return startOfDay(date.getTime())
})
const records = computed(() => all.value.filter((record) => record.at >= from.value))
const sum = computed(() => totals(records.value))
const days = computed(() => byDay(records.value, from.value, Date.now()))
/** Cost when anything was priced, else tokens */
const byCost = computed(() => sum.value.pricedTurns > 0)

const headline = computed(() => {
  const { turns, pricedTurns, durationMs, failed } = sum.value
  const unpriced = turns - pricedTurns
  return [
    byCost.value ? '' : 'tokens',
    `${turns.toLocaleString()} ${turns === 1 ? 'turn' : 'turns'}`,
    `${formatDuration(durationMs)} working`,
    failed ? `${failed} failed` : '',
    byCost.value && unpriced > 0 ? `${unpriced} unpriced` : '',
  ].filter(Boolean).join(' · ')
})

/** The tokens behind a cost. Each kind has its own price, reading the cache by far the lowest */
const KINDS = [
  { key: 'inputTokens', label: 'Input', title: 'Input at full price: not from the prompt cache, nor written to it' },
  { key: 'cacheReadTokens', label: 'Cache reads', title: 'Input read from the prompt cache, at a fraction of the price' },
  { key: 'cacheWriteTokens', label: 'Cache writes', title: 'Input written to the prompt cache, for later requests to read' },
  { key: 'outputTokens', label: 'Output', title: 'What the model wrote, its thinking included' },
] as const
const kinds = computed(() => KINDS.map((kind) => ({ ...kind, tokens: sum.value[kind.key] })))

// Models: their names, and the colour each keeps whatever the period
const names = computed(() => new Map(app.servers.servers.value
  .flatMap((server) => server.info?.harnesses ?? []).flatMap((harness) => harness.models).map((model) => [model.id, model.label])))
const labelOf = (key: string) => {
  const harness = /^(.+):default$/.exec(key)?.[1]
  if (harness) return `${HARNESS_NAMES[harness as keyof typeof HARNESS_NAMES] ?? 'Unknown'} (default model)`
  return names.value.get(key) ?? modelName(key)
}
const colors = computed(() => modelColors(all.value))
const byModel = computed(() => groupByModel(records.value, labelOf))
const series = computed(() => modelSeries(byModel.value, colors.value))
const colorOf = (key: string) => series.value.find(({ models }) => models.includes(key))?.color
const legend = computed(() => [...series.value].sort((a, b) => b.costUsd - a.costUsd || allTokens(b) - allTokens(a)))

const by = ref<'model' | 'server' | 'thread'>('model')
const groupings = [
  { value: 'model' as const, label: 'Model' },
  { value: 'server' as const, label: 'Server' },
  { value: 'thread' as const, label: 'Thread' },
]
const THREADS_MOST = 15
const table = computed(() => {
  if (by.value === 'model') return { column: 'Model', rows: byModel.value }
  if (by.value === 'server') return { column: 'Server', rows: groupBy(records.value, (record) => ({ key: record.serverId, label: app.servers.get(record.serverId)?.name ?? 'A removed server' })) }
  return {
    column: 'Threads that used the most',
    rows: groupBy(records.value, (record) => ({ key: record.threadId, label: app.threads.get(record.threadId)?.name || record.title || 'Untitled' })).slice(0, THREADS_MOST),
  }
})

// Only threads that are still there: a deleted one's usage is counted, but there's nothing to open
const openThread = (threadId: string) => {
  app.threads.select(threadId)
  app.navigation.back()
}
</script>
