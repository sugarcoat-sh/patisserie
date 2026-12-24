<!--
 The composer's microphone: tap to dictate into the draft, tap again to stop (services/dictation.ts).
  - The first time, it says what it takes (a download, once) and asks. The download goes on with that
    closed: the button shows how far it is
  - While listening it's tinted, with a ring that moves with the voice, so it's plain that it hears
-->
<template>
  <Popover :open="open" @update:open="onToggle">
    <PopoverTrigger as-child>
      <button
        type="button"
        :class="cn(
          'relative grid size-9 shrink-0 place-items-center rounded-full transition-colors',
          on ? 'bg-brand/15 text-brand hover:bg-brand/25' : 'text-muted-foreground hover:bg-accent hover:text-accent-foreground',
        )"
        :aria-label="label"
        :title="label"
        :disabled="state === 'finishing' && !dictation.slow.value"
      >
        <span v-if="on" aria-hidden="true" class="absolute inset-0 rounded-full ring-brand/30 transition-shadow duration-100" :style="{ boxShadow: `0 0 0 ${Math.round(dictation.level.value * 6)}px var(--tw-ring-color)` }" />
        <svg v-if="state === 'downloading'" viewBox="0 0 36 36" aria-hidden="true" class="absolute inset-0 -rotate-90 text-brand">
          <circle cx="18" cy="18" r="16" fill="none" stroke="currentColor" stroke-width="2" pathLength="1" stroke-dasharray="1" :stroke-dashoffset="1 - dictation.progress.value" />
        </svg>
        <RiLoader4Line v-if="state === 'starting' || state === 'finishing'" size="18" class="animate-spin" />
        <RiMicFill v-else-if="on" size="18" />
        <RiMicLine v-else size="18" />
      </button>
    </PopoverTrigger>
    <PopoverContent align="end" class="w-80 max-w-[calc(100vw-1rem)] text-sm" aria-label="Dictation">
      <div ref="content" class="flex flex-col gap-3">
        <p class="font-medium">{{ dictation.downloaded.value ? 'Dictation is ready' : 'Dictate your messages' }}</p>
        <p class="text-muted-foreground">
          <template v-if="dictation.downloaded.value">Tap the microphone and speak. Tap it again when you’re done.</template>
          <template v-else>Your voice is turned into text on this device and isn’t sent anywhere. That takes a speech model: a {{ size }} download, once. English only.</template>
        </p>
        <template v-if="state === 'downloading'">
          <div class="h-1.5 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label="Downloading the speech model" :aria-valuenow="percent" aria-valuemin="0" aria-valuemax="100">
            <div class="h-full rounded-full bg-brand transition-[width]" :style="{ width: `${percent}%` }" />
          </div>
          <div class="flex items-center justify-between">
            <span class="text-muted-foreground tabular-nums">{{ percent < 100 ? `${percent}% of ${size}` : 'Getting it ready…' }}</span>
            <Button variant="ghost" size="sm" @click="dictation.cancelDownload()">Cancel</Button>
          </div>
        </template>
        <Button v-else-if="dictation.downloaded.value" size="sm" @click="begin"><RiMicLine /> Start dictating</Button>
        <Button v-else size="sm" @click="dictation.download()"><RiDownloadLine /> Download</Button>
        <p v-if="dictation.error.value" class="text-destructive" role="alert">{{ dictation.error.value }}</p>
      </div>
    </PopoverContent>
  </Popover>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { RiDownloadLine, RiLoader4Line, RiMicFill, RiMicLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'

import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

const emit = defineEmits<{
  /** The user wants to speak */
  start: []
  stop: []
}>()

const { dictation } = useAppService()
const state = dictation.state
const on = computed(() => state.value === 'listening')
const size = `${Math.round(dictation.bytes / 1024 ** 2)} MB`
const percent = computed(() => Math.floor(dictation.progress.value * 100))
const label = computed(() => {
  if (state.value === 'downloading') return `Getting dictation ready: ${percent.value}%`
  if (state.value === 'finishing') return 'Skip the last words'
  return on.value || state.value === 'starting' ? 'Stop dictating' : 'Dictate'
})

const open = ref(false)
// Its button is another one with each step: the keyboard's focus goes along, or it would fall out of here
const content = ref<HTMLElement | null>(null)
watch(state, () => nextTick(() => {
  if (open.value && !content.value?.contains(document.activeElement)) content.value?.querySelector('button')?.focus()
}))
const begin = () => {
  open.value = false
  emit('start')
}
const onToggle = (wanted: boolean) => {
  if (!wanted) open.value = false
  else if (on.value || state.value === 'starting') emit('stop')
  else if (state.value === 'finishing') dictation.giveUp()
  else if (state.value === 'off' && dictation.downloaded.value) emit('start')
  else if (state.value === 'off' || state.value === 'downloading') open.value = true
}
</script>
