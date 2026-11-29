<!--
 Frame for the sign-up / login pages (their own scene, shown before the app).
  - Calm, centred column: title, description, content, actions pinned at the bottom on phones
  - Back button and swipe-back from the left edge when there's somewhere to go back to
-->
<template>
  <OriginGesture class="flex h-full flex-col bg-background" :gesture="backGesture">
    <header class="flex h-[calc(3.5rem+env(safe-area-inset-top))] shrink-0 items-center px-3 pt-[env(safe-area-inset-top)]">
      <Button
        v-if="origin.canGoBack.value && !hideBack"
        variant="ghost"
        size="icon"
        aria-label="Back"
        @click="goBack"
      >
        <RiArrowLeftLine size="20" />
      </Button>
    </header>

    <div class="min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto">
      <div class="mx-auto flex min-h-full max-w-md flex-col px-5 pb-[calc(1.5rem+env(safe-area-inset-bottom))] sm:justify-center sm:pb-16">
        <div class="flex flex-col gap-2 pt-2 pb-6">
          <span v-if="icon" class="mb-2 grid size-11 place-items-center rounded-xl bg-brand-soft text-brand">
            <component :is="icon" size="22" />
          </span>
          <h1 class="text-2xl font-semibold tracking-tight">{{ title }}</h1>
          <p v-if="description" class="text-[15px] leading-relaxed text-muted-foreground">{{ description }}</p>
        </div>

        <div class="flex flex-col gap-4">
          <slot />
        </div>

        <!-- Actions: pinned to the bottom on phones, follow the content on larger screens -->
        <div v-if="$slots.actions" class="mt-auto flex flex-col gap-2 pt-8 sm:mt-0">
          <slot name="actions" />
        </div>
      </div>
    </div>
  </OriginGesture>
</template>

<script setup lang="ts">
import type { Component } from 'vue'
import { OriginGesture, back, gesture, slideRight, useOrigin } from '@native-vue-router/core'
import { RiArrowLeftLine } from '@remixicon/vue'

import { Button } from '@/components/ui/button'

defineProps<{
  title: string
  description?: string
  icon?: Component
  /** e.g. while setting up, there's no going back */
  hideBack?: boolean
}>()

const origin = useOrigin()

const backGesture = gesture.from
  .left('clamp(24px, 8%, 48px)')
  .to.right()
  .navigate((context) => (context.canGoBack ? back() : null))
  .animate(slideRight)

const goBack = () => {
  if (origin.canGoBack.value) void origin.perform(back(slideRight))
}
</script>
