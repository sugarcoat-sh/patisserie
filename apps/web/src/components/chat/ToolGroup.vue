<!--
 A run of tool calls (and the thinking between them) as one line: "Ran 3 commands, read 4 files".
  - While it runs, the line says what's happening now, and the steps show
  - Once done, it folds to the summary; open it for each step, and a step for its details
  - A step waiting for approval is always shown, whatever the fold
 A run of one call is just that call's line.
-->
<template>
  <ToolMessagePart
    v-if="tools.length === 1 && steps.length === 1"
    :part="tools[0]!"
    @approve="emit('approve', steps[0]!.index)"
    @deny="emit('deny', steps[0]!.index)"
  />
  <div v-else class="flex flex-col">
    <button
      type="button"
      class="flex min-w-0 items-center gap-2 self-start rounded-lg px-2 py-1 text-left text-sm text-muted-foreground transition-colors hover:bg-accent/50 hover:text-foreground"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span
        v-if="running"
        class="size-3.5 shrink-0 rounded-full border-2 border-status-running/25 border-t-status-running motion-safe:animate-spin"
      />
      <RiStackLine v-else size="15" :class="cn('shrink-0', failed && 'text-destructive')" />
      <span class="truncate">{{ title }}</span>
      <span v-if="failed" class="shrink-0 text-xs text-destructive">{{ failed }} failed</span>
      <RiArrowRightSLine size="15" :class="cn('shrink-0 opacity-60 transition-transform duration-200', open && 'rotate-90')" />
    </button>

    <div
      :class="cn(
        'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
        open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )"
      :inert="!open"
    >
      <div class="min-h-0 overflow-hidden">
        <div v-if="open" class="mt-0.5 ml-[15px] flex flex-col border-l-2 border-border pl-2">
          <template v-for="step in steps" :key="step.index">
            <ToolMessagePart
              v-if="step.part.type === 'tool'"
              :part="step.part"
              @approve="emit('approve', step.index)"
              @deny="emit('deny', step.index)"
            />
            <ReasoningMessagePart v-else-if="step.part.text.trim()" :text="step.part.text" :duration-ms="step.part.durationMs" class="px-2 py-1" />
          </template>
        </div>
      </div>
    </div>

    <!-- Waiting on the user: shown even while the run is folded -->
    <template v-if="!open">
      <template v-for="step in waiting" :key="step.index">
        <ToolMessagePart
          :part="step.part as ToolPart"
          class="mt-1"
          @approve="emit('approve', step.index)"
          @deny="emit('deny', step.index)"
        />
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiArrowRightSLine, RiStackLine } from '@remixicon/vue'

import { describeTool, summarizeTools, type Step } from '@/lib/tool-summary'
import { cn } from '@/lib/utils'
import type { ToolPart } from '@/services/messages'

import ToolMessagePart from '@/components/chat/message-parts/ToolMessagePart.vue'
import ReasoningMessagePart from '@/components/chat/message-parts/ReasoningMessagePart.vue'

const props = defineProps<{
  steps: Step[]
  tools: ToolPart[]
  /** Open to start with (the run still going at the end of the conversation) */
  defaultOpen?: boolean
}>()

const emit = defineEmits<{
  approve: [index: number]
  deny: [index: number]
}>()

const running = computed(() => props.tools.some((tool) => tool.state === 'running'))
const failed = computed(() => props.tools.filter((tool) => tool.state === 'error').length)
const waiting = computed(() => props.steps.filter((step) => step.part.type === 'tool' && step.part.state === 'awaiting-approval'))

/** What it's doing now while it runs; what it did once it's done */
const title = computed(() => {
  const current = [...props.tools].reverse().find((tool) => tool.state === 'running')
  if (!current) return summarizeTools(props.tools)
  const { verb, target } = describeTool(current)
  return `${verb} ${target}`.trim()
})

const open = ref(props.defaultOpen ?? false)
// A run that was open because it was still going folds away once it's done (unless it failed)
watch(running, (now, before) => {
  if (before && !now && !failed.value) open.value = false
})
</script>
