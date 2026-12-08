<!--
 Something meshd told the user, shown its own way. `container_rebuilt`: the thread's container was lost
 (removed outside its server, say), so its server started a new one and gave it the conversation. The
 agent carries on from there; the text says what was kept (the thread's folder) and what wasn't
-->
<template>
  <div class="flex max-w-xl items-start gap-3 self-start rounded-xl border bg-card px-3 py-2.5 text-sm">
    <span class="grid size-9 shrink-0 place-items-center rounded-lg bg-status-attention/10 text-status-attention">
      <RiRestartLine size="18" />
    </span>
    <span class="flex min-w-0 flex-1 flex-col gap-0.5">
      <span class="text-foreground">Picked up in a fresh container</span>
      <span class="text-muted-foreground">{{ part.text }}</span>
    </span>
  </div>
</template>

<script setup lang="ts">
import { RiRestartLine } from '@remixicon/vue'

import type { NoticePart } from '@/services/messages'

defineProps<{
  part: NoticePart
}>()
</script>
