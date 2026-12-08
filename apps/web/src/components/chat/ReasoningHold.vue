<!--
 Wraps a chip (the model / options chip) with a reasoning-effort popover.
  - Mouse: right-click opens it
  - Touch: tap works as normal (opens the wrapped chip's menu)
           hold (~0.4s) opens it; let go to keep it open and tap a level,
           or keep holding and slide left/right to scrub through levels (closes on release)
  - `open()` / `close()` are exposed for menu items like "Reasoning effort ›"
 reka-ui menu triggers open touch menus on click, so the click that ends a hold is swallowed.
-->
<template>
  <Popover v-model:open="isOpen">
    <PopoverAnchor as-child>
      <!-- Router gestures must not start here: holding and sliding is ours -->
      <span
        ref="anchor"
        data-origin-gesture="ignore"
        class="inline-flex min-w-0 touch-pan-y select-none [-webkit-touch-callout:none]"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="reset"
        @contextmenu="onContextMenu"
        @click.capture="onClickCapture"
      >
        <slot />
      </span>
    </PopoverAnchor>

    <PopoverContent class="w-72" @close-auto-focus.prevent @interact-outside="onInteractOutside">
      <EffortSlider v-model="effort" :levels="levels" :scrubbing="mode === 'scrubbing'" />
      <p class="mt-3 border-t pt-2.5 text-[11px] text-muted-foreground">
        <span class="pointer-coarse:hidden">Tip: right-click the model to get here</span>
        <span class="hidden pointer-coarse:inline">Tip: hold the model and slide to adjust</span>
      </p>
    </PopoverContent>
  </Popover>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'

import type { ReasoningEffort } from '@/services/composer'
import { useAppService } from '@/services/app'

import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import EffortSlider from '@/components/chat/EffortSlider.vue'

const props = defineProps<{
  threadId: string
}>()

const { composer, threads } = useAppService()
const enabled = computed(() => {
  const meta = threads.get(props.threadId)?.meta
  return (!meta || meta.modelRevision) && levels.value.length > 0
})

const levels = computed(() => composer.model(props.threadId).reasoning)

const effort = computed<ReasoningEffort>({
  get: () => composer.options(props.threadId).effort,
  set: (value) => composer.setOption(props.threadId, 'effort', value),
})

const isOpen = ref(false)
const open = () => {
  if (enabled.value) isOpen.value = true
}
const close = () => {
  isOpen.value = false
}
defineExpose({ open, close })

const HOLD_MS = 400
/** Finger travel that cancels a pending hold (the user is scrolling) */
const SLOP_PX = 10
/** Horizontal travel per effort level while scrubbing */
const STEP_PX = 40

const mode = ref<'idle' | 'pending' | 'scrubbing'>('idle')
let timer: ReturnType<typeof setTimeout> | null = null
let startX = 0
let startY = 0
let startLevel = 0
let scrubbed = false
/** The click that ends a hold shouldn't also open the wrapped menu */
let swallowClick = false

const vibrate = (ms: number) => navigator.vibrate?.(ms)

const reset = () => {
  if (timer) clearTimeout(timer)
  timer = null
  mode.value = 'idle'
}

const onPointerDown = (event: PointerEvent) => {
  if (!enabled.value || event.pointerType === 'mouse') return
  swallowClick = false
  startX = event.clientX
  startY = event.clientY
  scrubbed = false
  mode.value = 'pending'
  timer = setTimeout(() => {
    mode.value = 'scrubbing'
    startLevel = Math.max(levels.value.findIndex((level) => level.id === effort.value), 0)
    isOpen.value = true
    vibrate(10)
  }, HOLD_MS)
}

const onPointerMove = (event: PointerEvent) => {
  if (mode.value === 'pending') {
    if (Math.hypot(event.clientX - startX, event.clientY - startY) > SLOP_PX) reset()
    return
  }
  if (mode.value !== 'scrubbing') return

  const dx = event.clientX - startX
  if (Math.abs(dx) > SLOP_PX) scrubbed = true
  const level = Math.min(Math.max(startLevel + Math.round(dx / STEP_PX), 0), levels.value.length - 1)
  const next = levels.value[level]?.id
  if (next && next !== effort.value) {
    effort.value = next
    vibrate(5)
  }
}

const onPointerUp = (event: PointerEvent) => {
  if (event.pointerType === 'mouse') return
  const wasMode = mode.value
  reset()
  if (wasMode !== 'scrubbing') return

  swallowClick = true
  // Scrubbed: show the result briefly, then get out of the way. Plain hold: stay open as a menu
  if (scrubbed) setTimeout(() => (isOpen.value = false), 450)
}

const onClickCapture = (event: MouseEvent) => {
  if (!swallowClick) return
  swallowClick = false
  event.stopPropagation()
  event.preventDefault()
}

// Lifting a finger after a hold focuses the chip; that shouldn't count as leaving the popover
const anchor = ref<HTMLElement | null>(null)
const onInteractOutside = (event: Event) => {
  if (anchor.value?.contains(event.target as Node)) event.preventDefault()
}

const onContextMenu = (event: MouseEvent) => {
  // Long-press on touch also fires contextmenu (Android); the hold handles that
  event.preventDefault()
  if (mode.value === 'idle') open()
}

onBeforeUnmount(reset)
</script>
