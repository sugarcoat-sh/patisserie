<!--
 A QR code as an SVG, drawn in the current text colour so it follows the theme.
 Rendered on a light tile either way: scanners read dark-on-light most reliably.
-->
<template>
  <div class="inline-grid rounded-2xl bg-white p-3 text-neutral-900 shadow-sm ring-1 ring-black/5">
    <svg
      :viewBox="`0 0 ${qr.size} ${qr.size}`"
      :width="size"
      :height="size"
      shape-rendering="crispEdges"
      role="img"
      :aria-label="label"
    >
      <path :d="path" fill="currentColor" />
    </svg>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { encode } from 'uqr'

const props = withDefaults(defineProps<{
  value: string
  /** Rendered size in px */
  size?: number
  label?: string
}>(), {
  size: 220,
  label: 'QR code',
})

const qr = computed(() => encode(props.value, { ecc: 'M', border: 0 }))

/** One square per dark module */
const path = computed(() => {
  let d = ''
  qr.value.data.forEach((row, y) => row.forEach((dark, x) => {
    if (dark) d += `M${x} ${y}h1v1h-1z`
  }))
  return d
})
</script>
