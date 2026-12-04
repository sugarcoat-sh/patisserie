<!--
 One line under the conversation, below any turn in progress: what the agent left running in the
 background (a monitor, a background command or subagent). Any of them may wake it to start a turn
 of its own, so the thread isn't quite done while they run.
-->
<template>
  <div class="flex min-w-0 items-center gap-2 text-sm text-muted-foreground" role="status">
    <RiPulseLine size="15" class="shrink-0" />
    <span class="shrink-0">{{ tasks.length === 1 ? 'Running in the background:' : `${tasks.length} running in the background:` }}</span>
    <span class="truncate opacity-80" :title="names">{{ names }}</span>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RiPulseLine } from '@remixicon/vue'
import type { BackgroundTask } from '@patisserie/core'

const props = defineProps<{
  tasks: BackgroundTask[]
}>()

const names = computed(() => props.tasks.map((task) => task.description || task.kind).join(', '))
</script>
