<!--
 Segmented control: a small radio group with a highlight that slides to the chosen option.
 Equal-width segments; arrow keys move between options.
-->
<template>
  <div
    role="radiogroup"
    :aria-label="label"
    class="relative grid rounded-lg bg-muted p-0.5"
    :style="{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }"
    @keydown="onKeydown"
  >
    <!-- Sliding highlight -->
    <span
      aria-hidden="true"
      class="absolute inset-y-0.5 left-0.5 rounded-md bg-background shadow-xs transition-transform duration-300 ease-smooth motion-reduce:transition-none"
      :style="{ width: `calc((100% - 4px) / ${options.length})`, transform: `translateX(${index * 100}%)` }"
    />
    <button
      v-for="(option, i) in options"
      :key="option.value"
      ref="buttons"
      type="button"
      role="radio"
      :aria-checked="option.value === model"
      :tabindex="i === index ? 0 : -1"
      :class="cn(
        'relative z-10 flex h-8 min-w-0 items-center justify-center gap-1.5 rounded-md px-3 text-sm font-medium transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
        option.value === model ? 'text-foreground' : 'text-muted-foreground hover:text-foreground',
      )"
      @click="model = option.value"
    >
      <component :is="option.icon" v-if="option.icon" size="15" class="shrink-0" />
      <span class="truncate">{{ option.label }}</span>
    </button>
  </div>
</template>

<script setup lang="ts" generic="T extends string">
import { computed, ref, type Component } from 'vue'

import { cn } from '@/lib/utils'

const props = defineProps<{
  options: { value: T, label: string, icon?: Component }[]
  label: string
}>()

const model = defineModel<T>({ required: true })

const index = computed(() => Math.max(props.options.findIndex((option) => option.value === model.value), 0))

const buttons = ref<HTMLButtonElement[]>([])

const onKeydown = (event: KeyboardEvent) => {
  const step = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? 1 : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 0
  if (!step) return
  event.preventDefault()
  const next = (index.value + step + props.options.length) % props.options.length
  model.value = props.options[next]!.value
  buttons.value[next]?.focus()
}
</script>
