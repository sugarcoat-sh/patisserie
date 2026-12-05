<!--
 A thread row in the ThreadDrawer.
  - Status indicator in the drawer's 40px icon column, so it stays visible in the collapsed rail
    (meanings in src/lib/thread-status.ts)
  - Name, last activity, a one-line summary, and where it runs (server · folder)
    The where-line leaves out anything the enclosing groups already show.
    Everything but the indicator folds away in the rail.
  - Actions: archive, or unarchive/delete once archived
    With a mouse they're buttons revealed on hover/focus. On a touch screen they're swipes instead
    (right to archive; once archived, right to delete and left to unarchive), and the buttons are
    kept for screen readers only, since a tap where they would show shouldn't hit them unseen.
 The select and action buttons are siblings so neither is nested in the other.
-->
<template>
  <SwipeActions :start="swipeStart" :end="swipeEnd">
    <div
      :class="cn(
        'group relative rounded-lg transition-colors',
        active ? 'bg-brand-soft' : 'hover:bg-sidebar-accent',
      )"
    >
      <!-- In the rail only the dot shows, so a tooltip peeks at the name -->
      <Tooltip :disabled="!collapsed">
        <TooltipTrigger as-child>
          <button
            type="button"
            class="flex w-full min-w-0 items-start rounded-lg py-2 pr-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
            :aria-current="active ? 'true' : undefined"
            @click="emit('select')"
          >
            <!-- Status indicator, centred in the icon column and aligned with the name -->
            <span class="grid h-5 w-10 shrink-0 place-items-center">
              <ThreadStatusIndicator :thread="thread" />
            </span>

            <!-- Text -->
            <span
              :class="cn(
                'flex min-w-0 flex-1 flex-col transition-opacity duration-200',
                collapsed && 'opacity-0',
              )"
            >
              <span class="flex h-5 items-center gap-2">
                <span
                  :class="cn(
                    'truncate text-sm',
                    active ? 'font-semibold text-foreground' : 'font-medium text-sidebar-foreground',
                  )"
                >
                  {{ thread.name }}
                </span>
                <time
                  :datetime="new Date(thread.updatedAt).toISOString()"
                  class="ml-auto shrink-0 text-xs text-muted-foreground tabular-nums group-hover:invisible pointer-fine:group-focus-within:invisible"
                >
                  {{ formatRelativeTime(thread.updatedAt) }}
                </time>
              </span>
              <!-- Details collapse away in the rail (0fr row) on the sidebar's own timing, so rows tighten smoothly -->
              <span
                :class="cn(
                  'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
                  collapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
                )"
              >
                <span class="min-h-0 overflow-hidden">
                  <span class="block truncate pt-0.5 text-xs text-muted-foreground">{{ thread.description }}</span>
                  <span
                    v-if="showServer || showFolder"
                    class="flex min-w-0 items-center gap-3 pt-1 text-[11px] text-muted-foreground/80"
                  >
                    <span v-if="showServer" class="flex min-w-0 items-center gap-1">
                      <RiServerLine size="12" class="shrink-0" />
                      <span class="truncate">{{ server?.name ?? 'Unknown server' }}</span>
                    </span>
                    <span v-if="showFolder" class="flex min-w-0 items-center gap-1" :title="thread.scratch ? 'No folder' : thread.folder">
                      <RiFolderForbidLine v-if="thread.scratch" size="12" class="shrink-0" />
                      <RiFolder3Line v-else size="12" class="shrink-0" />
                      <span class="truncate">{{ threadFolderName(thread) }}</span>
                    </span>
                  </span>
                </span>
              </span>
            </span>
          </button>
        </TooltipTrigger>
        <TooltipContent side="right" :side-offset="16">
          <p class="font-medium">{{ thread.name }}</p>
          <p class="opacity-70">{{ threadStatusLabel(thread, server, waitingBelow) }}</p>
          <p class="opacity-70">{{ server?.name ?? 'Unknown server' }} · {{ threadFolderName(thread) }}</p>
        </TooltipContent>
      </Tooltip>

      <!-- Actions - eventually a context menu -->
      <div
        v-if="!collapsed"
        class="absolute top-1 right-1 flex gap-0.5 opacity-0 transition group-focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:sr-only"
      >
        <template v-if="thread.archivedAt === null">
          <button
            type="button"
            :class="actionClass"
            :aria-label="`Archive ${thread.name}`"
            title="Archive thread"
            @click="emit('archive')"
          >
            <RiArchiveLine size="16" />
          </button>
        </template>
        <template v-else>
          <button
            type="button"
            :class="actionClass"
            :aria-label="`Unarchive ${thread.name}`"
            title="Unarchive thread"
            @click="emit('unarchive')"
          >
            <RiInboxUnarchiveLine size="16" />
          </button>
          <button
            type="button"
            :class="cn(actionClass, 'hover:text-destructive')"
            :aria-label="`Delete ${thread.name}`"
            title="Delete thread"
            @click="emit('delete')"
          >
            <RiDeleteBinLine size="16" />
          </button>
        </template>
      </div>
    </div>
  </SwipeActions>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RiArchiveLine, RiDeleteBinLine, RiFolder3Line, RiFolderForbidLine, RiInboxUnarchiveLine, RiServerLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/lib/format'
import { threadStatusLabel } from '@/lib/thread-status'
import { threadFolderName } from '@/lib/thread-grouping'
import { useAppService } from '@/services/app'
import type { Thread } from '@/services/threads'

import { SwipeActions } from '@/components/ui/swipe-actions'
import type { SwipeAction } from '@/components/ui/swipe-actions'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import ThreadStatusIndicator from '@/components/layout/ThreadStatusIndicator.vue'

interface ThreadCardProps {
  thread: Thread
  active?: boolean
  /** Rendered in the collapsed rail: only the status indicator is visible */
  collapsed?: boolean
  /** Show the server in the where-line (off when grouped by server) */
  showServer?: boolean
  /** Show the folder in the where-line (off when grouped by folder) */
  showFolder?: boolean
}

const props = withDefaults(defineProps<ThreadCardProps>(), {
  showServer: true,
  showFolder: true,
})

const emit = defineEmits<{
  select: []
  archive: []
  unarchive: []
  delete: []
}>()

const { servers, threads } = useAppService()
const server = computed(() => servers.get(props.thread.serverId))
const waitingBelow = computed(() => threads.waitingBelow.value.has(props.thread.id))

// Swipes, on touch screens. The rail is too narrow to swipe
const swipeStart = computed<SwipeAction | undefined>(() => {
  if (props.collapsed) return undefined
  return props.thread.archivedAt === null
    ? { label: 'Archive', icon: RiArchiveLine, tone: 'brand', run: () => emit('archive') }
    : { label: 'Delete', icon: RiDeleteBinLine, tone: 'destructive', run: () => emit('delete') }
})
const swipeEnd = computed<SwipeAction | undefined>(() => {
  if (props.collapsed || props.thread.archivedAt === null) return undefined
  return { label: 'Unarchive', icon: RiInboxUnarchiveLine, tone: 'positive', run: () => emit('unarchive') }
})

const actionClass = 'grid size-7 place-items-center rounded-md text-muted-foreground transition hover:bg-background hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60'
</script>
