<!--
 Camera QR scanner. Emits `detected` with the first code it reads.
  - Uses the browser's BarcodeDetector where available, otherwise jsQR (loaded only when needed)
  - Prefers the back camera; handles denied / missing cameras with a clear message
  - Stops the camera when unmounted or once a code is found
-->
<template>
  <div class="relative aspect-square w-full overflow-hidden rounded-2xl bg-neutral-900">
    <video
      ref="video"
      class="size-full object-cover"
      :class="state === 'scanning' ? 'opacity-100' : 'opacity-0'"
      muted
      playsinline
    />

    <!-- Viewfinder -->
    <div v-if="state === 'scanning'" class="pointer-events-none absolute inset-[14%] rounded-2xl">
      <span v-for="corner in corners" :key="corner" :class="cn('absolute size-8 border-white', corner)" />
      <span class="absolute inset-x-3 top-1/2 h-0.5 animate-pulse rounded-full bg-white/60" />
    </div>

    <!-- Status -->
    <div
      v-if="state !== 'scanning'"
      class="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center text-sm text-white/80"
    >
      <template v-if="state === 'starting'">
        <span class="size-6 animate-spin rounded-full border-2 border-white/25 border-t-white" />
        Starting the camera…
      </template>
      <template v-else>
        <RiCameraOffLine size="28" class="text-white/60" />
        <p>{{ errorMessage }}</p>
        <Button v-if="state === 'denied'" variant="secondary" size="sm" @click="start">Try again</Button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { RiCameraOffLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'

import { Button } from '@/components/ui/button'

const emit = defineEmits<{
  detected: [value: string]
}>()

const video = ref<HTMLVideoElement | null>(null)
const state = ref<'starting' | 'scanning' | 'denied' | 'unavailable'>('starting')
const errorMessage = ref('')

const corners = [
  'top-0 left-0 rounded-tl-2xl border-t-[3px] border-l-[3px]',
  'top-0 right-0 rounded-tr-2xl border-t-[3px] border-r-[3px]',
  'bottom-0 left-0 rounded-bl-2xl border-b-[3px] border-l-[3px]',
  'right-0 bottom-0 rounded-br-2xl border-r-[3px] border-b-[3px]',
]

let stream: MediaStream | null = null
let frame = 0
let stopped = false

type Detect = (source: HTMLVideoElement) => Promise<string | null>

/** Native BarcodeDetector when the browser has it, else jsQR on a downscaled frame */
const createDetector = async (): Promise<Detect> => {
  const Native = (window as unknown as { BarcodeDetector?: new (options: { formats: string[] }) => { detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]> } }).BarcodeDetector
  if (Native) {
    const detector = new Native({ formats: ['qr_code'] })
    return async (source) => (await detector.detect(source))[0]?.rawValue ?? null
  }

  const { default: jsQR } = await import('jsqr')
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })!
  return async (source) => {
    const scale = Math.min(1, 640 / Math.max(source.videoWidth, source.videoHeight))
    canvas.width = Math.round(source.videoWidth * scale)
    canvas.height = Math.round(source.videoHeight * scale)
    context.drawImage(source, 0, 0, canvas.width, canvas.height)
    const image = context.getImageData(0, 0, canvas.width, canvas.height)
    return jsQR(image.data, image.width, image.height, { inversionAttempts: 'dontInvert' })?.data ?? null
  }
}

const stop = () => {
  stopped = true
  cancelAnimationFrame(frame)
  stream?.getTracks().forEach((track) => track.stop())
  stream = null
}

const start = async () => {
  stopped = false
  state.value = 'starting'

  if (!navigator.mediaDevices?.getUserMedia) {
    state.value = 'unavailable'
    errorMessage.value = 'This browser can’t use the camera. Pair with a code instead.'
    return
  }

  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false })
  } catch (error) {
    const denied = error instanceof DOMException && (error.name === 'NotAllowedError' || error.name === 'SecurityError')
    state.value = denied ? 'denied' : 'unavailable'
    errorMessage.value = denied
      ? 'Camera access was blocked. Allow it in your browser’s settings, or pair with a code instead.'
      : 'No camera was found. Pair with a code instead.'
    return
  }

  const el = video.value
  if (!el || stopped) return stop()
  el.srcObject = stream
  await el.play()
  state.value = 'scanning'

  const detect = await createDetector()
  let last = 0
  const tick = async (time: number) => {
    if (stopped) return
    // ~8 scans a second is plenty and keeps phones cool
    if (time - last > 120 && el.readyState >= el.HAVE_ENOUGH_DATA) {
      last = time
      const value = await detect(el).catch(() => null)
      if (value && !stopped) {
        stop()
        navigator.vibrate?.(20)
        emit('detected', value)
        return
      }
    }
    frame = requestAnimationFrame(tick)
  }
  frame = requestAnimationFrame(tick)
}

onMounted(start)
onBeforeUnmount(stop)
</script>
