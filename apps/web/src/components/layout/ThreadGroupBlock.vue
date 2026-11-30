<!--
 One group in the thread list: its heading, then its subgroups or threads.
  - Top-level groups are soft tinted cards, so a heading and its threads read as one unit
  - Nested groups indent their contents behind a guide line that drops from the
    heading's chevron, so every thread traces back to its heading
  - Collapsing animates the contents closed (0fr row) rather than removing them
 In the collapsed rail the card, indent and line fall away so the status dots stay aligned.
 Renders itself recursively for nested groups.
-->
<template>
  <div
    :class="cn(
      'rounded-xl transition-[background-color,padding] duration-300 ease-smooth motion-reduce:transition-none',
      card && 'bg-sidebar-accent/45 pb-1',
    )"
  >
    <ThreadGroupHeading
      :group="group"
      :collapsed="isCollapsed"
      :rail="rail"
      @toggle="emit('toggle', group.key)"
    />

    <!-- Contents: animate open/closed -->
    <div
      :class="cn(
        'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
        isCollapsed ? 'grid-rows-[0fr]' : 'grid-rows-[1fr]',
      )"
      :inert="isCollapsed"
    >
      <div class="min-h-0 overflow-hidden">
        <div
          :class="cn(
            'flex flex-col gap-0.5 border-l transition-[margin,border-color] duration-300 ease-smooth motion-reduce:transition-none',
            guide ? 'ml-5 border-sidebar-foreground/15' : 'ml-0 border-transparent',
          )"
        >
          <ThreadGroupBlock
            v-for="child in group.children"
            :key="child.key"
            :group="child"
            :rail="rail"
            :collapsed-keys="collapsedKeys"
            :active-thread-id="activeThreadId"
            :group-by="groupBy"
            @toggle="(key) => emit('toggle', key)"
            @select="(id) => emit('select', id)"
            @archive="(id) => emit('archive', id)"
          />
          <ThreadCard
            v-for="thread in group.threads"
            :key="thread.id"
            :thread="thread"
            :active="thread.id === activeThreadId"
            :collapsed="rail"
            :show-server="!groupBy.includes('server')"
            :show-folder="!groupBy.includes('folder')"
            @select="emit('select', thread.id)"
            @archive="emit('archive', thread.id)"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { cn } from '@/lib/utils'
import type { ThreadGroup } from '@/lib/thread-grouping'
import type { ThreadGroupDimension } from '@/services/settings'

import ThreadCard from '@/components/layout/ThreadCard.vue'
import ThreadGroupHeading from '@/components/layout/ThreadGroupHeading.vue'

const props = defineProps<{
  group: ThreadGroup
  /** The sidebar is shrunk to the icon rail: everything shows, flat */
  rail: boolean
  /** Keys of groups the user collapsed (empty while searching, so matches show) */
  collapsedKeys: Set<string>
  activeThreadId: string | null
  groupBy: ThreadGroupDimension[]
}>()

const emit = defineEmits<{
  toggle: [key: string]
  select: [threadId: string]
  archive: [threadId: string]
}>()

const isCollapsed = computed(() => !props.rail && props.collapsedKeys.has(props.group.key))

/** Top-level groups are cards */
const card = computed(() => props.group.depth === 0 && !props.rail)
/** Nested groups indent their contents behind a guide line */
const guide = computed(() => props.group.depth > 0 && !props.rail)
</script>
