<!--
 A tool call the agent made, as a compact card:
  - Header: tool icon, name, what it ran on (command / file / ...), status
  - Expands to show the full input and output
  - Failures open by default; so does a call awaiting approval, which also shows Approve / Deny
-->
<template>
  <div
    :class="cn(
      'overflow-hidden rounded-xl border bg-card transition-colors',
      part.state === 'awaiting-approval' && 'border-status-attention/50 bg-status-attention/5',
      part.state === 'error' && 'border-destructive/30',
    )"
  >
    <!-- Header -->
    <button
      type="button"
      class="flex w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left transition-colors hover:bg-accent/50"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span class="grid size-7 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
        <component :is="toolIcon" size="15" />
      </span>
      <span class="flex min-w-0 flex-1 items-baseline gap-2">
        <span class="shrink-0 font-mono text-xs font-medium">{{ part.name }}</span>
        <span v-if="summary" class="truncate font-mono text-xs text-muted-foreground">{{ summary }}</span>
      </span>

      <!-- Status -->
      <span :class="cn('flex shrink-0 items-center gap-1.5 text-xs font-medium', status.class)">
        <span
          v-if="part.state === 'running'"
          class="size-3 rounded-full border-2 border-status-running/25 border-t-status-running motion-safe:animate-spin"
        />
        <component :is="status.icon" v-else size="14" />
        <span class="hidden sm:inline">{{ status.label }}</span>
      </span>
      <RiArrowDownSLine
        size="16"
        :class="cn('shrink-0 text-muted-foreground/70 transition-transform duration-200', open && 'rotate-180')"
      />
    </button>

    <!-- Details -->
    <div
      :class="cn(
        'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
        open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )"
      :inert="!open"
    >
      <div class="min-h-0 overflow-hidden">
        <div class="flex flex-col gap-3 border-t px-3 pt-2.5 pb-3">
          <section>
            <h4 class="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Input</h4>
            <pre class="max-h-60 overflow-auto rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap">{{ input }}</pre>
          </section>
          <section v-if="part.output">
            <h4 class="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Output</h4>
            <pre
              :class="cn(
                'max-h-60 overflow-auto rounded-lg px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap',
                part.state === 'error' ? 'bg-destructive/10 text-destructive' : 'bg-muted/60',
              )"
            >{{ part.output }}</pre>
          </section>
        </div>
      </div>
    </div>

    <!-- Approval -->
    <div
      v-if="part.state === 'awaiting-approval'"
      class="flex flex-col gap-2.5 border-t border-status-attention/30 px-3 py-2.5 sm:flex-row sm:items-center"
    >
      <p class="flex-1 text-sm text-muted-foreground">The agent is waiting for your go-ahead to run this.</p>
      <div class="flex gap-2">
        <Button variant="outline" size="sm" class="flex-1 sm:flex-none" @click="emit('deny')">
          <RiForbidLine />
          Deny
        </Button>
        <Button size="sm" class="flex-1 sm:flex-none" @click="emit('approve')">
          <RiCheckLine />
          Approve
        </Button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  RiArrowDownSLine,
  RiCheckLine,
  RiCheckboxCircleLine,
  RiCloseCircleLine,
  RiDatabase2Line,
  RiFileEditLine,
  RiForbidLine,
  RiPlugLine,
  RiShieldLine,
  RiTerminalBoxLine,
  RiToolsLine,
} from '@remixicon/vue'

import { cn } from '@/lib/utils'
import type { MessagePart, ToolState } from '@/services/messages'

import { Button } from '@/components/ui/button'

const props = defineProps<{
  part: Extract<MessagePart, { type: 'tool' }>
}>()

const emit = defineEmits<{
  approve: []
  deny: []
}>()

// Open by default when the user needs to see it
const open = ref(props.part.state === 'awaiting-approval' || props.part.state === 'error')

// TODO: Icons per tool once the harness reports its tool list
const toolIcon = computed(() => {
  const name = props.part.name
  if (name.includes('migration') || name.includes('sql')) return RiDatabase2Line
  if (name.includes('file') || name.includes('edit')) return RiFileEditLine
  if (name.includes('connect')) return RiPlugLine
  if (name.startsWith('run_')) return RiTerminalBoxLine
  return RiToolsLine
})

/** The one input that best says what this call did: a command, a path, ... */
const summary = computed(() => {
  const input = props.part.input
  const value = input.command ?? input.file ?? input.path ?? input.server ?? Object.values(input)[0]
  return typeof value === 'string' ? value : value === undefined ? '' : JSON.stringify(value)
})

const input = computed(() => {
  const entries = Object.entries(props.part.input)
  // A single command reads best as a command line
  if (entries.length === 1 && typeof entries[0]![1] === 'string') return entries[0]![1]
  return JSON.stringify(props.part.input, null, 2)
})

const statuses: Record<ToolState, { label: string, icon: unknown, class: string }> = {
  'running': { label: 'Running', icon: null, class: 'text-status-running' },
  'awaiting-approval': { label: 'Needs approval', icon: RiShieldLine, class: 'text-status-attention' },
  'done': { label: 'Done', icon: RiCheckboxCircleLine, class: 'text-status-done' },
  'error': { label: 'Failed', icon: RiCloseCircleLine, class: 'text-destructive' },
  'denied': { label: 'Denied', icon: RiForbidLine, class: 'text-muted-foreground' },
}
const status = computed(() => statuses[props.part.state])
</script>
