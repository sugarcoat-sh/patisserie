<script setup lang="ts">
import { ref, shallowRef, watch } from 'vue'
import { RiCloseLine } from '@remixicon/vue'
import { OriginScene, createOriginScene, originView } from '@native-vue-router/core'

import MainLayout from '@/layouts/MainLayout.vue'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppService } from '@/services/app'
import { scene } from '@/scene'
import WelcomePage from '@/pages/onboarding/WelcomePage.vue'
import { Button } from '@/components/ui/button'
import { updateReady } from '@/lib/app-update'

const identity = useAppService().identity

/*
 * Signed out: sign-up / login in their own scene (so steps slide and swipe back).
 * A fresh one each time, so signing out always starts at Welcome.
 */
const createOnboardingScene = () => createOriginScene({
  initial: originView(WelcomePage, undefined, { key: 'welcome', name: 'Welcome' }),
})
const onboardingScene = shallowRef(createOnboardingScene())
watch(identity.signedIn, (signedIn) => {
  if (!signedIn) onboardingScene.value = createOnboardingScene()
})

/** A newer version is published (lib/app-update.ts): offer it until reloaded, or put off */
const updateDismissed = ref(false)
const reload = () => window.location.reload()
</script>

<template>
  <!-- Shared tooltip timing: once one is open, moving to the next shows it instantly -->
  <TooltipProvider :delay-duration="300" :skip-delay-duration="400">
    <Transition
      mode="out-in"
      enter-active-class="transition-opacity duration-300"
      leave-active-class="transition-opacity duration-200"
      enter-from-class="opacity-0"
      leave-to-class="opacity-0"
    >
      <MainLayout v-if="identity.signedIn.value" key="app">
        <OriginScene :scene="scene" />
      </MainLayout>
      <div v-else key="onboarding" class="h-full">
        <OriginScene :scene="onboardingScene" />
      </div>
    </Transition>

    <!-- A newer version: reload for it -->
    <Transition
      enter-active-class="transition duration-300"
      leave-active-class="transition duration-200"
      enter-from-class="-translate-y-4 opacity-0"
      leave-to-class="-translate-y-4 opacity-0"
    >
      <div v-if="updateReady && !updateDismissed" class="pointer-events-none fixed inset-x-0 top-0 z-[100] flex justify-center px-3 pt-[calc(0.5rem+env(safe-area-inset-top))]">
        <div role="status" class="pointer-events-auto flex items-center gap-2 rounded-full border bg-card py-1.5 pr-1.5 pl-4 text-sm shadow-lg">
          <span>A new version is available</span>
          <Button size="sm" class="rounded-full" @click="reload">Reload</Button>
          <button type="button" aria-label="Later" class="grid size-7 place-items-center rounded-full text-muted-foreground hover:bg-accent" @click="updateDismissed = true">
            <RiCloseLine size="16" />
          </button>
        </div>
      </div>
    </Transition>
  </TooltipProvider>
</template>

<style>
/* The scene needs a definite size; dvh keeps it correct under mobile browser chrome */
html,
body,
#app {
  height: 100%;
  height: 100dvh;
  margin: 0;
  overflow: hidden;
}

/*
 * iOS home screen app: drawn under the status bar (black-translucent, see index.html), 100dvh isn't
 * dependable: sometimes the screen less the status bar (a strip at the bottom), sometimes all of it.
 * Pinned to the edges instead, the app is whatever the screen is. Only there (standalone, and iOS's
 * WebKit: -webkit-touch-callout), since browsers and Android measure right
 */
@media (display-mode: standalone) {
  @supports (-webkit-touch-callout: none) {
    html,
    body {
      height: 100%;
    }
    #app {
      position: fixed;
      inset: 0;
      height: auto;
    }
  }
}

/* The router paints the scene black by default; show the app surface behind transitions instead */
.nvo-scene {
  background: var(--background);
}
</style>
