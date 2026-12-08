<!--
 Frame times as bars, one per frame, for the performance HUD. A bar's height is how long its frame
 took; the guides mark one and two refreshes of the display. Bars are coloured by the frames they
 cost: on time, one dropped, or more.
 Live (`source` and `subscribe` given), it redraws from the source on each frame the HUD watches,
 and so not at all while nothing moves; otherwise it draws `intervals` once.
 Drawing reads nothing of the page's layout or styles (its size and colours are cached as they
 change): a read would force the frame's pending layout to run inside the HUD's callback, which
 both adds work and makes the layout look like the HUD's script.
-->
<template>
  <canvas ref="canvas" class="block h-12 w-full" />
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, useTemplateRef, watch } from 'vue'

const props = defineProps<{
  /** The display's frame interval: the scale is four of these */
  refreshMs: number
  /** A finished stretch of frames */
  intervals?: number[]
  /** Live frames, read on each tick */
  source?: () => number[]
  /** Calls back on each frame watched (`Perf.onFrame`); returns how to stop */
  subscribe?: (listener: () => void) => () => void
  /** Bars across the width (default: the frames given) */
  slots?: number
}>()

const canvas = useTemplateRef<HTMLCanvasElement>('canvas')
let unsubscribe: (() => void) | undefined
let width = 0
let height = 0
/** The app's colours, so it reads in light and dark: guides, then on time, one dropped, more */
let colors = { guide: '#888', fills: ['#888', '#888', '#888'] }

function readColors() {
  if (!canvas.value) return
  const style = getComputedStyle(canvas.value)
  const color = (name: string) => style.getPropertyValue(name).trim() || '#888'
  colors = { guide: color('--border'), fills: [color('--chart-2'), color('--chart-4'), color('--destructive')] }
}

const resized = new ResizeObserver(([entry]) => {
  if (!entry) return
  width = entry.contentRect.width
  height = entry.contentRect.height
  redraw()
})
// The theme is a class on <html>
const themed = new MutationObserver(() => {
  readColors()
  redraw()
})

/** What there is to show now: live frames, or the stretch given */
function redraw() {
  draw(props.source ? props.source() : props.intervals ?? [])
}

function draw(intervals: number[]) {
  const element = canvas.value
  const context = element?.getContext('2d')
  if (!element || !context || !width || !height) return
  const ratio = window.devicePixelRatio || 1
  if (element.width !== Math.round(width * ratio) || element.height !== Math.round(height * ratio)) {
    element.width = Math.round(width * ratio)
    element.height = Math.round(height * ratio)
  }
  context.setTransform(ratio, 0, 0, ratio, 0, 0)
  context.clearRect(0, 0, width, height)

  const scale = props.refreshMs * 4
  const y = (ms: number) => height - (Math.min(ms, scale) / scale) * height

  context.strokeStyle = colors.guide
  context.lineWidth = 1
  for (const multiple of [1, 2]) {
    const lineY = Math.round(y(props.refreshMs * multiple)) + 0.5
    context.beginPath()
    context.moveTo(0, lineY)
    context.lineTo(width, lineY)
    context.stroke()
  }

  const fills = colors.fills
  const slots = Math.max(props.slots ?? intervals.length, 1)
  const step = width / slots
  const offset = Math.max(0, slots - intervals.length) * step
  intervals.forEach((ms, i) => {
    const dropped = Math.max(0, Math.round(ms / props.refreshMs) - 1)
    context.fillStyle = fills[Math.min(dropped, 2)] ?? fills[0]!
    const top = y(ms)
    context.fillRect(offset + i * step, top, Math.max(step - (step > 3 ? 1 : 0), 1), height - top)
  })
}

onMounted(() => {
  readColors()
  resized.observe(canvas.value!)
  themed.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  unsubscribe = props.subscribe?.(redraw)
})
watch(() => [props.intervals, props.refreshMs], redraw)
onBeforeUnmount(() => {
  unsubscribe?.()
  resized.disconnect()
  themed.disconnect()
})
</script>
