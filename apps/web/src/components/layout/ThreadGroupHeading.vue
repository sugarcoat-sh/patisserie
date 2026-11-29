<!--
 Heading for a group in the thread list (server, folder or date).
  - Chevron sits in the 40px icon column; the label lines up with thread names
  - Click to collapse/expand. Nested headings are quieter
  - In the collapsed rail it folds away; top-level groups leave a thin divider
    so the status dots stay visibly grouped
-->
<template>
  <div>
    <!-- Rail divider (top level only) -->
    <div
      v-if="group.depth === 0"
      :class="cn(
        'mx-2.5 h-px bg-sidebar-border transition-[opacity,margin] duration-300 ease-smooth',
        rail ? 'my-2 opacity-100' : 'my-0 opacity-0',
      )"
    />

    <div
      :class="cn(
        'grid transition-[grid-template-rows,opacity] duration-300 ease-smooth motion-reduce:transition-none',
        rail ? 'grid-rows-[0fr] opacity-0' : 'grid-rows-[1fr] opacity-100',
      )"
    >
      <div class="min-h-0 overflow-hidden">
        <button
          type="button"
          :class="cn(
            'flex w-full min-w-0 items-center gap-1.5 rounded-lg pr-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
            group.depth === 0 ? 'h-9 hover:bg-sidebar-accent/70' : 'h-8 hover:bg-sidebar-accent/60',
          )"
          :title="group.title"
          :aria-expanded="!collapsed"
          :tabindex="rail ? -1 : undefined"
          @click="emit('toggle')"
        >
          <span class="grid w-10 shrink-0 place-items-center -mr-1.5">
            <RiArrowDownSLine
              size="16"
              :class="cn('text-muted-foreground transition-transform duration-300 ease-smooth', collapsed && '-rotate-90')"
            />
          </span>
          <span :class="cn('truncate', levelClass)">{{ group.label }}</span>
          <span v-if="group.detail" class="shrink-0 truncate text-[11px] text-muted-foreground/70">
            {{ group.detail }}
          </span>
          <span class="ml-auto shrink-0 text-[11px] text-muted-foreground/70 tabular-nums">{{ group.count }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RiArrowDownSLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import type { ThreadGroup } from '@/lib/thread-grouping'

const props = defineProps<{
  group: ThreadGroup
  /** The user collapsed this group */
  collapsed: boolean
  /** The sidebar is shrunk to the icon rail */
  rail: boolean
}>()

const emit = defineEmits<{
  toggle: []
}>()

const levelClass = computed(() => {
  if (props.group.depth === 0) return 'text-xs font-semibold text-sidebar-foreground'
  if (props.group.depth === 1) return 'text-xs font-medium text-sidebar-foreground/80'
  return 'text-[11px] font-medium text-muted-foreground'
})
</script>
