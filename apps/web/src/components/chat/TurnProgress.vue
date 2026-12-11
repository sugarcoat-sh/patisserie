<!--
 One line under the conversation while the agent works on the latest message. It moves through the
 stages in place rather than adding messages: uploading attachments, setting up the environment, starting the harness,
 sending the request, then working (with a running timer).
-->
<template>
  <div class="flex items-center gap-2 text-sm text-muted-foreground" role="status" aria-live="polite">
    <span class="size-1.5 shrink-0 animate-pulse rounded-full bg-brand motion-reduce:animate-none" />
    <span class="text-shimmer">{{ label }}</span>
    <span v-if="progress.stage !== 'working'" class="tabular-nums opacity-70">{{ elapsed }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'
import type { HarnessId } from '@patisserie/core'

import { formatBytes, formatDuration } from '@/lib/format'
import { HARNESS_NAMES } from '@/services/composer'
import type { Progress } from '@/services/messages'

const props = defineProps<{
  progress: Progress
  harness?: HarnessId
}>()

const now = ref(Date.now())
const ticker = setInterval(() => (now.value = Date.now()), 1000)
onBeforeUnmount(() => clearInterval(ticker))

const elapsed = computed(() => formatDuration(now.value - props.progress.since))

const label = computed(() => {
  switch (props.progress.stage) {
    case 'uploading': return `Uploading ${formatBytes(props.progress.loaded)} of ${formatBytes(props.progress.total)}`
    case 'setup': return 'Setting up environment'
    case 'starting': return `Starting ${props.harness ? HARNESS_NAMES[props.harness] : 'the agent'}`
    case 'requesting': return 'Sending request'
    case 'approval': return 'Waiting for you'
    case 'working': return `Working for ${elapsed.value}`
    case 'compacting': return 'Compacting the conversation'
  }
})
</script>
