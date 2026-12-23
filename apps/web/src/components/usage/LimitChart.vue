<!--
 How one of a plan's windows filled up, and where it's heading.
  - A line of how much was used, from when the window began (as far back as the servers saw) to now
  - Dashed from now on: the forecast, at the rate of the last hour (the last day, for the weekly
    window), to where it is when the window starts over, or to when it's all used
  - Over it, in words: when it runs out or how much will be used, and the rate that's from
  - Hover, touch or arrow keys: how much was used, or will be, at a moment
-->
<template>
  <div class="flex min-w-0 flex-col gap-2">
    <p class="flex items-start gap-1.5 text-sm">
      <RiAlertLine v-if="ahead?.runsOutAt" size="16" class="mt-0.5 shrink-0 text-status-attention" aria-hidden="true" />
      <span>
        <span class="font-medium">{{ outlook.title }}</span>
        <span class="text-muted-foreground">{{ ' ' }}{{ outlook.note }}</span>
      </span>
    </p>

    <div ref="box" class="relative h-40">
      <svg
        v-if="width"
        :width="width"
        :height="HEIGHT"
        class="block touch-pan-y overflow-visible rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
        role="img"
        tabindex="0"
        :aria-label="`${windowName(window)} limit used over time. ${outlook.title} ${outlook.note}`"
        @pointermove="point"
        @pointerdown="point"
        @pointerleave="at = null"
        @keydown.left.prevent="step(-1)"
        @keydown.right.prevent="step(1)"
        @blur="at = null"
      >
        <g v-for="percent in [0, 50, 100]" :key="percent">
          <line :x1="LEFT" :x2="width" :y1="y(percent)" :y2="y(percent)" class="stroke-border" />
          <text :x="LEFT - 8" :y="y(percent) + 4" text-anchor="end" class="fill-muted-foreground text-[11px] tabular-nums">{{ percent }}%</text>
        </g>
        <text v-for="tick in ticks" :key="tick.at" :x="x(tick.at)" :y="HEIGHT - 4" text-anchor="middle" class="fill-muted-foreground text-[11px] tabular-nums">{{ tick.label }}</text>

        <path v-if="samples.length > 1" :d="area" class="fill-brand/10" />
        <path v-if="ahead" :d="dashed" class="fill-none stroke-brand" stroke-width="2" stroke-dasharray="2 5" stroke-linecap="round" />
        <path v-if="samples.length > 1" :d="line" class="fill-none stroke-brand" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" />

        <template v-if="ahead && end">
          <circle :cx="x(end.at)" :cy="y(end.used)" r="3.5" class="fill-card stroke-brand" stroke-width="2" />
          <text v-if="at === null" :x="endLabelAt.x" :y="endLabelAt.y" :text-anchor="endLabelAt.anchor" class="fill-foreground text-[11px] font-medium tabular-nums">{{ endLabel }}</text>
        </template>
        <circle :cx="x(nowIn)" :cy="y(window.usedPercent)" r="4.5" class="fill-brand stroke-card" stroke-width="2" />

        <g v-if="read">
          <line :x1="x(read.at)" :x2="x(read.at)" :y1="TOP" :y2="BASE" class="stroke-muted-foreground/50" />
          <circle v-if="read.used !== undefined" :cx="x(read.at)" :cy="y(read.used)" r="4.5" class="fill-brand stroke-card" stroke-width="2" />
        </g>
      </svg>
      <div
        v-if="read"
        class="pointer-events-none absolute top-0 z-10 flex -translate-x-1/2 flex-col rounded-lg border bg-popover px-2.5 py-1.5 text-xs whitespace-nowrap shadow-md"
        :style="{ left: `clamp(4rem, ${x(read.at)}px, calc(100% - 4rem))` }"
      >
        <span class="font-semibold">{{ read.used === undefined ? 'Not seen' : `${Math.round(read.used)}% ${read.at > nowIn ? 'by then' : 'used'}` }}</span>
        <span class="text-muted-foreground">{{ moment(read.at) }}</span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import type { LimitWindow } from '@patisserie/core'
import { RiAlertLine } from '@remixicon/vue'

import { useElementWidth } from '@/lib/element-width'
import { forecast, formatSpan, usedAt, windowName, type Sample } from '@/lib/plan-limits'

const props = defineProps<{ window: LimitWindow; samples: Sample[]; now: number }>()

const HEIGHT = 160
const TOP = 10
const BASE = HEIGHT - 24
const LEFT = 38
const RIGHT = 6
const HOUR_MS = 60 * 60_000

const box = ref<HTMLElement | null>(null)
const width = useElementWidth(box)

const long = computed(() => props.window.windowMinutes > 24 * 60)
const spanMs = computed(() => props.window.windowMinutes * 60_000)
/** The window as a whole; one that hasn't begun ends as long from now as it lasts */
const until = computed(() => props.window.resetsAt ?? props.now + spanMs.value)
const from = computed(() => until.value - spanMs.value)
const nowIn = computed(() => Math.min(until.value, Math.max(from.value, props.now)))

const x = (at: number) => LEFT + ((width.value - LEFT - RIGHT) * (at - from.value)) / spanMs.value
const y = (used: number) => BASE - ((BASE - TOP) * Math.min(100, used)) / 100

const ahead = computed(() => forecast(props.window, props.samples, props.now))
const end = computed(() => ahead.value && { at: ahead.value.runsOutAt ?? until.value, used: ahead.value.atReset })

// Since the last change it's as it was: the line goes on to now
const path = (samples: Sample[]) => samples.map(({ at, used }, index) => `${index ? 'L' : 'M'}${x(at)},${y(used)}`).join(' ')
const drawn = computed(() => [...props.samples.filter(({ at }) => at >= from.value && at <= nowIn.value), { at: nowIn.value, used: props.window.usedPercent }])
const line = computed(() => path(drawn.value))
const area = computed(() => `${line.value} L${x(nowIn.value)},${BASE} L${x(drawn.value[0]!.at)},${BASE} Z`)
const dashed = computed(() => (end.value ? path([{ at: nowIn.value, used: props.window.usedPercent }, end.value]) : ''))

const time = (at: number) => new Date(at).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
const moment = (at: number) => (long.value ? `${new Date(at).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}, ${time(at)}` : time(at))

const outlook = computed(() => {
  const { resetsAt, usedPercent } = props.window
  if (usedPercent >= 100) return { title: 'All used.', note: resetsAt ? `It starts over at ${moment(resetsAt)}.` : '' }
  if (!ahead.value) return { title: 'Too early for a forecast.', note: 'It takes ten minutes or so of use to make one.' }
  const { perHour, overMs, atReset, runsOutAt } = ahead.value
  const over = `over the last ${formatSpan(overMs).replace(/^1 /, '')}`
  if (perHour === 0) return { title: `Stays at ${Math.round(usedPercent)}%`, note: `if it goes on like this: nothing used ${over}.` }
  const rate = long.value ? `${amount(perHour * 24)} a day` : `${amount(perHour)} an hour`
  if (runsOutAt) return { title: `Runs out ${long.value ? moment(runsOutAt) : `at ${time(runsOutAt)}`},`, note: `${formatSpan(until.value - runsOutAt)} before it resets, at the rate ${over} (${rate}).` }
  return { title: `About ${Math.round(atReset)}% used by the reset,`, note: `at the rate ${over} (${rate}).` }
})
const amount = (percent: number) => `${percent < 10 ? Number(percent.toFixed(1)) : Math.round(percent)}%`

const endLabel = computed(() => (ahead.value?.runsOutAt ? moment(ahead.value.runsOutAt) : `${Math.round(ahead.value?.atReset ?? 0)}%`))
/** Over the end of the forecast; near the top, under it, and past it where there's room, as the line comes up from the left */
const endLabelAt = computed(() => {
  const [left, top] = end.value ? [x(end.value.at), y(end.value.used)] : [0, 0]
  if (top >= TOP + 16) return { x: left, y: top - 10, anchor: 'end' as const }
  return left + 80 < width.value ? { x: left + 8, y: top + 16, anchor: 'start' as const } : { x: left, y: top + 20, anchor: 'end' as const }
})

/** Hours on the clock, or days: as many as there's room for */
const ticks = computed(() => {
  const found: { at: number; label: string }[] = []
  const date = new Date(from.value)
  if (long.value) date.setHours(24, 0, 0, 0)
  else date.setMinutes(60, 0, 0)
  while (date.getTime() < until.value) {
    found.push({ at: date.getTime(), label: long.value ? date.toLocaleDateString(undefined, { weekday: 'short' }) : date.toLocaleTimeString(undefined, { hour: 'numeric' }) })
    if (long.value) date.setDate(date.getDate() + 1)
    else date.setTime(date.getTime() + HOUR_MS)
  }
  // Not cut off at the edges
  return found.filter(({ at }) => x(at) > LEFT + 8 && x(at) < width.value - 14)
})

/** The moment pointed at */
const at = ref<number | null>(null)
const read = computed(() => {
  if (at.value === null) return null
  const when = Math.min(end.value?.at ?? nowIn.value, Math.max(from.value, at.value))
  if (when <= nowIn.value) return { at: when, used: usedAt(drawn.value, when) }
  return { at: when, used: usedAt([{ at: nowIn.value, used: props.window.usedPercent }, end.value!], when) }
})
const point = (event: PointerEvent) => {
  const left = (event.currentTarget as Element).getBoundingClientRect().left
  at.value = from.value + ((event.clientX - left - LEFT) / (width.value - LEFT - RIGHT)) * spanMs.value
}
const step = (by: number) => {
  at.value = Math.min(until.value, Math.max(from.value, (read.value?.at ?? nowIn.value) + (by * spanMs.value) / 40))
}
</script>
