<!--
 A floating card, top right of the conversation, with the agents this thread set going:
  - Threads its agent started (`meshd spawn-thread`): each with its status, where it runs and its
    latest reply. Open one to go to it (it shows the way back here); browse its folder's files. This is
    the way to them: they aren't in the thread list (one waiting for the user shows on this one there)
  - Subagents inside this thread (Claude's Task tool), with what each was asked and whether it's done
  - What its agent left running in the background (a monitor, a background command): only while it runs
 Folded to a pill ("3 agents · 1 running") until opened, and opened by itself when something new
 starts, so it's seen going. Nothing shows when there are none.
-->
<template>
  <div v-if="entries.length" class="pointer-events-auto flex flex-col items-end gap-2">
    <button
      type="button"
      class="flex items-center gap-2 rounded-full bg-background/85 px-3 py-1.5 text-sm shadow-xs ring-1 ring-border backdrop-blur transition-colors hover:bg-accent"
      :aria-expanded="open"
      @click="open = !open"
    >
      <span
        v-if="running"
        class="size-3 rounded-full border-2 border-status-running/25 border-t-status-running motion-safe:animate-spin"
      />
      <RiNodeTree v-else size="15" class="text-muted-foreground" />
      <span>{{ counts }}</span>
      <span v-if="running" class="text-muted-foreground">· {{ running }} running</span>
      <span v-if="attention" class="text-status-attention">· {{ attention }} waiting</span>
      <RiArrowDownSLine size="15" :class="cn('text-muted-foreground transition-transform duration-200', open && 'rotate-180')" />
    </button>

    <Transition
      enter-active-class="transition duration-150 ease-out"
      leave-active-class="transition duration-100 ease-in"
      enter-from-class="opacity-0 -translate-y-1"
      leave-to-class="opacity-0 -translate-y-1"
    >
      <section
        v-if="open"
        class="flex max-h-[min(60vh,32rem)] w-[min(22rem,calc(100vw-1.5rem))] flex-col overflow-hidden rounded-2xl border bg-popover/95 text-popover-foreground shadow-xl backdrop-blur"
        aria-label="Agents and tasks this thread started"
      >
        <ul class="flex flex-col divide-y overflow-y-auto">
          <li v-for="entry in entries" :key="entry.id" class="flex flex-col gap-1.5 px-3 py-2.5">
            <div class="flex min-w-0 items-center gap-2">
              <span :class="cn('size-2 shrink-0 rounded-full', dot[entry.status])" :title="entry.status" />
              <span class="min-w-0 flex-1 truncate text-sm font-medium" :title="entry.title">{{ entry.title }}</span>
              <button
                v-if="entry.folderOf"
                type="button"
                class="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
                :title="`Browse its files${entry.where ? ` on ${entry.where}` : ''}`"
                :aria-label="`Browse the files of ${entry.title}`"
                @click="app.files.browse(entry.folderOf)"
              >
                <RiFolderOpenLine size="15" />
              </button>
              <button
                v-if="entry.threadId"
                type="button"
                class="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground"
                :aria-label="`Open ${entry.title}`"
                title="Open the thread"
                @click="openThread(entry.threadId)"
              >
                <RiArrowRightUpLine size="15" />
              </button>
            </div>
            <p class="flex items-center gap-1.5 pl-4 text-xs text-muted-foreground">
              <component :is="icon[entry.kind]" size="12" class="shrink-0" />
              <span class="truncate">{{ entry.kind === 'thread' ? `Thread${entry.where ? ` on ${entry.where}` : ''}` : kindLabel[entry.kind] }} · {{ statusLabel[entry.status] }}</span>
            </p>
            <p v-if="entry.detail" class="line-clamp-3 pl-4 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground/90">{{ entry.detail }}</p>
          </li>
        </ul>
      </section>
    </Transition>
  </div>
</template>

<script lang="ts">
/** Per thread, the entries the card has already seen, so only new ones open it: for this app session */
const seen = new Map<string, Set<string>>()
</script>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiArrowDownSLine, RiArrowRightUpLine, RiChat3Line, RiFolderOpenLine, RiNodeTree, RiPulseLine, RiSparklingLine, RiTerminalBoxLine } from '@remixicon/vue'
import type { BackgroundTask } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { ToolPart } from '@/services/messages'
import type { Thread, ThreadStatus } from '@/services/threads'

const props = defineProps<{
  thread: Thread
}>()

const app = useAppService()
const open = ref(false)

type Kind = 'thread' | 'subagent' | 'monitor' | 'command' | 'task'

type Entry = {
  id: string
  kind: Kind
  title: string
  status: ThreadStatus
  detail: string
  /** A thread to go to */
  threadId?: string
  /** The thread whose folder its files are in */
  folderOf?: string
  where?: string
}

const toolStatus: Record<ToolPart['state'], ThreadStatus> = { running: 'running', 'awaiting-approval': 'attention', done: 'done', error: 'error', denied: 'error' }

const entries = computed((): Entry[] => {
  const threads = (props.thread.meta?.children ?? []).map((child): Entry => {
    const known = app.threads.get(child.threadId)
    return {
      id: child.threadId,
      kind: 'thread',
      title: known?.name || child.title,
      status: known?.status ?? 'running',
      detail: known?.meta?.preview ?? 'Starting…',
      threadId: child.threadId,
      folderOf: known && known.meta ? child.threadId : undefined,
      where: known ? app.servers.get(known.serverId)?.name : app.servers.get(child.node)?.name,
    }
  })
  const subagents = app.messages.activePath(props.thread.id)
    .flatMap((message) => message.parts)
    .filter((part): part is ToolPart => part.type === 'tool' && part.kind === 'subagent')
    .map((part, index): Entry => ({
      id: part.id ?? `subagent-${index}`,
      kind: 'subagent',
      title: String(part.input.description ?? part.input.subagent_type ?? 'Subagent'),
      status: toolStatus[part.state],
      detail: typeof part.input.prompt === 'string' ? part.input.prompt : part.output ?? '',
      folderOf: props.thread.meta ? props.thread.id : undefined,
    }))
  const background = props.thread.meta?.background ?? []
  // A subagent sent to the background has its tool call answered at once, so it reads as done; the
  // task Claude Code reports for it (by the same description: it gives no tool call id) says it's still going
  for (const task of background) {
    if (task.kind !== 'local_agent') continue
    const subagent = subagents.find((entry) => entry.title === task.description)
    if (subagent) subagent.status = 'running'
  }
  const tasks = background
    .filter((task) => task.kind !== 'local_agent' || !subagents.some((entry) => entry.title === task.description))
    .map((task): Entry => ({
      id: `background:${task.id}`,
      kind: backgroundKind(task),
      title: task.description || task.kind,
      status: 'running',
      detail: '',
    }))
  return [...threads, ...subagents, ...tasks]
})

const backgroundKind = (task: BackgroundTask): Kind => {
  if (task.kind === 'monitor') return 'monitor'
  if (task.kind === 'local_bash') return 'command'
  if (task.kind === 'local_agent') return 'subagent'
  return 'task'
}

const running = computed(() => entries.value.filter((entry) => entry.status === 'running').length)

/** "2 agents · 1 monitor": what's in the card, by sort */
const counts = computed(() => {
  const count = (kinds: Kind[]) => entries.value.filter((entry) => kinds.includes(entry.kind)).length
  const nouns: [number, string][] = [
    [count(['thread', 'subagent']), 'agent'],
    [count(['monitor']), 'monitor'],
    [count(['command']), 'command'],
    [count(['task']), 'task'],
  ]
  return nouns.filter(([n]) => n).map(([n, noun]) => `${n} ${noun}${n === 1 ? '' : 's'}`).join(' · ')
})

// Opens by itself when something starts: a new entry that's running. What each thread had when it was
// first shown here is taken as known (it's been going a while, or was opened before), as is what
// arrives in its history later (done by then), so switching threads doesn't pop it open
watch(
  () => [props.thread.id, entries.value.map((entry) => `${entry.id}\n${entry.status}`)] as const,
  ([threadId]) => {
    const known = seen.get(threadId)
    if (!known) {
      seen.set(threadId, new Set(entries.value.map((entry) => entry.id)))
      return
    }
    const fresh = entries.value.filter((entry) => !known.has(entry.id))
    for (const entry of fresh) known.add(entry.id)
    if (fresh.some((entry) => entry.status === 'running' || entry.status === 'attention')) open.value = true
  },
  { immediate: true },
)
const attention = computed(() => entries.value.filter((entry) => entry.status === 'attention').length)

const dot: Record<ThreadStatus, string> = {
  attention: 'bg-status-attention',
  running: 'bg-status-running motion-safe:animate-pulse',
  done: 'bg-status-done',
  idle: 'bg-status-idle',
  error: 'bg-destructive',
}
const icon: Record<Kind, typeof RiChat3Line> = {
  thread: RiChat3Line,
  subagent: RiSparklingLine,
  monitor: RiPulseLine,
  command: RiTerminalBoxLine,
  task: RiPulseLine,
}
const kindLabel: Record<Kind, string> = {
  thread: 'Thread',
  subagent: 'Subagent in this thread',
  monitor: 'Monitor in this thread',
  command: 'Background command',
  task: 'Background task',
}
const statusLabel: Record<ThreadStatus, string> = { attention: 'needs you', running: 'working', done: 'done', idle: 'not started', error: 'failed' }

const openThread = (threadId: string) => {
  open.value = false
  app.threads.select(threadId)
}
</script>
