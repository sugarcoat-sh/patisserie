<!--
 Archived threads, docked at the bottom of the thread list (just above the app navigation).
  - Tap the bar to open/close. Opening slides the bar up to reveal the archive.
  - Height: "auto" fits the archived threads; dragging the bar's top edge switches to
    a custom size (stored as a fraction of the list so it adapts to the window).
    Either way it's capped at half the list and never taller than its contents.
  - Double-click the handle (or Home on it) to go back to auto. Arrow keys resize.
  - Right-click (long-press on touch) the bar or an archived thread for a menu.
    On touch, swipe an archived thread right to delete it or left to unarchive it (ThreadCard).
 Renders as two rows of the parent grid (bar, list) via a display:contents wrapper.
-->
<template>
  <ContextMenu>
    <ContextMenuTrigger as-child>
      <div class="contents" @contextmenu.capture="menuThread = null">
        <!-- Archive bar -->
        <div class="relative px-3 py-1 before:absolute before:inset-x-3 before:top-0 before:h-px before:bg-sidebar-border">
          <!-- Resize handle on the bar's top edge -->
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize archived threads"
            aria-controls="archived-threads"
            :aria-valuenow="Math.round(heightPercent)"
            aria-valuemin="0"
            aria-valuemax="50"
            tabindex="0"
            data-origin-gesture="ignore"
            class="group/handle absolute inset-x-0 -top-2 z-10 flex h-4 cursor-row-resize touch-none items-center justify-center outline-none"
            @pointerdown="onPointerDown"
            @pointermove="onPointerMove"
            @pointerup="onPointerUp"
            @pointercancel="onPointerUp"
            @dblclick="settings.archiveHeightMode.value = 'auto'"
            @keydown="onHandleKeydown"
          >
            <span
              :class="cn(
                'h-1 w-9 rounded-full bg-muted-foreground/30 transition-[opacity,background-color]',
                'opacity-0 group-hover/handle:opacity-100 group-focus-visible/handle:opacity-100 pointer-coarse:opacity-100',
                dragging && 'bg-ring opacity-100',
              )"
            />
          </div>

          <button
            type="button"
            class="flex h-9 w-full items-center rounded-lg pr-2 text-sm text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground"
            :aria-expanded="open"
            aria-controls="archived-threads"
            @click="toggle"
          >
            <span class="grid size-10 shrink-0 place-items-center"><RiArchiveLine size="16" /></span>
            <span class="text-xs font-medium">Archived</span>
            <span class="ml-auto text-[11px] text-muted-foreground/70 tabular-nums">{{ threads.length }}</span>
            <RiArrowUpSLine
              size="16"
              :class="cn('ml-1.5 shrink-0 text-muted-foreground/70 transition-transform duration-300', open && 'rotate-180')"
            />
          </button>
        </div>

        <!-- Archived threads -->
        <div
          id="archived-threads"
          :inert="!open"
          :style="{ height: `${height}px` }"
          :class="cn(
            'min-h-0 touch-pan-y overflow-x-hidden overflow-y-auto px-3',
            animate && !dragging && 'transition-[height] duration-300 ease-smooth motion-reduce:transition-none',
          )"
        >
          <ul ref="list" class="flex flex-col gap-0.5 pb-2 opacity-80">
            <li v-for="thread in threads" :key="thread.id" @contextmenu="menuThread = thread">
              <ThreadCard
                :thread="thread"
                :active="thread.id === activeThreadId"
                @select="emit('select', thread.id)"
                @unarchive="threadsService.unarchive(thread.id)"
                @delete="threadsService.remove(thread.id)"
              />
            </li>
          </ul>
        </div>
      </div>
    </ContextMenuTrigger>

    <ContextMenuContent class="w-60">
      <!-- Thread actions when opened on an archived thread -->
      <template v-if="menuThread">
        <ContextMenuItem @select="emit('select', menuThread.id)">
          <RiChat3Line size="16" />
          Open thread
        </ContextMenuItem>
        <ContextMenuItem @select="threadsService.unarchive(menuThread.id)">
          <RiInboxUnarchiveLine size="16" />
          Unarchive
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" @select="threadsService.remove(menuThread.id)">
          <RiDeleteBinLine size="16" />
          Delete
        </ContextMenuItem>
        <ContextMenuSeparator />
      </template>

      <ContextMenuLabel>Archive height</ContextMenuLabel>
      <ContextMenuRadioGroup
        :model-value="settings.archiveHeightMode.value"
        @update:model-value="(mode) => settings.archiveHeightMode.value = mode === 'custom' ? 'custom' : 'auto'"
      >
        <ContextMenuRadioItem value="auto">Fit to archived threads</ContextMenuRadioItem>
        <ContextMenuRadioItem value="custom">
          Custom size
          <span class="ml-auto text-xs text-muted-foreground tabular-nums">{{ Math.round(settings.archiveHeight.value * 100) }}%</span>
        </ContextMenuRadioItem>
      </ContextMenuRadioGroup>

      <ContextMenuSeparator />
      <ContextMenuItem @select="toggle">
        <component :is="open ? RiArrowDownSLine : RiArrowUpSLine" size="16" />
        {{ open ? 'Collapse archive' : 'Expand archive' }}
      </ContextMenuItem>
    </ContextMenuContent>
  </ContextMenu>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  RiArchiveLine,
  RiArrowDownSLine,
  RiArrowUpSLine,
  RiChat3Line,
  RiDeleteBinLine,
  RiInboxUnarchiveLine,
} from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { Thread } from '@/services/threads'

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import ThreadCard from '@/components/layout/ThreadCard.vue'

const props = defineProps<{
  threads: Thread[]
  /** Whether the archive is expanded (the drawer also opens it while searching) */
  open: boolean
  /** Height of the whole thread list area, which the archive takes at most half of */
  areaHeight: number
  activeThreadId: string | null
}>()

const emit = defineEmits<{
  select: [threadId: string]
}>()

const app = useAppService()
const settings = app.settings
const threadsService = app.threads

const MAX_FRACTION = 0.5
/** Dragging below this closes the archive instead */
const CLOSE_BELOW = 28
const KEYBOARD_STEP = 24

const menuThread = ref<Thread | null>(null)

const toggle = () => {
  settings.threadsArchiveOpen.value = !props.open
}

// Measure the archived threads so "auto" can fit them and nothing grows past them
const list = ref<HTMLElement | null>(null)
const contentHeight = ref(0)
const observer = new ResizeObserver(([entry]) => {
  contentHeight.value = entry?.borderBoxSize[0]?.blockSize ?? 0
})

// Skip the opening animation on first render (e.g. restored open on load)
const animate = ref(false)
onMounted(() => {
  if (list.value) observer.observe(list.value)
  requestAnimationFrame(() => requestAnimationFrame(() => (animate.value = true)))
})
onBeforeUnmount(() => observer.disconnect())

const maxHeight = computed(() => Math.min(props.areaHeight * MAX_FRACTION, contentHeight.value))

const restingHeight = computed(() => {
  if (!props.open) return 0
  const wanted = settings.archiveHeightMode.value === 'custom'
    ? settings.archiveHeight.value * props.areaHeight
    : contentHeight.value
  return Math.min(wanted, maxHeight.value)
})

const dragHeight = ref<number | null>(null)
const dragging = computed(() => dragHeight.value !== null)
const height = computed(() => dragHeight.value ?? restingHeight.value)
const heightPercent = computed(() => (props.areaHeight ? (height.value / props.areaHeight) * 100 : 0))

const clamp = (value: number) => Math.min(Math.max(value, 0), maxHeight.value)

/** Store a size the user chose. Nearly shut closes the archive and keeps the previous size */
const commitHeight = (value: number) => {
  if (value < CLOSE_BELOW) {
    settings.threadsArchiveOpen.value = false
    return
  }
  settings.threadsArchiveOpen.value = true
  settings.archiveHeightMode.value = 'custom'
  settings.archiveHeight.value = Math.min(value / props.areaHeight, MAX_FRACTION)
}

// Drag the handle: up grows the archive, down shrinks it
let startY = 0
let startHeight = 0
let moved = false

const onPointerDown = (event: PointerEvent) => {
  if (event.button !== 0) return
  event.preventDefault()
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
  startY = event.clientY
  startHeight = height.value
  moved = false
  dragHeight.value = startHeight
}

const onPointerMove = (event: PointerEvent) => {
  if (dragHeight.value === null) return
  const delta = startY - event.clientY
  if (Math.abs(delta) > 2) moved = true
  dragHeight.value = clamp(startHeight + delta)
}

const onPointerUp = () => {
  if (dragHeight.value === null) return
  const value = dragHeight.value
  dragHeight.value = null
  if (moved) commitHeight(value)
}

const onHandleKeydown = (event: KeyboardEvent) => {
  if (event.key === 'ArrowUp') commitHeight(clamp(height.value + KEYBOARD_STEP))
  else if (event.key === 'ArrowDown') commitHeight(clamp(height.value - KEYBOARD_STEP))
  else if (event.key === 'Home') settings.archiveHeightMode.value = 'auto'
  else return
  event.preventDefault()
}
</script>
