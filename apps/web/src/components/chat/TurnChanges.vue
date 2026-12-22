<!--
 Under a finished turn: the files it changed, with lines added and removed ("3 files changed +42 −7").
 From the node's checkpoints (thread.diff), so it's the same for every harness and includes what
 commands changed. Open it for the files; open a file for its diff, or its name to view it.
 The node is only asked about a turn that's about to be seen: working it out takes it a moment, and
 may wake the thread's container.
 Turned off in Settings → Chat. Shows nothing outside a git repository, or when nothing changed.
-->
<template>
  <div v-if="changes && changes.files.length" class="flex flex-col rounded-xl border bg-card/60 text-sm">
    <button
      type="button"
      class="flex items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-accent/40"
      :aria-expanded="open"
      @click="open = !open"
    >
      <RiGitCommitLine size="15" class="shrink-0 text-muted-foreground" />
      <span class="flex-1">{{ changes.files.length === 1 ? '1 file changed' : `${changes.files.length} files changed` }}</span>
      <span class="font-mono text-xs text-status-done tabular-nums">+{{ changes.added }}</span>
      <span class="font-mono text-xs text-destructive tabular-nums">−{{ changes.removed }}</span>
      <RiArrowRightSLine size="15" :class="cn('shrink-0 text-muted-foreground/60 transition-transform duration-200', open && 'rotate-90')" />
    </button>
    <ul v-if="open" class="flex flex-col border-t py-1">
      <li v-for="file in changes.files" :key="file.path" class="flex flex-col">
        <div class="flex min-w-0 items-center gap-2 px-3 py-1">
          <button type="button" class="shrink-0 text-muted-foreground hover:text-foreground" :aria-label="`Show the diff of ${file.path}`" @click="toggle(file.path)">
            <RiArrowRightSLine size="14" :class="cn('transition-transform duration-200', expanded.has(file.path) && 'rotate-90')" />
          </button>
          <span :class="cn('w-3 shrink-0 text-center font-mono text-xs', opClass[file.op])" :title="opLabel[file.op]">{{ opMark[file.op] }}</span>
          <button type="button" class="min-w-0 flex-1 truncate text-left font-mono text-xs hover:text-brand hover:underline" :title="file.path" @click="openFile(file.path)">{{ file.path }}</button>
          <span class="font-mono text-xs text-status-done tabular-nums">+{{ file.added }}</span>
          <span class="font-mono text-xs text-destructive tabular-nums">−{{ file.removed }}</span>
        </div>
        <DiffView v-if="expanded.has(file.path)" :diff="file.diff ?? ''" class="mx-3 mb-2" />
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { getCurrentInstance, onBeforeUnmount, onMounted, reactive, ref, shallowRef } from 'vue'
import { RiArrowRightSLine, RiGitCommitLine } from '@remixicon/vue'
import type { FileChange } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { TurnChanges } from '@/services/files'
import type { Thread } from '@/services/threads'

import DiffView from '@/components/chat/DiffView.vue'

const props = defineProps<{
  thread: Thread
  turnId: string
}>()

/** How far off the screen a turn is when it's asked about: about a screen, so it's there by the time it's scrolled to */
const NEAR = '800px 0px'

const app = useAppService()
const changes = shallowRef<TurnChanges | null>(null)
const open = ref(false)
const expanded = reactive(new Set<string>())

const opMark: Record<FileChange['op'], string> = { add: 'A', modify: 'M', delete: 'D' }
const opLabel: Record<FileChange['op'], string> = { add: 'Added', modify: 'Modified', delete: 'Deleted' }
const opClass: Record<FileChange['op'], string> = { add: 'text-status-done', modify: 'text-status-attention', delete: 'text-destructive' }

const instance = getCurrentInstance()
let nearing: IntersectionObserver | undefined

onMounted(async () => {
  changes.value = await app.files.keptTurnChanges(props.thread, props.turnId)
  // Nothing is drawn until there's something to show, so it's the message this is in that comes into view
  const message = (instance?.vnode.el as Node | null | undefined)?.parentElement
  if (changes.value || !message || instance?.isUnmounted) return
  nearing = new IntersectionObserver(([entry]) => {
    if (!entry?.isIntersecting) return
    nearing?.disconnect()
    void ask()
  }, { root: message.closest('[data-scroller]'), rootMargin: NEAR })
  nearing.observe(message)
})
onBeforeUnmount(() => nearing?.disconnect())

async function ask() {
  try {
    changes.value = await app.files.turnChanges(props.thread, props.turnId)
  } catch {
    // The node can't be reached, or is from before diffs: nothing to show
  }
}

const toggle = (path: string) => (expanded.has(path) ? expanded.delete(path) : expanded.add(path))

/** Paths from git are relative to the thread's folder */
const openFile = (path: string) => app.files.open(props.thread.id, path)
</script>
