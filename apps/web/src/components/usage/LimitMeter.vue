<!--
 One subscription window as a meter: how much is left, against where even use would be by now.
  - Eyebrow: ahead of pace (less left than the time left), on pace (within a few points), behind pace (more left)
  - The bar fills with what's left; a tick marks the target, the share of the window's time still to come
  - Under it: how much is used, and when the window starts over
 The pace is in words, with a coloured dot beside it, so it never rests on colour alone.
-->
<template>
  <div class="flex flex-col gap-1.5">
    <span class="flex h-4 items-center gap-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
      <template v-if="paced.pace">
        <span :class="cn('size-1.5 rounded-full', DOTS[paced.pace])" aria-hidden="true" />
        {{ PACE_LABELS[paced.pace] }}
      </template>
    </span>

    <div class="flex items-baseline justify-between gap-3">
      <span class="text-sm font-medium">{{ windowName(window) }}</span>
      <span class="text-sm text-muted-foreground tabular-nums"><span class="font-semibold text-foreground">{{ Math.round(paced.remaining) }}%</span> left</span>
    </div>

    <div
      class="relative h-2"
      role="meter"
      :aria-label="`${windowName(window)} limit left`"
      aria-valuemin="0"
      aria-valuemax="100"
      :aria-valuenow="Math.round(paced.remaining)"
      :aria-valuetext="valueText"
    >
      <div :class="cn('absolute inset-0 overflow-hidden rounded-full', tone.track)">
        <div :class="cn('h-full rounded-full transition-[width] duration-500', tone.fill)" :style="{ width: `${paced.remaining}%` }" />
      </div>
      <!-- Where even use would leave it now; ringed in the card's colour so it reads over the fill -->
      <div
        v-if="paced.target !== undefined"
        class="absolute -top-1 -bottom-1 w-1 -translate-x-1/2 rounded-full bg-foreground ring-2 ring-card"
        :style="{ left: `${paced.target}%` }"
        :title="`Used evenly, ${Math.round(paced.target)}% would be left now`"
      />
    </div>

    <div class="flex justify-between gap-3 text-xs text-muted-foreground tabular-nums">
      <span>{{ Math.round(window.usedPercent) }}% used{{ window.resetsAt ? ` · resets ${formatResetsIn(window.resetsAt, now)}` : '' }}</span>
      <span v-if="paced.target !== undefined">Target {{ Math.round(paced.target) }}%</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { LimitWindow } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { formatResetsIn, PACE_LABELS, windowName, windowPace, type Pace } from '@/lib/plan-limits'

const props = defineProps<{ window: LimitWindow; now: number }>()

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
