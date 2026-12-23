<!--
 What was used each day, by model: a bar per day, stacked by the colour each model has.
  - Cost, or tokens when nothing was priced
  - Hover, touch or arrow keys: the day's models with what each came to, and the day as a whole
  - The same as a table for screen readers
 The legend, with the period's totals, is the page's (see UsageMetrics).
-->
<template>
  <div ref="box" class="relative h-52">
    <svg
      v-if="width"
      :width="width"
      :height="HEIGHT"
      class="block touch-pan-y overflow-visible rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
      role="img"
      tabindex="0"
      :aria-label="`${byCost ? 'Cost' : 'Tokens'} per day by model, ${days.length} days`"
      @pointerleave="hover = null"
      @keydown.left.prevent="step(-1)"
      @keydown.right.prevent="step(1)"
      @blur="hover = null"
    >
      <g v-for="amount in scale.ticks" :key="amount">
        <line :x1="left" :x2="width" :y1="y(amount)" :y2="y(amount)" class="stroke-border" />
        <text :x="left - 8" :y="y(amount) + 4" text-anchor="end" class="fill-muted-foreground text-[11px] tabular-nums">{{ axisLabel(amount) }}</text>
      </g>
      <g v-for="(bar, index) in bars" :key="days[index]!.day" :class="cn('transition-opacity', hover !== null && hover !== index && 'opacity-45')">
        <path v-for="part in bar" :key="part.key" :d="part.path" :fill="part.color" />
      </g>
      <!-- Hit targets: the whole column, bigger than the bar -->
      <rect v-for="(day, index) in days" :key="day.day" :x="left + slot * index" :y="0" :width="slot" :height="HEIGHT" fill="transparent" @pointerenter="hover = index" @pointerdown="hover = index" />
      <text v-for="tick in dates" :key="tick.index" :x="middle(tick.index)" :y="HEIGHT - 4" text-anchor="middle" class="fill-muted-foreground text-[11px] tabular-nums">{{ tick.label }}</text>
    </svg>

    <div
      v-if="hovered"
      class="pointer-events-none absolute top-0 z-10 flex w-56 flex-col gap-1.5 rounded-lg border bg-popover px-3 py-2 text-xs shadow-md"
      :style="{ left: tooltipLeft }"
    >
      <span class="flex justify-between gap-3">
        <span class="font-medium">{{ date(hovered.day, { weekday: 'short', month: 'short', day: 'numeric' }) }}</span>
        <span class="font-semibold tabular-nums">{{ format(value(hovered)) }}</span>
      </span>
      <span v-if="!hoveredParts.length" class="text-muted-foreground">Nothing used</span>
      <span v-for="part in hoveredParts" :key="part.key" class="flex items-center gap-2">
        <span class="h-0.5 w-2.5 shrink-0 rounded-full" :style="{ background: part.color }" />
        <span class="min-w-0 truncate text-muted-foreground">{{ part.label }}</span>
        <span class="ml-auto font-medium tabular-nums">{{ format(part.amount) }}</span>
      </span>
      <span v-if="hovered.turns" class="border-t pt-1.5 text-muted-foreground">{{ hovered.turns }} {{ hovered.turns === 1 ? 'turn' : 'turns' }} · {{ formatDuration(hovered.durationMs) }} working</span>
    </div>

    <table class="sr-only">
      <caption>{{ byCost ? 'Cost' : 'Tokens' }} per day by model</caption>
      <thead><tr><th>Day</th><th>All</th><th v-for="entry in series" :key="entry.key">{{ entry.label }}</th></tr></thead>
      <tbody>
        <tr v-for="day in days" :key="day.day">
          <th>{{ date(day.day, { month: 'short', day: 'numeric' }) }}</th>
          <td>{{ format(value(day)) }}</td>
          <td v-for="entry in series" :key="entry.key">{{ format(amountOf(day, entry)) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'

import { useElementWidth } from '@/lib/element-width'
import { formatDuration } from '@/lib/format'
import { allTokens, formatCost, formatTokens, niceScale, type Day, type ModelSeries, type Totals } from '@/lib/usage'
import { cn } from '@/lib/utils'

const props = defineProps<{
  days: Day[]
  /** From the bottom of the stack up */
  series: ModelSeries[]
  /** Cost, rather than tokens */
  byCost: boolean
}>()

const HEIGHT = 208
const TOP = 10
const BASE = HEIGHT - 24
const BAR_MOST = 24
/** Between a stack's parts, in the card's colour */
const GAP = 2

const box = ref<HTMLElement | null>(null)
const width = useElementWidth(box)

const value = (totals: Totals) => (props.byCost ? totals.costUsd : allTokens(totals))
const format = (amount: number) => (props.byCost ? formatCost(amount) : formatTokens(amount))
const amountOf = (day: Day, { models }: ModelSeries) => models.reduce((sum, model) => sum + (day.models.has(model) ? value(day.models.get(model)!) : 0), 0)
const axisLabel = (amount: number) => (props.byCost ? `$${amount.toLocaleString(undefined, { maximumFractionDigits: 2 })}` : formatTokens(amount))

const scale = computed(() => niceScale(Math.max(...props.days.map(value), 0)))
/** Room for the axis' longest label */
const left = computed(() => Math.max(...scale.value.ticks.map((amount) => axisLabel(amount).length)) * 6.5 + 12)
const slot = computed(() => (width.value - left.value) / Math.max(1, props.days.length))
const middle = (index: number) => left.value + slot.value * (index + 0.5)
const y = (amount: number) => BASE - ((BASE - TOP) * amount) / scale.value.max

/** Each day's stack. The top of it is rounded, and it stands square on the baseline */
const bars = computed(() => {
  const thick = Math.max(1, Math.min(BAR_MOST, slot.value - Math.min(4, slot.value * 0.3)))
  return props.days.map((day, index) => {
    const parts = props.series.map((entry) => ({ ...entry, amount: amountOf(day, entry) })).filter(({ amount }) => amount > 0)
    let sum = 0
    return parts.map((part, order) => {
      const foot = y(sum) - (order ? GAP : 0)
      const last = order === parts.length - 1
      // Never so thin it can't be seen, nor upside down for the gap
      const head = Math.min(foot - 1, y((sum += part.amount)))
      const [x0, x1] = [middle(index) - thick / 2, middle(index) + thick / 2]
      const r = last ? Math.min(4, thick / 2, foot - head) : 0
      return { ...part, path: `M${x0},${foot} V${head + r} Q${x0},${head} ${x0 + r},${head} H${x1 - r} Q${x1},${head} ${x1},${head + r} V${foot} Z` }
    })
  })
})

const date = (day: number, options: Intl.DateTimeFormatOptions) => new Date(day).toLocaleDateString(undefined, options)
/** Dates along the bottom, counted back from today, as many as fit */
const dates = computed(() => {
  const count = props.days.length
  const every = Math.max(1, Math.ceil(56 / slot.value))
  return props.days.flatMap((day, index) => ((count - 1 - index) % every === 0 && middle(index) > left.value + 12
    ? [{ index, label: date(day.day, count <= 7 && slot.value < 70 ? { weekday: 'short' } : { month: 'short', day: 'numeric' }) }]
    : []))
})

const hover = ref<number | null>(null)
const step = (by: number) => {
  hover.value = Math.min(props.days.length - 1, Math.max(0, (hover.value ?? props.days.length) + by))
}
const hovered = computed(() => (hover.value === null ? null : props.days[hover.value] ?? null))
const hoveredParts = computed(() => (hovered.value
  ? props.series.map((entry) => ({ ...entry, amount: amountOf(hovered.value!, entry) })).filter(({ amount }) => amount > 0).sort((a, b) => b.amount - a.amount)
  : []))
/** Beside the bar rather than over it, on the side there's room */
const TOOLTIP = 224
const tooltipLeft = computed(() => {
  const at = middle(hover.value ?? 0)
  const beside = at + slot.value / 2 + 8
  return `${beside + TOOLTIP <= width.value ? beside : Math.max(0, at - slot.value / 2 - 8 - TOOLTIP)}px`
})
</script>
