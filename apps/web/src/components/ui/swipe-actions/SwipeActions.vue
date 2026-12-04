<!--
 Swipe actions for a list row on touch screens, like a phone's mail app.
  - Swipe right for the `start` action, left for the `end` one. The row follows the finger and the
    action shows in the strip it uncovers: faint at first, then filled in once letting go would run it.
  - Let go past that point (or flick) and the row slides away, folds shut, and the action runs.
    Short of it, the row springs back. Destructive actions can't be flicked, only dragged.
  - Touch and pen only: a mouse never drags rows, so the desktop keeps its hover buttons.
 A swipe toward a side with no action is left alone, so the scene's own gestures (the mobile drawer
 closes on a swipe left) still work across rows that only take the other side. Once the row has a
 swipe it keeps it, and the click a swipe ends with doesn't select the row.
-->
<template>
  <!--
    Folds shut (0fr row) once an action is on its way. The column is sized to the row's container,
    never its contents, so long text still truncates rather than widening the row
  -->
  <div
    :class="cn(
      'grid grid-cols-1',
      phase === 'folding' ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
      phase === 'folding' && 'transition-[grid-template-rows] duration-200 ease-smooth',
    )"
  >
    <div
      :class="cn('relative min-h-0 min-w-0 touch-pan-y', phase !== 'idle' && 'overflow-hidden rounded-lg')"
      :data-origin-gesture="end ? 'ignore' : undefined"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointercancel="onPointerCancel"
      @touchmove="onTouchMove"
      @click.capture="onClickCapture"
    >
      <!-- The action, in the strip the row uncovers -->
      <div
        v-if="shown"
        aria-hidden="true"
        :class="cn(
          'absolute inset-y-0 flex items-center overflow-hidden rounded-lg transition-colors duration-150',
          side === 'start' ? 'left-0 justify-start' : 'right-0 justify-end',
          armed ? tones[shown.tone].armed : tones[shown.tone].idle,
          motion && cn('transition-[width,background-color,color]', motion),
        )"
        :style="{ width: `${Math.abs(offset)}px` }"
      >
        <span
          :class="cn(
            'flex shrink-0 items-center gap-2 px-4 text-sm font-medium whitespace-nowrap',
            side === 'end' && 'flex-row-reverse',
          )"
        >
          <span
            class="grid place-items-center transition-transform duration-200 ease-smooth"
            :style="{ transform: `scale(${iconScale})` }"
          >
            <component :is="shown.icon" size="18" />
          </span>
          <span class="transition-opacity duration-150" :style="{ opacity: labelOpacity }">{{ shown.label }}</span>
        </span>
      </div>

      <!-- The row itself, following the finger -->
      <div
        :class="cn('relative', motion && cn('transition-transform', motion))"
        :style="offset ? { transform: `translateX(${offset}px)` } : undefined"
      >
        <slot />
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type { Component } from 'vue'

import { cn } from '@/lib/utils'
import { recognizeSwipe, swipeCommits, swipeThreshold } from '@/lib/swipe'
import type { SwipeSide } from '@/lib/swipe'

/** One side's action */
export interface SwipeAction {
  /** Shown beside the icon once there's room, e.g. "Archive" */
  label: string
  icon: Component
  /** Colour of the strip: brand for the everyday action, positive for restoring, destructive for deleting */
  tone: 'brand' | 'positive' | 'destructive'
  /** Whether a quick flick runs it short of the threshold (default: unless destructive) */
  flick?: boolean
  run: () => void
}

const props = defineProps<{
  /** Swiping right (the strip on the left) */
  start?: SwipeAction
  /** Swiping left (the strip on the right) */
  end?: SwipeAction
}>()

/** Strip colours: faint while dragging, filled once letting go would run it */
const tones = {
  brand: { idle: 'bg-brand/15 text-brand', armed: 'bg-brand text-brand-foreground' },
  positive: { idle: 'bg-status-done/15 text-status-done', armed: 'bg-status-done text-white dark:text-background' },
  destructive: { idle: 'bg-destructive/15 text-destructive', armed: 'bg-destructive text-white dark:text-background' },
} as const

/** How long the row takes to slide away, then to fold shut */
const LEAVE_MS = 200
const FOLD_MS = 200

/**
 * idle: at rest. pending: a touch is down, not yet a swipe. swiping: following the finger.
 * settling: springing back. leaving: sliding away. folding: closing up before the action runs.
 */
const phase = ref<'idle' | 'pending' | 'swiping' | 'settling' | 'leaving' | 'folding'>('idle')
const offset = ref(0)
const width = ref(0)

/** The side being swiped, kept while the row springs back so its strip closes with it */
const side = ref<SwipeSide>('start')
const shown = computed(() => (phase.value === 'idle' || phase.value === 'pending' ? undefined : props[side.value]))
const threshold = computed(() => swipeThreshold(width.value))
const armed = computed(() => phase.value === 'leaving' || phase.value === 'folding' || Math.abs(offset.value) >= threshold.value)
/** Transitions run whenever the finger isn't the one moving the row: easing back, or quickly away */
const motion = computed(() => {
  if (phase.value === 'settling') return 'duration-300 ease-smooth motion-reduce:transition-none'
  if (phase.value === 'leaving') return 'duration-200 ease-out motion-reduce:transition-none'
  return undefined
})

// The icon grows in as the strip opens and pops when the action arms; the label fades in once it fits
const iconScale = computed(() => {
  if (armed.value) return 1.15
  return 0.6 + 0.4 * Math.min(Math.abs(offset.value) / threshold.value, 1)
})
const labelOpacity = computed(() => Math.min(Math.max((Math.abs(offset.value) - 64) / 40, 0), 1))

let pointerId = -1
let host: HTMLElement | null = null
let startX = 0
let startY = 0
let lastX = 0
let lastTime = 0
/** px/ms toward the side being swiped, smoothed over the last moves */
let velocity = 0
/** The click a swipe ends with shouldn't select the row */
let swallowClick = false
const timers = new Set<ReturnType<typeof setTimeout>>()

const later = (ms: number, run: () => void) => {
  const timer = setTimeout(() => {
    timers.delete(timer)
    run()
  }, ms)
  timers.add(timer)
}
onBeforeUnmount(() => timers.forEach(clearTimeout))

const reducedMotion = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches
const vibrate = (ms: number) => navigator.vibrate?.(ms)

/** Where the row may go for a finger dx from where it started: nowhere toward a side without an action */
const clampOffset = (dx: number) => {
  if (dx > 0) return props.start ? Math.min(dx, width.value) : 0
  return props.end ? Math.max(dx, -width.value) : 0
}

const onPointerDown = (event: PointerEvent) => {
  swallowClick = false
  if (event.pointerType === 'mouse' || !event.isPrimary || (!props.start && !props.end)) return
  // Rows already on their way out (or springing back) aren't grabbed again
  if (phase.value !== 'idle') return
  host = event.currentTarget as HTMLElement
  pointerId = event.pointerId
  startX = lastX = event.clientX
  startY = event.clientY
  lastTime = event.timeStamp
  velocity = 0
  width.value = host.clientWidth
  phase.value = 'pending'
}

const onPointerMove = (event: PointerEvent) => {
  if (event.pointerId !== pointerId) return
  const dx = event.clientX - startX

  if (phase.value === 'pending') {
    const kind = recognizeSwipe(dx, event.clientY - startY, { start: !!props.start, end: !!props.end })
    if (kind === 'pending') return
    if (kind === 'other') {
      // A scroll, or a swipe the scene takes (closing the drawer)
      phase.value = 'idle'
      pointerId = -1
      return
    }
    // Ours from here. This first move still goes on, so a long-press menu around the row knows the
    // finger moved; the rest stay here, so nothing else takes the swipe partway through
    phase.value = 'swiping'
    try {
      host?.setPointerCapture(event.pointerId)
    } catch {
      // The pointer is already gone: its pointerup or pointercancel ends the swipe
    }
  } else if (phase.value === 'swiping') {
    event.stopPropagation()
  } else {
    return
  }

  const wasArmed = armed.value
  offset.value = clampOffset(dx)
  if (offset.value !== 0) side.value = offset.value > 0 ? 'start' : 'end'
  if (armed.value !== wasArmed) vibrate(armed.value ? 10 : 5)

  const elapsed = event.timeStamp - lastTime
  if (elapsed > 0) {
    const instant = ((event.clientX - lastX) / elapsed) * (offset.value >= 0 ? 1 : -1)
    velocity = velocity * 0.4 + instant * 0.6
  }
  lastX = event.clientX
  lastTime = event.timeStamp
}

const onPointerUp = (event: PointerEvent) => {
  if (event.pointerId !== pointerId) return
  pointerId = -1
  if (phase.value !== 'swiping') {
    phase.value = 'idle'
    return
  }
  event.stopPropagation()
  swallowClick = true

  const action = shown.value
  // A finger held still at the end isn't a flick
  const recent = event.timeStamp - lastTime < 80 ? velocity : 0
  if (action && swipeCommits(Math.abs(offset.value), recent, width.value, action.flick ?? action.tone !== 'destructive')) {
    commit(action)
  } else {
    springBack()
  }
}

const onPointerCancel = (event: PointerEvent) => {
  if (event.pointerId !== pointerId) return
  pointerId = -1
  if (phase.value === 'swiping') springBack()
  else phase.value = 'idle'
}

// Holding the page still while swiping, should the browser try to scroll anyway
const onTouchMove = (event: TouchEvent) => {
  if (phase.value === 'swiping' && event.cancelable) event.preventDefault()
}

const onClickCapture = (event: MouseEvent) => {
  if (!swallowClick) return
  swallowClick = false
  event.preventDefault()
  event.stopPropagation()
}

const springBack = () => {
  phase.value = 'settling'
  offset.value = 0
  later(300, () => {
    if (phase.value === 'settling') phase.value = 'idle'
  })
}

/** Slide the row away, fold it shut, then run the action (which usually removes the row) */
const commit = (action: SwipeAction) => {
  const finish = () => {
    action.run()
    // Still here (the action kept the row): put it back
    phase.value = 'idle'
    offset.value = 0
  }
  if (reducedMotion()) return finish()

  phase.value = 'leaving'
  offset.value = offset.value >= 0 ? width.value : -width.value
  later(LEAVE_MS, () => {
    phase.value = 'folding'
    later(FOLD_MS, finish)
  })
}
</script>
