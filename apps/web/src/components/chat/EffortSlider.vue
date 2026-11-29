<!--
 Reasoning effort slider for whatever levels the selected model offers (any number).
  - The thumb and fill glide between stops, including when levels change with the model
  - Stop labels are clickable and sit under their stops
 `scrubbing` highlights it while the user is adjusting by dragging on the model chip.
-->
<template>
  <div class="flex flex-col gap-3">
    <div class="flex items-center gap-2">
      <RiBrain2Line size="16" class="text-brand" />
      <span class="text-sm font-semibold">Reasoning</span>
      <Transition
        mode="out-in"
        enter-active-class="transition duration-150"
        leave-active-class="transition duration-100"
        enter-from-class="opacity-0 translate-y-1"
        leave-to-class="opacity-0 -translate-y-1"
      >
        <span :key="current?.id" class="ml-auto text-sm font-medium text-brand">{{ current?.label }}</span>
      </Transition>
    </div>

    <SliderRoot
      :model-value="[index]"
      :min="0"
      :max="Math.max(levels.length - 1, 1)"
      :step="1"
      :disabled="levels.length < 2"
      class="relative flex h-6 w-full touch-none items-center select-none"
      @update:model-value="(value) => value && set(value[0]!)"
    >
      <SliderTrack class="relative h-2 grow overflow-hidden rounded-full bg-muted">
        <SliderRange class="absolute h-full rounded-full bg-linear-to-r from-brand/50 to-brand transition-[left,right] duration-200 ease-smooth motion-reduce:transition-none" />
      </SliderTrack>
      <!-- Stop marks, centred under each thumb position -->
      <span class="pointer-events-none absolute inset-x-[7px] flex justify-between">
        <span
          v-for="(stop, i) in levels"
          :key="stop.id"
          :class="cn('size-1.5 rounded-full transition-colors duration-200', i <= index ? 'bg-brand-foreground/70' : 'bg-muted-foreground/30')"
        />
      </span>
      <SliderThumb
        aria-label="Reasoning effort"
        :aria-valuetext="current?.label"
        :class="cn(
          'block size-5 rounded-full border-2 border-brand bg-background shadow-md outline-none',
          'transition-[left,right,scale,box-shadow] duration-200 ease-smooth motion-reduce:transition-none',
          'focus-visible:ring-4 focus-visible:ring-ring/30',
          scrubbing && 'scale-125 ring-4 ring-brand/20',
        )"
      />
    </SliderRoot>

    <!-- Stop labels under their stops (also clickable); end labels align to the edges -->
    <div class="relative -mt-1 h-5 text-xs">
      <button
        v-for="(stop, i) in levels"
        :key="stop.id"
        type="button"
        :class="cn(
          'absolute top-0 rounded px-1 whitespace-nowrap transition-colors',
          i === 0 ? 'left-0' : i === levels.length - 1 ? 'right-0' : '-translate-x-1/2',
          stop.id === model ? 'font-semibold text-foreground' : 'text-muted-foreground hover:text-foreground',
        )"
        :style="i > 0 && i < levels.length - 1 ? { left: stopPosition(i) } : undefined"
        @click="model = stop.id"
      >
        {{ stop.label }}
      </button>
    </div>

    <p class="min-h-[2lh] text-xs leading-relaxed text-muted-foreground">{{ current?.description }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui'
import { RiBrain2Line } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import type { ReasoningLevel } from '@/services/composer'

const props = defineProps<{
  /** Levels offered by the selected model, least to most */
  levels: ReasoningLevel[]
  /** Being adjusted by dragging on the model chip */
  scrubbing?: boolean
}>()

const model = defineModel<string>({ required: true })

const index = computed(() => Math.max(props.levels.findIndex((level) => level.id === model.value), 0))
const current = computed(() => props.levels[index.value])

const set = (value: number) => {
  model.value = props.levels[value]?.id ?? model.value
}

/** Thumb centre for stop i: the 20px thumb stays inside the track, so stops run from 10px to (100% - 10px) */
const stopPosition = (i: number) => `calc(10px + (100% - 20px) * ${i / (props.levels.length - 1)})`
</script>
