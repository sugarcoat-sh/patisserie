<!-- Tiny bar meter showing reasoning effort: one bar per level the model offers, filled up to the current one -->
<template>
  <span class="inline-flex h-3 shrink-0 items-end gap-[2px]" aria-hidden="true">
    <span
      v-for="(level, i) in levels"
      :key="level.id"
      :class="cn(
        'w-[3px] rounded-full bg-current transition-[opacity,height] duration-200',
        i <= index ? 'opacity-100' : 'opacity-25',
      )"
      :style="{ height: `${barHeight(i)}px` }"
    />
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { cn } from '@/lib/utils'
import type { ReasoningLevel } from '@/services/composer'

const props = defineProps<{
  levels: ReasoningLevel[]
  effort: string
}>()

const index = computed(() => props.levels.findIndex((level) => level.id === props.effort))

/** Bars rise from 4px to 12px whatever the number of levels */
const barHeight = (i: number) => (props.levels.length < 2 ? 12 : 4 + (8 * i) / (props.levels.length - 1))
</script>
