<!--
 Composable thread grouping (settings.threadGroupBy).
  - Active dimensions as ordered pills (outermost first): move left/right, remove
  - Unused dimensions as "+ Folder" buttons
  - When grouping by status: the order status groups show in (needs attention first, say)
  - Live preview of the user's actual thread list with this grouping
-->
<template>
  <div class="flex flex-col gap-3 p-4">
    <div>
      <p class="text-sm font-medium">Group threads by</p>
      <p class="text-sm text-muted-foreground">Groups nest in this order, outermost first.</p>
    </div>

    <!-- Order -->
    <TransitionGroup
      v-if="groupBy.length"
      tag="ol"
      class="flex flex-wrap items-center gap-1.5"
      move-class="transition-transform duration-300 ease-smooth"
      enter-active-class="transition duration-200"
      enter-from-class="opacity-0 scale-90"
      aria-label="Grouping order"
    >
      <template v-for="(dimension, i) in groupBy" :key="dimension">
        <li v-if="i > 0" aria-hidden="true" class="text-muted-foreground/60">
          <RiArrowRightSLine size="16" />
        </li>
        <li
          class="flex h-8 items-center gap-1 rounded-lg border bg-background pr-1 pl-2.5 text-sm font-medium shadow-xs"
        >
          <component :is="dimensions[dimension].icon" size="14" class="text-muted-foreground" />
          <span class="mr-1">{{ dimensions[dimension].label }}</span>
          <button
            type="button"
            :class="pillButtonClass"
            :disabled="i === 0"
            :aria-label="`Move ${dimensions[dimension].label} earlier`"
            @click="move(i, -1)"
          >
            <RiArrowLeftSLine size="15" />
          </button>
          <button
            type="button"
            :class="pillButtonClass"
            :disabled="i === groupBy.length - 1"
            :aria-label="`Move ${dimensions[dimension].label} later`"
            @click="move(i, 1)"
          >
            <RiArrowRightSLine size="15" />
          </button>
          <button
            type="button"
            :class="cn(pillButtonClass, 'hover:text-destructive')"
            :aria-label="`Stop grouping by ${dimensions[dimension].label}`"
            @click="remove(dimension)"
          >
            <RiCloseLine size="15" />
          </button>
        </li>
      </template>
    </TransitionGroup>
    <p v-else class="text-sm text-muted-foreground">Not grouped. Threads show newest first.</p>

    <!-- Add -->
    <div v-if="unused.length" class="flex flex-wrap gap-1.5">
      <button
        v-for="dimension in unused"
        :key="dimension"
        type="button"
        class="flex h-8 items-center gap-1.5 rounded-lg border border-dashed px-2.5 text-sm text-muted-foreground transition-colors hover:border-solid hover:bg-accent hover:text-accent-foreground"
        @click="groupBy = [...groupBy, dimension]"
      >
        <RiAddLine size="14" />
        {{ dimensions[dimension].label }}
      </button>
    </div>

    <!-- Status order: which status groups come first -->
    <div v-if="groupBy.includes('status')" class="flex flex-col gap-1.5">
      <p class="text-sm text-muted-foreground">Status groups show in this order.</p>
      <TransitionGroup
        tag="ol"
        class="flex flex-wrap items-center gap-1.5"
        move-class="transition-transform duration-300 ease-smooth"
        aria-label="Status order"
      >
        <template v-for="(status, i) in statusOrder" :key="status">
          <li v-if="i > 0" aria-hidden="true" class="text-muted-foreground/60">
            <RiArrowRightSLine size="16" />
          </li>
          <li class="flex h-8 items-center gap-1 rounded-lg border bg-background pr-1 pl-2.5 text-sm font-medium shadow-xs">
            <span :class="cn('size-2 shrink-0 rounded-full', threadStatuses[status].fill || 'border-2 border-status-idle')" />
            <span class="mr-1">{{ threadStatuses[status].label }}</span>
            <button
              type="button"
              :class="pillButtonClass"
              :disabled="i === 0"
              :aria-label="`Show ${threadStatuses[status].label} earlier`"
              @click="moveStatus(i, -1)"
            >
              <RiArrowLeftSLine size="15" />
            </button>
            <button
              type="button"
              :class="pillButtonClass"
              :disabled="i === statusOrder.length - 1"
              :aria-label="`Show ${threadStatuses[status].label} later`"
              @click="moveStatus(i, 1)"
            >
              <RiArrowRightSLine size="15" />
            </button>
          </li>
        </template>
      </TransitionGroup>
    </div>

    <!-- Preview -->
    <div class="rounded-lg bg-muted/50 px-3 py-2.5">
      <p class="mb-1.5 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Preview</p>
      <ul class="flex flex-col gap-0.5 text-sm">
        <li
          v-for="row in preview"
          :key="row.type === 'group' ? row.group.key : row.thread.id"
          class="flex min-w-0 items-center gap-2"
          :style="{ paddingLeft: `${(row.type === 'group' ? row.group.depth : groupBy.length) * 12}px` }"
        >
          <template v-if="row.type === 'group'">
            <span :class="cn('truncate', row.group.depth === 0 ? 'font-semibold' : 'font-medium text-muted-foreground')">{{ row.group.label }}</span>
            <span v-if="row.group.detail" class="truncate text-xs text-muted-foreground/70">{{ row.group.detail }}</span>
            <span class="ml-auto text-xs text-muted-foreground/70 tabular-nums">{{ row.group.count }}</span>
          </template>
          <template v-else>
            <ThreadStatusIndicator :thread="row.thread" />
            <span class="truncate">{{ row.thread.name }}</span>
          </template>
        </li>
        <li v-if="hiddenRows" class="pt-1 text-xs text-muted-foreground">and {{ hiddenRows }} more…</li>
      </ul>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, type Component } from 'vue'
import {
  RiAddLine,
  RiArrowLeftSLine,
  RiArrowRightSLine,
  RiCalendarLine,
  RiCloseLine,
  RiFolder3Line,
  RiPulseLine,
  RiServerLine,
} from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { threadListRows } from '@/lib/thread-grouping'
import { threadStatuses } from '@/lib/thread-status'
import { useAppService } from '@/services/app'
import { THREAD_GROUP_DIMENSIONS, type ThreadGroupDimension } from '@/services/settings'

import ThreadStatusIndicator from '@/components/layout/ThreadStatusIndicator.vue'

const app = useAppService()
const groupBy = app.settings.threadGroupBy

const dimensions: Record<ThreadGroupDimension, { label: string, icon: Component }> = {
  server: { label: 'Server', icon: RiServerLine },
  folder: { label: 'Folder', icon: RiFolder3Line },
  date: { label: 'Date', icon: RiCalendarLine },
  status: { label: 'Status', icon: RiPulseLine },
}

const statusOrder = app.settings.threadStatusOrder

const moveStatus = (index: number, by: -1 | 1) => {
  const next = [...statusOrder.value]
  const [status] = next.splice(index, 1)
  next.splice(index + by, 0, status!)
  statusOrder.value = next
}

const unused = computed(() => THREAD_GROUP_DIMENSIONS.filter((dimension) => !groupBy.value.includes(dimension)))

const move = (index: number, by: -1 | 1) => {
  const next = [...groupBy.value]
  const [dimension] = next.splice(index, 1)
  next.splice(index + by, 0, dimension!)
  groupBy.value = next
}

const remove = (dimension: ThreadGroupDimension) => {
  groupBy.value = groupBy.value.filter((d) => d !== dimension)
}

const PREVIEW_ROWS = 10
const allRows = computed(() => threadListRows(
  app.threads.sortedThreads.value,
  groupBy.value,
  { servers: app.servers.byId.value, now: Date.now(), statusOrder: app.settings.threadStatusOrder.value },
))
const preview = computed(() => allRows.value.slice(0, PREVIEW_ROWS))
const hiddenRows = computed(() => Math.max(allRows.value.length - PREVIEW_ROWS, 0))

const pillButtonClass = 'grid size-6 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-30'
</script>
