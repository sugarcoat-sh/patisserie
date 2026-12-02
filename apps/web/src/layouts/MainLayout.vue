<!--
 App shell.
  - Desktop: collapsible thread sidebar beside the content, which sits as an inset panel.
  - Mobile: content only; the thread list opens as a gesture drawer inside the scene instead.
-->
<template>
  <div class="flex h-full bg-sidebar">
    <!-- Desktop sidebar: full thread list or slim icon rail -->
    <aside
      v-if="isDesktop"
      aria-label="Threads"
      :data-collapsed="!threadsDrawerOpen"
      :class="cn(
        'shrink-0 overflow-hidden text-sidebar-foreground',
        'transition-[width] duration-300 ease-smooth motion-reduce:transition-none',
        threadsDrawerOpen ? 'w-72' : 'w-16',
      )"
    >
      <!-- The sidebar sits outside the scene, so it navigates through the Navigation service -->
      <ThreadDrawer
        collapsible
        @select="navigation.home()"
        @new-thread="navigation.home()"
        @navigate="(page) => navigation.open(page)"
      />
    </aside>

    <!-- Main content -->
    <main
      :class="cn(
        'relative min-w-0 flex-1 overflow-hidden bg-background',
        isDesktop && 'my-2 mr-2 rounded-xl border shadow-xs',
      )"
    >
      <slot />
    </main>

    <!-- Where a new thread works; opened from "New thread" and from a draft's folder -->
    <FolderPicker />
    <FileViewer />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'

import ThreadDrawer from '@/components/layout/ThreadDrawer.vue'
import FolderPicker from '@/components/chat/FolderPicker.vue'
import FileViewer from '@/components/chat/FileViewer.vue'

// Destructured refs stay reactive and are auto-unwrapped in the template
const app = useAppService()
const { isDesktop, threadsDrawerOpen } = app.settings
const navigation = app.navigation

// Cmd/Ctrl+B toggles the sidebar, matching common editor conventions
const onKeydown = (event: KeyboardEvent) => {
  if (!isDesktop.value) return
  if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'b') {
    event.preventDefault()
    threadsDrawerOpen.value = !threadsDrawerOpen.value
  }
}

onMounted(() => window.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
</script>
