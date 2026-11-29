<!--
 The agent's reasoning, collapsed to one quiet line ("Thought for 8s").
 While it's still thinking (no duration yet) the label shimmers. Expands to show the thinking.
-->
<template>
  <div class="flex flex-col">
    <button
      type="button"
      class="group/reasoning flex items-center gap-1.5 self-start rounded-md py-0.5 pr-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
      :aria-expanded="open"
      @click="open = !open"
    >
      <RiBrain2Line size="15" class="shrink-0" />
      <span :class="thinking && 'text-shimmer'">{{ label }}</span>
      <RiArrowRightSLine
        size="15"
        :class="cn('shrink-0 opacity-60 transition-transform duration-200', open && 'rotate-90')"
      />
    </button>

    <!-- Expands smoothly (0fr -> 1fr row) -->
    <div
      :class="cn(
        'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
        open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )"
      :inert="!open"
    >
      <div class="min-h-0 overflow-hidden">
        <p class="mt-2 ml-[7px] border-l-2 border-border pl-4 text-sm leading-relaxed whitespace-pre-wrap text-muted-foreground">
          {{ text }}
        </p>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiArrowRightSLine, RiBrain2Line } from '@remixicon/vue'

import { formatDuration } from '@/lib/format'
import { cn } from '@/lib/utils'

const props = defineProps<{
  text: string
  /** How long it thought for; absent while it's still thinking */
  durationMs?: number
}>()

const open = ref(false)

const thinking = computed(() => props.durationMs === undefined)

const label = computed(() => {
  if (thinking.value) return 'Thinking…'
  return `Thought for ${formatDuration(Math.max(1000, props.durationMs!))}`
})
</script>
