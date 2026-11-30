<script setup lang="ts">
import { shallowRef, watch } from 'vue'
import { OriginScene, createOriginScene, originView } from '@native-vue-router/core'

import MainLayout from '@/layouts/MainLayout.vue'
import { TooltipProvider } from '@/components/ui/tooltip'
import { useAppService } from '@/services/app'
import { scene } from '@/scene'
import WelcomePage from '@/pages/onboarding/WelcomePage.vue'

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
 * iOS home screen app: drawn under the status bar (black-translucent, see index.html), its 100dvh is
 * still the screen less the status bar, leaving a strip at the bottom. Add it back. Only there
 * (standalone, and iOS's WebKit: -webkit-touch-callout), since browsers and Android measure right
 */
@media (display-mode: standalone) {
  @supports (-webkit-touch-callout: none) {
    html,
    body,
    #app {
      height: calc(100dvh + env(safe-area-inset-top));
    }
  }
}

/* The router paints the scene black by default; show the app surface behind transitions instead */
.nvo-scene {
  background: var(--background);
}
</style>
