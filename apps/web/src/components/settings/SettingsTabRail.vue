<!--
 Desktop settings tabs: a vertical rail beside the open tab, like a sidebar.
  - The selected tab is the page's own colour and runs into the page with curved corners above
    and below, so tab and page read as one surface.
  - Switching tabs flows that surface to the new tab: the edge leading the way moves first and
    the trailing one catches up, so it stretches and settles rather than jumping.
  - Arrow keys, Home and End move between tabs.
 The page beside it must be bg-background with nothing between them for the join to be seamless.
-->
<template>
  <nav class="w-52 shrink-0 overflow-y-auto bg-muted/70 py-3 dark:bg-muted/50 pl-3 [scrollbar-width:none]" aria-label="Settings">
    <div
      ref="list"
      class="relative flex flex-col gap-0.5"
      role="tablist"
      aria-orientation="vertical"
      @keydown="onKeydown"
    >
      <!-- The selected tab's surface, joined to the page -->
      <div
        v-if="edges"
        aria-hidden="true"
        class="pointer-events-none absolute inset-x-0 bg-background motion-reduce:transition-none!"
        :style="{
          top: `${edges.top}px`,
          bottom: `${edges.bottom}px`,
          borderRadius: `${RADIUS}px 0 0 ${RADIUS}px`,
          transition,
        }"
      >
        <!-- Inverted corners, curving the rail into the page above and below -->
        <span class="absolute right-0 bottom-full" :style="corner('0 0')" />
        <span class="absolute top-full right-0" :style="corner('0 100%')" />
      </div>

      <button
        v-for="option in tabs"
        :id="`settings-tab-${option.id}`"
        :key="option.id"
        :ref="(element) => setButton(option.id, element)"
        type="button"
        role="tab"
        :aria-selected="modelValue === option.id"
        :aria-controls="`settings-panel-${option.id}`"
        :tabindex="modelValue === option.id ? 0 : -1"
        :class="cn(
          'relative flex items-center gap-2.5 py-2 pr-4 pl-3 text-left text-sm outline-none transition-colors duration-200',
          'focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-inset',
          modelValue === option.id ? 'font-medium text-foreground' : 'text-muted-foreground hover:bg-background/40 hover:text-foreground',
        )"
        :style="{ borderRadius: `${RADIUS}px 0 0 ${RADIUS}px` }"
        @click="emit('update:modelValue', option.id)"
      >
        <component
          :is="option.icon"
          size="16"
          :class="cn('shrink-0 transition-colors duration-200', modelValue === option.id && 'text-brand')"
        />
        <span class="min-w-0 flex-1 truncate">{{ option.label }}</span>
        <span v-if="option.badge" class="grid size-4 shrink-0 place-items-center rounded-full bg-status-attention text-[10px] font-semibold text-background">{{ option.badge }}</span>
      </button>
    </div>
  </nav>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch, type ComponentPublicInstance } from 'vue'

import { cn } from '@/lib/utils'
import type { SettingsTab } from '@/components/settings/tabs'

const props = defineProps<{
  tabs: SettingsTab[]
  /** The open tab's id */
  modelValue: string
}>()

const emit = defineEmits<{
  'update:modelValue': [id: string]
}>()

/** Corner radius of the selected tab, and the size of the inverted corners joining it to the page */
const RADIUS = 10

/** Same curve as the app's other motion (--ease-smooth) */
const EASE = 'cubic-bezier(0.32, 0.72, 0, 1)'
/** The edge leading the way gets there quickly; the trailing one follows, a little later */
const LEAD_MS = 260
const TRAIL_MS = 440
const TRAIL_DELAY_MS = 40

/** An inverted corner: the page's colour everywhere but a quarter circle at `at`, where the rail shows through */
const corner = (at: string) => ({
  width: `${RADIUS}px`,
  height: `${RADIUS}px`,
  background: `radial-gradient(circle at ${at}, transparent ${RADIUS - 0.5}px, var(--background) ${RADIUS}px)`,
})

const list = ref<HTMLElement | null>(null)
const buttons = new Map<string, HTMLElement>()
const setButton = (id: string, element: Element | ComponentPublicInstance | null) => {
  if (element instanceof HTMLElement) buttons.set(id, element)
  else buttons.delete(id)
}

/** Where the selected surface sits: its top, and its bottom as a distance from the list's bottom */
const edges = ref<{ top: number, bottom: number } | null>(null)
const transition = ref('none')

/** Move the surface onto the open tab, flowing there or (first show, resizes) straight there */
const place = (animate: boolean) => {
  const button = buttons.get(props.modelValue)
  if (!list.value || !button) return
  const next = {
    top: button.offsetTop,
    bottom: list.value.clientHeight - button.offsetTop - button.offsetHeight,
  }
  const previous = edges.value
  if (animate && previous && previous.top !== next.top) {
    // Going down the bottom edge leads; going up, the top edge does
    const down = next.top > previous.top
    const lead = `${LEAD_MS}ms ${EASE}`
    const trail = `${TRAIL_MS}ms ${EASE} ${TRAIL_DELAY_MS}ms`
    transition.value = down ? `top ${trail}, bottom ${lead}` : `top ${lead}, bottom ${trail}`
  } else {
    transition.value = 'none'
  }
  edges.value = next
}

watch(() => props.modelValue, () => nextTick(() => place(true)))
// Tabs come and go (Developer) and badges appear: settle without flowing
watch(() => props.tabs.map((option) => option.id).join(), () => nextTick(() => place(false)))

let observer: ResizeObserver | undefined
onMounted(() => {
  place(false)
  observer = new ResizeObserver(() => place(false))
  if (list.value) observer.observe(list.value)
})
onBeforeUnmount(() => observer?.disconnect())

/** Up and down move between tabs (and open them), Home and End go to the ends */
const onKeydown = (event: KeyboardEvent) => {
  const ids = props.tabs.map((option) => option.id)
  const index = ids.indexOf(props.modelValue)
  const targets: Record<string, string | undefined> = {
    ArrowDown: ids[(index + 1) % ids.length],
    ArrowUp: ids[(index - 1 + ids.length) % ids.length],
    Home: ids[0],
    End: ids[ids.length - 1],
  }
  const target = targets[event.key]
  if (!target) return
  event.preventDefault()
  emit('update:modelValue', target)
  buttons.get(target)?.focus()
}
</script>
