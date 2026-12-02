<!--
 One tool call, as one quiet line: what it did and to what ("Ran npm test", "Edited …/src/a.ts"),
 how long it took, and how it ended. Expands to what matters for its kind:
  - Commands: the output, as a terminal shows it
  - Edits: the diff
  - Reads: what was read
  - Plans: the steps
  - Anything else: its input and output
 A call waiting for approval is highlighted and open, with Approve / Deny; a failed one opens too.
-->
<template>
  <div
    :class="cn(
      'rounded-lg transition-colors',
      part.state === 'awaiting-approval' && 'border border-status-attention/50 bg-status-attention/5',
    )"
  >
    <button
      type="button"
      class="group/tool flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1 text-left text-sm transition-colors hover:bg-accent/50"
      :aria-expanded="open"
      @click="open = !open"
    >
      <component :is="icon" size="15" :class="cn('shrink-0', part.state === 'error' ? 'text-destructive' : 'text-muted-foreground')" />
      <span class="flex min-w-0 flex-1 items-baseline gap-1.5">
        <span :class="cn('shrink-0 text-muted-foreground', running && 'text-shimmer')">{{ line.verb }}</span>
        <span v-if="line.target" :class="cn('truncate', line.mono && 'font-mono text-[13px]')" :title="line.path ?? line.target">{{ line.target }}</span>
      </span>
      <span class="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
        <span v-if="part.exitCode !== undefined && part.exitCode !== 0" class="font-mono text-destructive">exit {{ part.exitCode }}</span>
        <span v-if="duration" class="hidden tabular-nums sm:inline">{{ duration }}</span>
        <span
          v-if="part.state === 'running'"
          class="size-3 rounded-full border-2 border-status-running/25 border-t-status-running motion-safe:animate-spin"
        />
        <RiShieldLine v-else-if="part.state === 'awaiting-approval'" size="14" class="text-status-attention" />
        <RiCloseCircleLine v-else-if="part.state === 'error'" size="14" class="text-destructive" />
        <RiForbidLine v-else-if="part.state === 'denied'" size="14" />
      </span>
      <RiArrowRightSLine size="15" :class="cn('shrink-0 text-muted-foreground/60 transition-transform duration-200', open && 'rotate-90')" />
    </button>

    <div
      :class="cn(
        'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
        open ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )"
      :inert="!open"
    >
      <div class="min-h-0 overflow-hidden">
        <div v-if="open" class="flex flex-col gap-2 pt-1 pr-1 pb-2 pl-8">
          <!-- Command -->
          <template v-if="kind === 'command'">
            <pre class="overflow-x-auto rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs whitespace-pre-wrap"><span class="text-muted-foreground select-none">$ </span>{{ part.input.command }}</pre>
            <TerminalOutput v-if="part.output" :text="part.output" :error="part.state === 'error'" />
            <p v-else-if="!running" class="text-xs text-muted-foreground">No output</p>
          </template>

          <!-- Edit -->
          <template v-else-if="kind === 'edit'">
            <template v-for="change in changes" :key="change.path">
              <button type="button" class="self-start font-mono text-xs text-brand hover:underline" @click="openFile(change.path)">{{ change.path }}</button>
              <DiffView v-if="change.diff" :diff="change.diff" />
              <DiffView v-else-if="before !== undefined || after !== undefined" :before="before" :after="after" />
            </template>
            <pre v-if="part.output" class="max-h-40 overflow-auto rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs whitespace-pre-wrap">{{ part.output }}</pre>
          </template>

          <!-- Read -->
          <template v-else-if="kind === 'read' && line.path">
            <button type="button" class="self-start font-mono text-xs text-brand hover:underline" @click="openFile(line.path)">{{ line.path }}</button>
            <pre v-if="part.output" class="max-h-60 overflow-auto rounded-lg bg-muted/60 px-3 py-2 font-mono text-xs whitespace-pre-wrap">{{ part.output }}</pre>
          </template>

          <!-- Plan -->
          <ul v-else-if="kind === 'plan' && part.steps" class="flex flex-col gap-1 text-sm">
            <li v-for="(step, index) in part.steps" :key="index" class="flex items-start gap-2">
              <RiCheckboxCircleFill v-if="step.status === 'done'" size="15" class="mt-0.5 shrink-0 text-status-done" />
              <RiLoader4Line v-else-if="step.status === 'in_progress'" size="15" class="mt-0.5 shrink-0 text-status-running motion-safe:animate-spin" />
              <RiCheckboxBlankCircleLine v-else size="15" class="mt-0.5 shrink-0 text-muted-foreground" />
              <span :class="step.status === 'done' && 'text-muted-foreground line-through'">{{ step.text }}</span>
            </li>
          </ul>

          <!-- Anything else -->
          <template v-else>
            <section v-if="input">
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
          </template>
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
import { computed, ref, watch } from 'vue'
import {
  RiArrowRightSLine,
  RiCheckboxBlankCircleLine,
  RiCheckboxCircleFill,
  RiCheckLine,
  RiCloseCircleLine,
  RiFileEditLine,
  RiFileTextLine,
  RiForbidLine,
  RiGlobalLine,
  RiListCheck3,
  RiLoader4Line,
  RiNodeTree,
  RiSearchLine,
  RiShieldLine,
  RiTerminalBoxLine,
  RiToolsLine,
} from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { formatDuration } from '@/lib/format'
import { describeTool, kindOf } from '@/lib/tool-summary'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { ToolKind, ToolPart } from '@/services/messages'

import { Button } from '@/components/ui/button'
import DiffView from '@/components/chat/DiffView.vue'
import TerminalOutput from '@/components/chat/TerminalOutput.vue'

const props = defineProps<{
  part: ToolPart
}>()

const emit = defineEmits<{
  approve: []
  deny: []
}>()

const app = useAppService()
const threadId = useThreadId()

const kind = computed(() => kindOf(props.part))
const line = computed(() => describeTool(props.part))
const running = computed(() => props.part.state === 'running')

// Open when the user needs to see it; a failure closes again once dealt with
const open = ref(props.part.state === 'awaiting-approval' || props.part.state === 'error')
watch(() => props.part.state, (state) => {
  if (state === 'awaiting-approval' || state === 'error') open.value = true
})

const icons: Record<ToolKind, unknown> = {
  command: RiTerminalBoxLine,
  read: RiFileTextLine,
  edit: RiFileEditLine,
  search: RiSearchLine,
  web: RiGlobalLine,
  plan: RiListCheck3,
  subagent: RiNodeTree,
  tool: RiToolsLine,
}
const icon = computed(() => icons[kind.value])

const duration = computed(() => (props.part.durationMs !== undefined && props.part.durationMs >= 1000 ? formatDuration(props.part.durationMs) : ''))

const changes = computed(() => props.part.changes ?? [{ path: line.value.path ?? '', op: 'modify' as const }])
const str = (value: unknown) => (typeof value === 'string' ? value : undefined)
/** Claude's edits carry the text they replaced; a write, what it wrote */
const before = computed(() => str(props.part.input.old_string))
const after = computed(() => str(props.part.input.new_string) ?? str(props.part.input.content))

const input = computed(() => {
  const entries = Object.entries(props.part.input)
  if (!entries.length) return ''
  // A single string reads best as itself
  if (entries.length === 1 && typeof entries[0]![1] === 'string') return entries[0]![1]
  return JSON.stringify(props.part.input, null, 2)
})

const openFile = (path: string) => {
  if (threadId?.value && path) app.files.open(threadId.value, path)
}
</script>
