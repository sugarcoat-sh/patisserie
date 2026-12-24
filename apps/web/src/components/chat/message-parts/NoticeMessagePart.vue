<!--
 Something meshd told the user, shown its own way.
  - `container_rebuilt`: the thread's container was lost (removed outside its server, say), so its server
    started a new one and gave it the conversation. The agent carries on from there; the text says what
    was kept (the thread's folder) and what wasn't
  - `compacted`: the conversation was summarized to free up context. A rule across the conversation,
    since what's above it is now only the agent's summary to it: how much it took the context from and
    to, and what started it. While it's being compacted, it says so; if it couldn't be, why
  - `lint`: what the server's linting found in the lines the turn wrote, or why it couldn't look
-->
<template>
  <div
    v-if="part.code === 'compacted'"
    class="flex items-center gap-3 text-xs text-muted-foreground"
    role="separator"
    :aria-label="title"
  >
    <span class="h-px flex-1 bg-border" />
    <span :class="cn('flex min-w-0 max-w-[85%] items-center gap-1.5', part.state === 'error' && 'text-status-attention')">
      <span
        v-if="part.state === 'working'"
        class="size-3 shrink-0 rounded-full border-2 border-current/25 border-t-current motion-safe:animate-spin"
      />
      <RiErrorWarningLine v-else-if="part.state === 'error'" size="14" class="shrink-0" />
      <RiContractUpDownLine v-else size="14" class="shrink-0" />
      <span class="truncate" :title="part.state === 'error' ? part.text : undefined">{{ title }}</span>
      <span v-if="detail" class="shrink-0 opacity-80">· {{ detail }}</span>
    </span>
    <span class="h-px flex-1 bg-border" />
  </div>

  <details v-else-if="part.code === 'lint' && part.lint?.length" class="group max-w-xl self-start rounded-xl border bg-card text-sm">
    <summary class="flex min-h-11 cursor-pointer list-none items-center gap-2 px-3 py-2 [&::-webkit-details-marker]:hidden">
      <RiErrorWarningLine size="16" class="shrink-0 text-status-attention" />
      <span class="min-w-0 flex-1">{{ lintTitle }}</span>
      <RiArrowRightSLine size="16" class="shrink-0 text-muted-foreground transition-transform duration-200 group-open:rotate-90 motion-reduce:transition-none" />
    </summary>
    <ul class="flex flex-col gap-2 border-t px-3 py-2.5">
      <li v-for="finding in part.lint" :key="`${finding.path}:${finding.line}:${finding.rule}`" class="flex flex-col gap-0.5 wrap-anywhere">
        <span>{{ finding.message }}</span>
        <span class="font-mono text-xs text-muted-foreground">{{ finding.path }}:{{ finding.line }} · {{ finding.rule }}</span>
      </li>
    </ul>
  </details>

  <p v-else-if="part.code === 'lint'" class="flex items-start gap-2 text-sm text-muted-foreground wrap-anywhere">
    <RiErrorWarningLine size="16" class="mt-0.5 shrink-0" />
    {{ part.text }}
  </p>

  <div v-else class="flex max-w-xl items-start gap-3 self-start rounded-xl border bg-card px-3 py-2.5 text-sm">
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
import { computed } from 'vue'
import { RiArrowRightSLine, RiContractUpDownLine, RiErrorWarningLine, RiRestartLine } from '@remixicon/vue'

import { formatTokens } from '@/lib/usage'
import { cn } from '@/lib/utils'
import type { NoticePart } from '@/services/messages'

const props = defineProps<{
  part: NoticePart
}>()

/** The first line of what it says, which has how many there were in all */
const lintTitle = computed(() => props.part.text.split('\n')[0]!.replace(/:$/, ''))

const title = computed(() => {
  if (props.part.state === 'working') return 'Compacting the conversation…'
  if (props.part.state === 'error') return props.part.text
  const { before, after } = props.part.compaction ?? {}
  return before !== undefined && after !== undefined
    ? `Compacted the conversation, ${formatTokens(before)} → ${formatTokens(after)} tokens`
    : 'Compacted the conversation'
})

/** What started it */
const detail = computed(() => {
  if (props.part.state === 'error') return ''
  switch (props.part.compaction?.trigger) {
    case 'auto': return props.part.state === 'working' ? 'the context is full' : 'the context was full'
    case 'idle': return 'before the cache expired'
    case 'manual': return props.part.state === 'working' ? '' : 'as asked'
    default: return ''
  }
})
</script>
