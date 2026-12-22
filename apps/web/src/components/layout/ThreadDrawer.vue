<!--
 Thread navigation panel. Used as the desktop sidebar (collapsible to an icon rail)
 and inside the mobile drawer view.
 Displays:
  - Brand + collapse toggle
  - New thread
  - Thread search (Ctrl/Cmd+K in the desktop sidebar)
  - The threads of the user
  - App navigation (usage, settings, theme)

 Every row shares a fixed 40px icon cell, so icons stay put as the sidebar
 narrows to the 64px rail and only the labels fade.
 Navigation is emitted rather than performed: the desktop sidebar lives outside
 the scene, while the mobile drawer is a scene view with its own origin.
-->
<template>
  <div class="flex h-full w-full flex-col p-3 text-sidebar-foreground">
    <!-- Brand + collapse toggle -->
    <div class="flex h-10 items-center">
      <button
        v-if="collapsed"
        type="button"
        class="group/logo grid size-10 shrink-0 place-items-center rounded-lg transition-colors hover:bg-sidebar-accent"
        title="Expand sidebar (Ctrl+B)"
        aria-label="Expand sidebar"
        @click="expand()"
      >
        <!-- The app icon is drawn with a margin around its tile (macOS's grid: 80% of it): this size makes the tile 28px -->
        <img :src="logo" alt="" class="size-[35px] group-hover/logo:hidden" />
        <RiSidebarUnfoldLine size="18" class="hidden text-muted-foreground group-hover/logo:block" />
      </button>
      <!-- The logo: tapped 7 times quickly, it turns on developer mode -->
      <button
        v-else
        type="button"
        class="flex min-w-0 items-center rounded-lg select-none [-webkit-tap-highlight-color:transparent]"
        aria-label="Patisserie"
        @click="app.dev.tap()"
      >
        <span class="grid size-10 shrink-0 place-items-center">
          <img :src="logo" alt="" class="size-[35px]" />
        </span>
        <span :class="cn(labelClass, 'font-semibold tracking-tight')">Patisserie</span>
      </button>
      <span
        v-if="settings.devMode.value && !collapsed"
        class="ml-2 rounded-md bg-muted px-1.5 py-0.5 font-mono text-[10px] font-medium text-muted-foreground uppercase"
        title="Developer mode is on (turn it off in Settings)"
      >
        dev
      </span>

      <Button
        v-if="collapsible && !collapsed"
        variant="ghost"
        size="icon"
        class="ml-auto text-muted-foreground"
        title="Collapse sidebar (Ctrl+B)"
        aria-label="Collapse sidebar"
        @click="threadsDrawerOpen = false"
      >
        <RiSidebarFoldLine size="18" />
      </Button>
    </div>

    <!-- New thread -->
    <button
      type="button"
      :class="cn(rowClass, 'mt-3 bg-background text-foreground shadow-xs ring-1 ring-border hover:bg-background hover:ring-ring/40')"
      :title="collapsed ? 'New thread' : undefined"
      @click="newThread"
    >
      <span class="grid size-10 shrink-0 place-items-center"><RiAddLine size="18" /></span>
      <span :class="labelClass">New thread</span>
    </button>

    <!-- Thread search -->
    <div class="relative mt-2">
      <template v-if="!collapsed">
        <RiSearchLine
          size="16"
          class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          ref="searchInput"
          v-model="query"
          type="search"
          placeholder="Search threads"
          aria-label="Search threads"
          :class="cn('h-10 rounded-lg border-transparent bg-sidebar-accent/60 pl-10 shadow-none dark:bg-sidebar-accent/60', collapsible && !query && 'pr-16')"
          @keydown.esc="query = ''"
        />
        <kbd v-if="collapsible && !query" class="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 font-sans text-xs text-muted-foreground/70">{{ searchKeys }}</kbd>
      </template>
      <button
        v-else
        type="button"
        :class="rowClass"
        :title="`Search threads (${searchKeys})`"
        aria-label="Search threads"
        @click="expand({ focusSearch: true })"
      >
        <span class="grid size-10 shrink-0 place-items-center"><RiSearchLine size="18" /></span>
      </button>
    </div>

    <!--
      The threads of the user (status dots stay visible in the collapsed rail).
      Rows: live threads, then the archive (bar + list) docked at the bottom.
      The archive sizes itself; the live list takes the rest. Each scrolls on its own.
    -->
    <section
      ref="threadArea"
      aria-label="Threads"
      class="-mx-3 mt-4 grid min-h-0 flex-1 grid-rows-[1fr_auto_auto]"
    >
      <!-- Live threads, grouped as configured in settings -->
      <!-- pan-y keeps horizontal swipes for the router (closing the mobile drawer) -->
      <div class="min-h-0 touch-pan-y overflow-x-hidden overflow-y-auto px-3 pb-2">
        <div :class="cn(labelClass, 'flex items-center justify-between pr-3 pb-1.5 pl-10 text-xs font-medium text-muted-foreground')">
          <span>Threads</span>
          <span class="tabular-nums">{{ filteredThreads.length }}</span>
        </div>

        <!-- Grouped: a block per group (cards, animated collapse, guide lines) -->
        <div v-if="groupBy.length" :class="cn('flex flex-col transition-[gap] duration-300', collapsed ? 'gap-0' : 'gap-2')">
          <ThreadGroupBlock
            v-for="group in groups"
            :key="group.key"
            :group="group"
            :rail="collapsed"
            :collapsed-keys="collapsedGroups"
            :active-thread-id="threadsService.activeThreadId.value"
            :group-by="groupBy"
            @toggle="(key) => settings.toggleThreadGroup(key)"
            @select="select"
            @archive="(id) => threadsService.archive(id)"
          />
        </div>

        <!-- Flat: newest first -->
        <ul v-else class="flex flex-col gap-0.5">
          <li v-for="thread in filteredThreads" :key="thread.id">
            <ThreadCard
              :thread="thread"
              :active="thread.id === threadsService.activeThreadId.value"
              :collapsed="collapsed"
              @select="select(thread.id)"
              @archive="threadsService.archive(thread.id)"
            />
          </li>
        </ul>

        <p v-if="!collapsed && !filteredThreads.length" class="px-2 py-8 text-center text-sm text-muted-foreground">
          <template v-if="query">No threads match “{{ query }}”</template>
          <template v-else>No threads yet</template>
        </p>
      </div>

      <!-- Archived threads (not part of the rail) -->
      <ArchivedThreadsPanel
        v-if="showArchive"
        :threads="filteredArchived"
        :open="archiveOpen"
        :area-height="threadAreaHeight"
        :active-thread-id="threadsService.activeThreadId.value"
        @select="select"
      />
    </section>

    <!-- App navigation -->
    <nav aria-label="App" class="flex flex-col gap-0.5 border-t border-sidebar-border pt-2">
      <button
        type="button"
        :class="cn(rowClass, navigation.current.value === 'usage' && currentClass)"
        :aria-current="navigation.current.value === 'usage' ? 'page' : undefined"
        :title="collapsed ? 'Usage' : undefined"
        @click="emit('navigate', 'usage')"
      >
        <span class="grid size-10 shrink-0 place-items-center"><RiBarChartBoxLine size="18" /></span>
        <span :class="labelClass">Usage</span>
      </button>
      <button
        type="button"
        :class="cn(rowClass, navigation.current.value === 'settings' && currentClass)"
        :aria-current="navigation.current.value === 'settings' ? 'page' : undefined"
        :title="app.nostr.blocking.value.length ? `A relay is refusing this device: see Settings` : collapsed ? 'Settings' : undefined"
        @click="emit('navigate', 'settings')"
      >
        <span class="relative grid size-10 shrink-0 place-items-center">
          <RiSettings3Line size="18" />
          <!-- A relay refusing this device -->
          <span v-if="app.nostr.blocking.value.length" class="absolute top-2 right-2 size-2 rounded-full bg-status-error" />
        </span>
        <span :class="labelClass">Settings</span>
      </button>
      <button
        type="button"
        :class="rowClass"
        :title="`Theme: ${themeOption.label}`"
        @click="cycleTheme"
      >
        <span class="grid size-10 shrink-0 place-items-center"><component :is="themeOption.icon" size="18" /></span>
        <span :class="labelClass">Theme: {{ themeOption.label }}</span>
      </button>
    </nav>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  RiAddLine,
  RiBarChartBoxLine,
  RiComputerLine,
  RiMoonLine,
  RiSearchLine,
  RiSettings3Line,
  RiSidebarFoldLine,
  RiSidebarUnfoldLine,
  RiSunLine,
} from '@remixicon/vue'

import logo from '@/assets/logo.svg'
import { cn } from '@/lib/utils'
import { threadGroupTree } from '@/lib/thread-grouping'
import { useAppService } from '@/services/app'
import type { Thread } from '@/services/threads'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import ThreadCard from '@/components/layout/ThreadCard.vue'
import ThreadGroupBlock from '@/components/layout/ThreadGroupBlock.vue'
import ArchivedThreadsPanel from '@/components/layout/ArchivedThreadsPanel.vue'

const props = withDefaults(defineProps<{
  /** Desktop sidebar mode: follows settings.threadsDrawerOpen and can shrink to an icon rail */
  collapsible?: boolean
}>(), {
  collapsible: false,
})

const emit = defineEmits<{
  'select': [threadId: string]
  'new-thread': []
  'navigate': [page: 'settings' | 'usage']
}>()

const app = useAppService()
const settings = app.settings
const { theme, threadsDrawerOpen } = settings
const threadsService = app.threads
const navigation = app.navigation

const collapsed = computed(() => props.collapsible && !threadsDrawerOpen.value)

// The thread starts once a folder is picked
const newThread = () => {
  app.folders.openPicker()
  emit('new-thread')
}

const searchInput = ref<InstanceType<typeof Input> | null>(null)

const expand = async ({ focusSearch = false } = {}) => {
  threadsDrawerOpen.value = true
  if (!focusSearch) return
  await nextTick()
  searchInput.value?.$el.focus()
}

// Cmd/Ctrl+K goes to the search from anywhere, opening the sidebar if it's folded. Only the desktop
// sidebar: the mobile drawer isn't there until it's opened
const searchKeys = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl K'
const onKeydown = (event: KeyboardEvent) => {
  if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== 'k') return
  event.preventDefault()
  void expand({ focusSearch: true })
}
onMounted(() => props.collapsible && window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))

// Shared row styling: 40px tall, icon cell first, label second
const rowClass = 'flex h-10 w-full items-center rounded-lg text-sm text-sidebar-foreground/80 transition-colors hover:bg-sidebar-accent hover:text-sidebar-accent-foreground'
/** The page currently open (settings / usage) */
const currentClass = 'bg-sidebar-accent text-sidebar-accent-foreground font-medium'
const labelClass = computed(() => cn(
  'truncate whitespace-nowrap transition-opacity duration-200',
  collapsed.value && 'opacity-0',
))

// Search: matches name, summary, server and folder
const query = ref('')
const needle = computed(() => query.value.trim().toLowerCase())

const matches = (thread: Thread) => {
  const server = app.servers.get(thread.serverId)?.name ?? ''
  return `${thread.name} ${thread.description} ${server} ${thread.folder}`.toLowerCase().includes(needle.value)
}

const filteredThreads = computed(() => {
  const threads = threadsService.sortedThreads.value
  // The rail always shows every thread's status, regardless of the search
  if (!needle.value || collapsed.value) return threads
  return threads.filter(matches)
})

const filteredArchived = computed(() => {
  const threads = threadsService.archivedThreads.value
  return needle.value ? threads.filter(matches) : threads
})

// The archive takes at most half of the thread area, so track its height
const threadArea = ref<HTMLElement | null>(null)
const threadAreaHeight = ref(0)
const areaObserver = new ResizeObserver(([entry]) => {
  threadAreaHeight.value = entry?.contentRect.height ?? 0
})
onMounted(() => threadArea.value && areaObserver.observe(threadArea.value))
onBeforeUnmount(() => areaObserver.disconnect())

// The archive isn't part of the rail
const showArchive = computed(() => !collapsed.value && filteredArchived.value.length > 0)

// Opens by itself while searching, so matches inside it are visible
const archiveOpen = computed(() => showArchive.value && (settings.threadsArchiveOpen.value || !!needle.value))

// Grouping, as configured in settings (server -> folder -> date, in any order)
const groupBy = settings.threadGroupBy

const groups = computed(() => threadGroupTree(
  filteredThreads.value,
  groupBy.value,
  { servers: app.servers.byId.value, now: Date.now(), statusOrder: app.settings.threadStatusOrder.value },
))

// The rail and searches show everything, so ignore collapsed groups there
const collapsedGroups = computed(() =>
  collapsed.value || needle.value ? new Set<string>() : new Set(settings.collapsedThreadGroups.value),
)

const select = (threadId: string) => {
  threadsService.select(threadId)
  emit('select', threadId)
}

// Theme: cycle system -> light -> dark
const themeOptions = {
  system: { label: 'System', icon: RiComputerLine, next: 'light' },
  light: { label: 'Light', icon: RiSunLine, next: 'dark' },
  dark: { label: 'Dark', icon: RiMoonLine, next: 'system' },
} as const

const themeOption = computed(() => themeOptions[theme.value] ?? themeOptions.system)

const cycleTheme = () => {
  theme.value = themeOption.value.next
}
</script>
