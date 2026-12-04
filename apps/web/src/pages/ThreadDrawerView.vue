<!--
 Mobile thread drawer. A scene view pushed from ChatPage with threadDrawerOpen.
  - The panel covers the left of the screen; the chat stays visible (inert) beside it.
  - Swipe left anywhere, tap the exposed chat, or pick a thread to close.
    (Except on an archived thread, where a swipe left unarchives it: see SwipeActions.)
 The chat isn't interactive while exposed, so the transparent button over it
 is what makes tapping it close the drawer.
-->
<template>
  <OriginGesture class="relative h-full" :gesture="closeGesture">
    <aside
      aria-label="Threads"
      class="absolute inset-y-0 left-0 bg-sidebar pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-2xl"
      :style="{ width: DRAWER_WIDTH_CSS }"
    >
      <ThreadDrawer
        @select="close"
        @new-thread="close"
        @navigate="openPage"
      />
    </aside>

    <!-- Exposed chat: tap to close -->
    <button
      type="button"
      class="absolute inset-y-0 right-0 cursor-default"
      :style="{ left: DRAWER_WIDTH_CSS }"
      aria-label="Close threads"
      @click="close"
    />
  </OriginGesture>
</template>

<script setup lang="ts">
import { watch } from 'vue'
import { OriginGesture, back, gesture, useOrigin } from '@native-vue-router/core'

import { useAppService } from '@/services/app'
import { DRAWER_WIDTH_CSS, threadDrawerClose } from '@/motions'
import type { PageName } from '@/scene'

import ThreadDrawer from '@/components/layout/ThreadDrawer.vue'

const origin = useOrigin()
const app = useAppService()
const { isDesktop } = app.settings

const closeGesture = gesture.to
  .left()
  .navigate((context) => (context.canGoBack ? back() : null))
  .animate(threadDrawerClose)

const close = async () => {
  if (origin.canGoBack.value) await origin.perform(back(threadDrawerClose))
}

// Settings / usage: close the drawer first, then open the page from the chat
const openPage = async (page: PageName) => {
  await close()
  await app.navigation.open(page)
}

// TODO: New thread should start a thread once that flow exists

// The desktop layout has its own sidebar, so drop the drawer if the screen grows
watch(isDesktop, (desktop) => {
  if (desktop) close()
})
</script>
