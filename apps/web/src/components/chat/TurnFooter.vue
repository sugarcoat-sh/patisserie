<!-- Under a finished turn: how long the agent worked, and why it stopped if it didn't finish -->
<template>
  <div class="flex flex-col gap-1 text-sm">
    <span v-if="!hideDuration" class="text-muted-foreground">{{ label }}</span>
    <span v-if="turn.status === 'failed' && turn.error" class="whitespace-pre-wrap text-destructive">{{ turn.error }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { formatDuration } from '@/lib/format'
import type { Message } from '@/services/messages'

const props = defineProps<{
  turn: NonNullable<Message['turn']>
  /** Said elsewhere (the folded steps' line): only why it stopped */
  hideDuration?: boolean
}>()

const label = computed(() => {
  const duration = formatDuration(props.turn.durationMs)
  switch (props.turn.status) {
    case 'completed': return `Worked for ${duration}`
    case 'interrupted': return `Stopped after ${duration}`
    case 'failed': return `Failed after ${duration}`
  }
})
</script>
