<!--
 Frame for pages pushed over the chat (settings, usage, ...).
  - Header with a back button and the page title (desktop: instant, mobile: slides back)
  - Scrolling body in a centred column, or with `fill`, the body as is for pages that lay out
    and scroll their own (desktop settings: the tab rail beside the open tab)
  - Swipe right anywhere on the page to go back
 Provides pageActiveKey so floating UI on the page closes when it moves away.
-->
<template>
  <OriginGesture class="flex h-full flex-col bg-background" :gesture="backGesture">
    <header class="flex h-[calc(3.5rem+env(safe-area-inset-top))] shrink-0 items-center gap-1.5 px-3 pt-[env(safe-area-inset-top)] md:px-5">
      <Button variant="ghost" size="icon" aria-label="Back" title="Back" @click="goBack">
        <RiArrowLeftLine size="20" />
      </Button>
      <h1 class="text-base font-semibold tracking-tight">{{ title }}</h1>
      <div class="ml-auto flex items-center gap-1">
        <slot name="actions" />
      </div>
    </header>

    <!-- pan-y keeps horizontal swipes for the back gesture -->
    <!-- select-text: the gesture area turns selection off inside it; page content should be copyable -->
    <div v-if="fill" class="min-h-0 flex-1 touch-pan-y overflow-hidden select-text">
      <slot />
    </div>
    <div v-else class="min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto select-text">
      <div :class="cn('mx-auto flex flex-col gap-8 px-4 pt-4 pb-[calc(2.5rem+env(safe-area-inset-bottom))] md:px-8 md:pt-6', wide ? 'max-w-4xl' : 'max-w-2xl')">
        <slot />
      </div>
    </div>
  </OriginGesture>
</template>

<script setup lang="ts">
import { computed, provide } from 'vue'
import { OriginGesture, back, gesture, slideRight, useOrigin } from '@native-vue-router/core'
import { RiArrowLeftLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { pageActiveKey } from '@/lib/page'
import { useAppService } from '@/services/app'

import { Button } from '@/components/ui/button'

defineProps<{
  title: string
  /** The body fills the space under the header without the scrolling column */
  fill?: boolean
  /** A wider column, for a page of charts and tables */
  wide?: boolean
}>()

const origin = useOrigin()

const backGesture = gesture.from
  .when(({ event }) => event.pointerType !== 'mouse')
  .to.right()
  .navigate((context) => (context.canGoBack ? back() : null))
  .animate(slideRight)

// Through Navigation so desktop switches back instantly (mobile slides)
const app = useAppService()
const goBack = () => {
  void app.navigation.back()
}

provide(pageActiveKey, computed(() =>
  origin.scene.nodes.value.find((node) => node.key === origin.nodeKey)?.state === 'active',
))
</script>
