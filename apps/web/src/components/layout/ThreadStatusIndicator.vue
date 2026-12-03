<!--
 A thread's status as a small dot (or a spinner while running).
 Sized to fit a 20px line; see src/lib/thread-status.ts for the meanings.
 Reads the thread's server so an unreachable server shows on every thread on it, and the threads its
 agent started, so one of those waiting for the user shows here (they aren't listed themselves).
-->
<template>
  <span class="inline-grid size-5 shrink-0 place-items-center">
    <!-- Running: spinner -->
    <span
      v-if="displayStatus === 'running'"
      class="size-3.5 rounded-full border-2 border-status-running/25 border-t-status-running motion-safe:animate-spin"
    />
    <!-- Everything else: dot, with a pulsing ring when it wants the user's eye -->
    <span v-else class="relative grid size-2.5 place-items-center">
      <span
        v-if="threadStatusPulses(thread, server, waitingBelow)"
        :class="cn('absolute inset-0 animate-status-pulse rounded-full', status.fill)"
      />
      <span :class="cn('relative size-2.5 rounded-full', status.fill, status.dot)" />
    </span>
    <span class="sr-only">{{ threadStatusLabel(thread, server, waitingBelow) }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { cn } from '@/lib/utils'
import { threadDisplayStatus, threadStatuses, threadStatusLabel, threadStatusPulses } from '@/lib/thread-status'
import { useAppService } from '@/services/app'
import type { Thread } from '@/services/threads'

const props = defineProps<{
  thread: Thread
}>()

const { servers, threads } = useAppService()

const server = computed(() => servers.get(props.thread.serverId))
const waitingBelow = computed(() => threads.waitingBelow.value.has(props.thread.id))
const displayStatus = computed(() => threadDisplayStatus(props.thread, server.value, waitingBelow.value))
const status = computed(() => threadStatuses[displayStatus.value])
</script>
