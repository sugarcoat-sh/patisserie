<!--
 Usage, pushed over the chat: what your agents used, as your servers recorded it.
  - Plan limits: how much of each subscription's 5-hour and weekly windows is left, paced (see PlanLimits)
  - A period (7 days, 30 days, everything)
  - Headline numbers: cost, tokens in and out, turns, time spent working
  - Per day: one bar per day (cost, or tokens when nothing was priced), hover for the day's numbers
  - By model, by server, and the threads that used the most
 Each server keeps what the turns of its threads used, deleted threads' too, so every device shows
 the same (see UsageStats); one from before that, or that hasn't answered yet, counts what this device
 has seen of its threads. Asked for on opening and every minute while open. Cost is what the harness
 reported: Claude and pi price their turns; Codex reports tokens only, so its node prices them at
 OpenAI's API list prices (nodes from before that don't, and leave them unpriced).
-->
<template>
  <PageShell title="Usage">
    <PlanLimits />

    <div class="flex flex-wrap items-center gap-3">
      <SegmentedControl v-model="period" :options="periods" label="Period" />
      <p class="text-xs text-muted-foreground">{{ source }}</p>
    </div>

    <div v-if="!records.length" class="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <span class="grid size-12 place-items-center rounded-2xl bg-brand-soft text-brand">
        <RiBarChartBoxLine size="24" />
      </span>
      <h2 class="text-base font-semibold">Nothing used {{ period === 'all' ? 'yet' : 'in this period' }}</h2>
      <p class="max-w-sm text-sm text-muted-foreground">Once your agents finish turns, this shows their tokens, cost and time per day, model, server and thread.</p>
    </div>

    <template v-else>
      <!-- Headline numbers -->
      <dl class="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <div v-for="tile in tiles" :key="tile.label" class="flex flex-col gap-1 rounded-xl border bg-card px-4 py-3">
          <dt class="text-xs text-muted-foreground">{{ tile.label }}</dt>
          <dd class="text-2xl font-semibold tracking-tight tabular-nums">{{ tile.value }}</dd>
          <dd class="text-xs text-muted-foreground">{{ tile.note }}</dd>
        </div>
      </dl>

      <!-- Per day -->
      <section class="flex flex-col gap-2.5">
        <h2 class="px-1 text-sm font-semibold">{{ byCost ? 'Cost per day' : 'Tokens per day' }}</h2>
        <div class="relative rounded-xl border bg-card p-4">
          <svg
            ref="chart"
            :viewBox="`0 0 ${WIDTH} ${HEIGHT}`"
            class="h-44 w-full overflow-visible"
            role="img"
            :aria-label="`${byCost ? 'Cost' : 'Tokens'} per day, ${days.length} days`"
            @pointerleave="hover = null"
          >
            <!-- Recessive grid: the top value and zero -->
            <line :x1="0" :x2="WIDTH" :y1="PLOT_TOP" :y2="PLOT_TOP" class="stroke-border" stroke-dasharray="2 4" />
            <line :x1="0" :x2="WIDTH" :y1="BASE" :y2="BASE" class="stroke-border" />
            <text :x="0" :y="PLOT_TOP - 6" class="fill-muted-foreground text-[11px]">{{ format(max) }}</text>
            <g v-for="(day, index) in days" :key="day.day">
              <path v-if="value(day) > 0" :d="bar(index, value(day))" :class="hover === index ? 'fill-brand' : 'fill-brand/75'" />
              <!-- Hit target: the whole column, bigger than the bar -->
              <rect :x="slot * index" :y="0" :width="slot" :height="HEIGHT" fill="transparent" @pointerenter="hover = index" @pointerdown="hover = index" />
            </g>
            <text v-for="tick in ticks" :key="tick.index" :x="slot * tick.index + slot / 2" :y="HEIGHT - 2" text-anchor="middle" class="fill-muted-foreground text-[11px]">{{ tick.label }}</text>
          </svg>
          <div
            v-if="hovered"
            class="pointer-events-none absolute top-2 z-10 flex flex-col gap-0.5 rounded-lg border bg-popover px-3 py-2 text-xs shadow-md"
            :style="{ left: tooltipLeft }"
          >
            <span class="font-medium">{{ new Date(hovered.day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }) }}</span>
            <span class="text-muted-foreground">{{ formatCost(hovered.costUsd) }} · {{ formatTokens(hovered.inputTokens) }} in · {{ formatTokens(hovered.outputTokens) }} out</span>
            <span class="text-muted-foreground">{{ hovered.turns }} {{ hovered.turns === 1 ? 'turn' : 'turns' }} · {{ formatDuration(hovered.durationMs) }} working</span>
          </div>
        </div>
      </section>

      <!-- Breakdowns -->
      <section v-for="table in tables" :key="table.title" class="flex flex-col gap-2.5">
        <h2 class="px-1 text-sm font-semibold">{{ table.title }}</h2>
        <div class="overflow-x-auto rounded-xl border bg-card">
          <table class="w-full text-sm">
            <thead>
              <tr class="border-b text-left text-xs text-muted-foreground">
                <th class="px-4 py-2 font-medium">{{ table.column }}</th>
                <th class="px-3 py-2 text-right font-medium">Cost</th>
                <th class="px-3 py-2 text-right font-medium">In</th>
                <th class="px-3 py-2 text-right font-medium">Out</th>
                <th class="hidden px-3 py-2 text-right font-medium sm:table-cell">Turns</th>
                <th class="hidden px-4 py-2 text-right font-medium sm:table-cell">Working</th>
              </tr>
            </thead>
            <tbody class="divide-y">
              <tr v-for="group in table.rows" :key="group.key" :class="table.open && 'cursor-pointer hover:bg-accent/40'" @click="table.open?.(group.key)">
                <td class="max-w-56 truncate px-4 py-2" :title="group.label">{{ group.label }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ group.pricedTurns ? formatCost(group.costUsd) : '–' }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatTokens(group.inputTokens + group.cacheReadTokens + group.cacheWriteTokens) }}</td>
                <td class="px-3 py-2 text-right tabular-nums">{{ formatTokens(group.outputTokens) }}</td>
                <td class="hidden px-3 py-2 text-right tabular-nums sm:table-cell">{{ group.turns }}</td>
                <td class="hidden px-4 py-2 text-right tabular-nums sm:table-cell">{{ formatDuration(group.durationMs) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <p class="px-1 text-xs text-muted-foreground">
        Input includes prompt-cache reads and writes. Cost is as the harness reported it, except Codex's, which is worked out from OpenAI's API prices for its model. Turns nothing priced show “–”.
      </p>
    </template>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { RiBarChartBoxLine } from '@remixicon/vue'

import { formatDuration } from '@/lib/format'
import { byDay, formatCost, formatTokens, groupBy, startOfDay, totals, type Day } from '@/lib/usage'
import { useAppService } from '@/services/app'
import { HARNESS_NAMES } from '@/services/composer'

import PageShell from '@/components/layout/PageShell.vue'
import PlanLimits from '@/components/usage/PlanLimits.vue'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'

const app = useAppService()

const periods = [
  { value: '7', label: '7 days' },
  { value: '30', label: '30 days' },
  { value: 'all', label: 'All' },
]
const period = ref('30')

const DAY_MS = 24 * 60 * 60 * 1000
const all = computed(() => app.usage.records.value)

/** Where the numbers come from, naming any server only this device's count stands in for */
const source = computed(() => {
  const missing = app.usage.fromDevice.value.map((server) => server.name)
  if (!missing.length) return 'As your servers recorded it.'
  if (missing.length === app.servers.workspaces.value.length) return 'From the turns this device has seen.'
  return `As your servers recorded it; for ${missing.join(', ')}, from the turns this device has seen.`
})

const REFRESH_MS = 60_000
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
  if (period.value !== 'all') return startOfDay(Date.now() - (Number(period.value) - 1) * DAY_MS)
  return startOfDay(all.value[0]?.at ?? Date.now())
})
const records = computed(() => all.value.filter((record) => record.at >= from.value))
const sum = computed(() => totals(records.value))

const tiles = computed(() => [
  { label: 'Cost', value: formatCost(sum.value.costUsd), note: sum.value.pricedTurns < sum.value.turns ? `${sum.value.turns - sum.value.pricedTurns} turns unpriced` : 'as reported' },
  { label: 'Tokens in', value: formatTokens(sum.value.inputTokens + sum.value.cacheReadTokens + sum.value.cacheWriteTokens), note: sum.value.cacheReadTokens ? `${formatTokens(sum.value.cacheReadTokens)} from cache` : 'prompt and context' },
  { label: 'Tokens out', value: formatTokens(sum.value.outputTokens), note: `${sum.value.tools} tool calls` },
  { label: 'Turns', value: String(sum.value.turns), note: `${formatDuration(sum.value.durationMs)} working${sum.value.failed ? ` · ${sum.value.failed} failed` : ''}` },
])

// The chart: one series, so the brand colour and no legend; the title names it
const WIDTH = 600
const HEIGHT = 176
const PLOT_TOP = 18
const BASE = HEIGHT - 20
const days = computed(() => byDay(records.value, from.value, Date.now()))
/** Cost when anything was priced, else tokens */
const byCost = computed(() => sum.value.pricedTurns > 0)
const value = (day: Day) => (byCost.value ? day.costUsd : day.inputTokens + day.outputTokens + day.cacheReadTokens + day.cacheWriteTokens)
const format = (amount: number) => (byCost.value ? formatCost(amount) : formatTokens(amount))
const max = computed(() => Math.max(...days.value.map(value), byCost.value ? 0.01 : 1))
const slot = computed(() => WIDTH / Math.max(1, days.value.length))

/** A bar rising from the baseline, its top corners rounded (4px, less for thin bars) */
function bar(index: number, amount: number): string {
  const gap = Math.min(2, slot.value * 0.2)
  const width = Math.max(1, slot.value - gap * 2)
  const x = slot.value * index + gap
  const height = Math.max(2, ((BASE - PLOT_TOP) * amount) / max.value)
  const y = BASE - height
  const r = Math.min(4, width / 2, height)
  return `M${x},${BASE} V${y + r} Q${x},${y} ${x + r},${y} H${x + width - r} Q${x + width},${y} ${x + width},${y + r} V${BASE} Z`
}

/** A few dates along the bottom: first, last, and evenly between */
const ticks = computed(() => {
  const count = days.value.length
  const every = Math.max(1, Math.ceil(count / 6))
  return days.value.flatMap((day, index) => (index % every === 0 || index === count - 1) && !(index !== count - 1 && count - 1 - index < every / 2)
    ? [{ index, label: new Date(day.day).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) }]
    : [])
})

const hover = ref<number | null>(null)
const hovered = computed(() => (hover.value === null ? null : days.value[hover.value] ?? null))
const tooltipLeft = computed(() => {
  if (hover.value === null) return '0'
  const fraction = (slot.value * (hover.value + 0.5)) / WIDTH
  return `clamp(0.5rem, calc(${fraction * 100}% - 6rem), calc(100% - 12.5rem))`
})

const openThread = (threadId: string) => {
  // A deleted thread's usage is still counted, but there's nothing to open
  if (!app.threads.get(threadId)) return
  app.threads.select(threadId)
  app.navigation.back()
}

const tables = computed(() => [
  {
    title: 'By model',
    column: 'Model',
    rows: groupBy(records.value, (record) => {
      const model = app.servers.servers.value.flatMap((server) => server.info?.harnesses ?? []).flatMap((harness) => harness.models).find((entry) => entry.id === record.model)
      const harness = record.harness ? HARNESS_NAMES[record.harness as keyof typeof HARNESS_NAMES] ?? record.harness : 'Unknown'
      return { key: `${record.harness}:${record.model}`, label: model?.label ?? (record.model ? `${record.model}` : `${harness} (default model)`) }
    }),
  },
  {
    title: 'By server',
    column: 'Server',
    rows: groupBy(records.value, (record) => ({ key: record.serverId, label: app.servers.get(record.serverId)?.name ?? 'A removed server' })),
  },
  {
    title: 'Threads that used the most',
    column: 'Thread',
    rows: groupBy(records.value, (record) => ({ key: record.threadId, label: app.threads.get(record.threadId)?.name || record.title || 'Untitled' })).slice(0, 10),
    open: openThread,
  },
])
</script>
