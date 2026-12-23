<!--
 One subscription window as a meter, and the button that shows it in the card's chart.
  - Its name, and how much is left
  - The bar fills with what's left; a tick marks where even use would have it by now
  - Under it: ahead of pace (less left than the time left), on pace, or behind, and when it starts over
 The pace is in words, with a coloured dot beside it, so it never rests on colour alone.
-->
<template>
  <button
    type="button"
    role="radio"
    :aria-checked="selected"
    :tabindex="selected ? 0 : -1"
    :class="cn(
      'flex min-w-0 flex-col gap-2 rounded-lg border px-3 py-2.5 text-left transition-colors',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
      selected ? 'border-border bg-muted/60' : 'border-transparent hover:bg-muted/40',
    )"
  >
    <span class="flex w-full items-baseline justify-between gap-2">
      <span class="text-sm font-medium">{{ windowName(window) }}</span>
      <span class="text-xs text-muted-foreground"><span class="text-base font-semibold tracking-tight text-foreground">{{ Math.round(paced.remaining) }}%</span> left</span>
    </span>

    <span
      class="relative block h-1.5 w-full"
      role="meter"
      :aria-label="`${windowName(window)} limit left`"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="Math.round(paced.remaining)"
      :aria-valuetext="valueText"
    >
      <span :class="cn('absolute inset-0 overflow-hidden rounded-full', tone.track)">
        <span :class="cn('block h-full rounded-full transition-[width] duration-500', tone.fill)" :style="{ width: `${paced.remaining}%` }" />
      </span>
      <!-- Where even use would leave it now; ringed in the card's colour so it reads over the fill -->
      <span
        v-if="paced.target !== undefined"
        class="absolute -top-0.5 -bottom-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground ring-2 ring-card"
        :style="{ left: `${paced.target}%` }"
        :title="`Used evenly, ${Math.round(paced.target)}% would be left now`"
      />
    </span>

    <span class="flex w-full flex-wrap justify-between gap-x-2 text-xs text-muted-foreground">
      <span v-if="paced.pace" class="flex items-center gap-1.5">
        <span :class="cn('size-1.5 rounded-full', DOTS[paced.pace])" aria-hidden="true" />
        {{ PACE_LABELS[paced.pace] }}
      </span>
      <span v-if="window.resetsAt">resets {{ formatResetsIn(window.resetsAt, now) }}</span>
    </span>
  </button>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { LimitWindow } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { formatResetsIn, PACE_LABELS, windowName, windowPace, type Pace } from '@/lib/plan-limits'

const props = defineProps<{
  window: LimitWindow
  now: number
  /** It's the one in the chart */
  selected: boolean
}>()

const DOTS: Record<Pace, string> = { ahead: 'bg-status-attention', on: 'bg-brand', behind: 'bg-status-done' }
/** Nearly gone, whatever the pace */
const LOW_PERCENT = 10

const paced = computed(() => windowPace(props.window, props.now))

/** The fill carries how worrying it is; the track is a lighter step of the same colour */
const tone = computed(() => {
  if (paced.value.remaining <= LOW_PERCENT) return { fill: 'bg-status-error', track: 'bg-status-error/15' }
  if (paced.value.pace === 'ahead') return { fill: 'bg-status-attention', track: 'bg-status-attention/15' }
  return { fill: 'bg-brand', track: 'bg-brand/15' }
})

const valueText = computed(() => {
  const { remaining, target, pace } = paced.value
  const left = `${Math.round(remaining)}% left`
  return target === undefined || !pace ? left : `${left}, ${PACE_LABELS[pace].toLowerCase()} (target ${Math.round(target)}%)`
})
</script>
