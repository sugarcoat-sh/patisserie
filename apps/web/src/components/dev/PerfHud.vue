<!--
 Developer mode's performance HUD (Settings → Developer → Performance HUD), floating over the app.
 Folded, it's the live frame rate, or "idle" while nothing moves (it then asks for no frames, so a
 variable-rate display can slow down). Open, it graphs the last frames and lists each motion recorded
 (the drawer opening, the sidebar collapsing, a drag, a scroll) with how smoothly it ran: frame
 rate, frames dropped, the worst frame, and the long frames' causes where the browser reports them.
 Drag it by its header out of the way of what you're measuring; Copy hands the lot over as JSON.
-->
<template>
  <div
    v-if="perf.enabled.value"
    data-perf-hud
    :class="cn(
      'fixed z-[95] rounded-xl border bg-background/90 font-mono text-xs text-foreground shadow-lg backdrop-blur select-none',
      open ? 'w-80' : 'w-auto',
      !position && 'top-[calc(0.5rem+env(safe-area-inset-top))] left-1/2 -translate-x-1/2',
    )"
    :style="position ? { left: `${position.x}px`, top: `${position.y}px` } : undefined"
  >
    <!-- Header: the drag handle -->
    <div
      class="flex cursor-grab touch-none items-center gap-2 py-1.5 pr-1.5 pl-3 active:cursor-grabbing"
      @pointerdown="startDrag"
      @pointermove="drag"
      @pointerup="endDrag"
      @pointercancel="endDrag"
    >
      <span :class="cn('size-2 shrink-0 rounded-full', perf.idle.value ? 'bg-muted-foreground/40' : tone(liveSmoothness))" />
      <span v-if="perf.idle.value" class="text-muted-foreground">idle</span>
      <span v-else class="tabular-nums">{{ perf.fps.value }} fps</span>
      <span v-if="hz" class="text-muted-foreground">{{ hz }} Hz</span>
      <span class="ml-auto flex items-center">
        <template v-if="open">
          <button type="button" class="rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" title="Copy every motion as JSON" @click="copy">{{ copied ? 'Copied' : 'Copy' }}</button>
          <button type="button" class="rounded-md px-1.5 py-0.5 text-muted-foreground hover:bg-accent hover:text-foreground" title="Forget the motions recorded" @click="perf.clear()">Clear</button>
        </template>
        <button type="button" class="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" :aria-label="open ? 'Fold' : 'Open'" @click="open = !open">
          <RiArrowUpSLine v-if="open" size="14" />
          <RiArrowDownSLine v-else size="14" />
        </button>
        <button type="button" class="grid size-6 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Turn the performance HUD off" title="Turn off (Settings → Developer)" @click="settings.perfHud.value = false">
          <RiCloseLine size="14" />
        </button>
      </span>
    </div>

    <div v-if="open" class="flex flex-col gap-2 border-t px-3 pt-2 pb-3">
      <FrameGraph :refresh-ms="refreshMs" :source="() => perf.recentIntervals(LIVE_FRAMES)" :subscribe="(listener) => perf.onFrame(listener)" :slots="LIVE_FRAMES" />

      <p v-if="perf.motions.value.length === 0" class="py-2 text-center text-muted-foreground">
        Animate something (open the sidebar, drag the drawer, scroll) and it's measured here.
      </p>
      <ul v-else class="-mx-1 flex max-h-[50vh] flex-col overflow-y-auto">
        <li v-for="motion in perf.motions.value" :key="motion.id">
          <button type="button" class="flex w-full flex-col gap-0.5 rounded-md px-1 py-1.5 text-left hover:bg-accent" @click="expanded = expanded === motion.id ? null : motion.id">
            <span class="flex w-full items-center gap-2">
              <span class="min-w-0 flex-1 truncate" :title="motion.label">{{ motion.label }}</span>
              <span :class="cn('shrink-0 rounded px-1 tabular-nums', tone(motion.summary.smoothness, true))">{{ Math.round(motion.summary.smoothness * 100) }}%</span>
            </span>
            <span class="text-muted-foreground tabular-nums">
              {{ Math.round(motion.summary.durationMs) }}ms · {{ Math.round(motion.summary.fps) }} fps · {{ motion.summary.dropped }} dropped · worst {{ Math.round(motion.summary.worstMs) }}ms
            </span>
          </button>
          <div v-if="expanded === motion.id" class="flex flex-col gap-1.5 px-1 pt-1 pb-2">
            <FrameGraph :refresh-ms="motion.refreshMs" :intervals="motion.intervals" />
            <span class="text-muted-foreground tabular-nums">
              {{ motion.summary.frames }} frames · p95 {{ motion.summary.p95Ms.toFixed(1) }}ms · {{ motion.summary.hitches }} hitch{{ motion.summary.hitches === 1 ? '' : 'es' }} · budget {{ motion.refreshMs.toFixed(1) }}ms
            </span>
            <template v-if="motion.longFrames.length">
              <span v-for="(frame, i) in motion.longFrames" :key="i" class="tabular-nums">
                {{ Math.round(frame.durationMs) }}ms frame: {{ Math.round(frame.scriptMs) }}ms script, {{ Math.round(frame.renderMs) }}ms style/layout/paint<span v-if="frame.culprit" class="text-muted-foreground"> · {{ frame.culprit }}</span>
              </span>
            </template>
            <span v-else-if="perf.longFramesSupported" class="text-muted-foreground">No frame over 50ms.</span>
          </div>
        </li>
      </ul>
      <p v-if="!perf.longFramesSupported" class="text-muted-foreground">What held long frames up: Chromium browsers only.</p>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiArrowDownSLine, RiArrowUpSLine, RiCloseLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'

import FrameGraph from '@/components/dev/FrameGraph.vue'

/** Frames in the live graph: the last ones watched, two seconds' worth at 60Hz */
const LIVE_FRAMES = 120

const app = useAppService()
const perf = app.perf
const settings = app.settings

const open = ref(false)
const expanded = ref<number | null>(null)
const copied = ref(false)

const refreshMs = computed(() => perf.refreshMs.value ?? 1000 / 60)
const hz = computed(() => (perf.refreshMs.value ? Math.round(1000 / perf.refreshMs.value) : null))
/** The live rate against what the display could show */
const liveSmoothness = computed(() => Math.min(1, perf.fps.value / (1000 / refreshMs.value)))

/** Green when smooth, amber when it stutters, red when it's choppy */
function tone(smoothness: number, badge = false): string {
  if (smoothness >= 0.95) return badge ? 'bg-chart-2/15 text-chart-2' : 'bg-chart-2'
  if (smoothness >= 0.8) return badge ? 'bg-chart-4/20 text-foreground' : 'bg-chart-4'
  return badge ? 'bg-destructive/15 text-destructive' : 'bg-destructive'
}

async function copy() {
  await navigator.clipboard.writeText(perf.report())
  copied.value = true
  setTimeout(() => (copied.value = false), 1500)
}

/* Dragged by the header, kept on screen; until then it sits top centre */
const position = ref<{ x: number; y: number } | null>(null)
let grab: { dx: number; dy: number; id: number } | null = null

function startDrag(event: PointerEvent) {
  if ((event.target as Element).closest('button')) return
  const hud = (event.currentTarget as HTMLElement).parentElement!
  const rect = hud.getBoundingClientRect()
  grab = { dx: event.clientX - rect.left, dy: event.clientY - rect.top, id: event.pointerId }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}

function drag(event: PointerEvent) {
  if (!grab || event.pointerId !== grab.id) return
  const hud = (event.currentTarget as HTMLElement).parentElement!
  const x = Math.min(Math.max(event.clientX - grab.dx, 0), window.innerWidth - hud.offsetWidth)
  const y = Math.min(Math.max(event.clientY - grab.dy, 0), window.innerHeight - hud.offsetHeight)
  position.value = { x, y }
}

function endDrag(event: PointerEvent) {
  if (grab?.id === event.pointerId) grab = null
}
</script>
