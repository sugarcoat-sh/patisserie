<!--
 Settings, pushed over the chat. Laid out like the system settings apps:
  - Desktop (like macOS): the tabs in a rail on the left, always there, and the open tab beside
    them as one surface (see SettingsTabRail). Switching tabs changes the page in place, and the
    last one open is remembered.
  - Mobile (like iOS): a list of the tabs; tapping one pushes it as its own page (SettingsTabPage),
    and Back returns to the list.
 The tabs, in order (see settings/tabs.ts):
  - General: appearance, the thread list, the chat
  - Servers: this computer's, adopted ones, connections, running one elsewhere
  - Devices · Credentials · Links · Account; Developer in developer mode
 A relay refusing this device is said up front on either, as it can stop servers connecting.
-->
<template>
  <PageShell title="Settings" :fill="isDesktop">
    <!-- Desktop: rail and page, side by side -->
    <div v-if="isDesktop" class="flex h-full">
      <SettingsTabRail v-model="tab" :tabs="tabs" />

      <div ref="scroller" class="min-w-0 flex-1 overflow-x-hidden overflow-y-auto bg-background">
        <div class="mx-auto flex max-w-2xl flex-col gap-8 px-8 pt-6 pb-10">
          <RelayWarning />

          <!-- Each tab keeps its state while another is shown; it flows in from the rail when opened -->
          <div
            v-for="option in tabs"
            v-show="tab === option.id"
            :id="`settings-panel-${option.id}`"
            :key="option.id"
            role="tabpanel"
            :aria-labelledby="`settings-tab-${option.id}`"
            class="animate-in fade-in-0 slide-in-from-left-3 duration-300 ease-smooth motion-reduce:animate-none"
          >
            <component :is="option.panel" />
          </div>

          <p class="px-1 text-center text-xs text-muted-foreground">Patisserie · version <span class="font-mono">{{ BUILD_ID }}</span></p>
        </div>
      </div>
    </div>

    <!-- Mobile: the tabs as a list, each pushing its own page -->
    <template v-else>
      <RelayWarning />

      <nav aria-label="Settings" class="overflow-hidden rounded-xl border bg-card">
        <ul class="divide-y">
          <li v-for="option in tabs" :key="option.id">
            <button
              type="button"
              class="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-accent/50 active:bg-accent"
              @click="openTab(option)"
            >
              <span class="grid size-7 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand">
                <component :is="option.icon" size="16" />
              </span>
              <span class="min-w-0 flex-1 truncate text-[15px]">{{ option.label }}</span>
              <span v-if="option.badge" class="grid size-5 shrink-0 place-items-center rounded-full bg-status-attention text-[11px] font-semibold text-background">{{ option.badge }}</span>
              <RiArrowRightSLine size="18" class="shrink-0 text-muted-foreground" />
            </button>
          </li>
        </ul>
      </nav>

      <p class="px-1 pb-2 text-center text-xs text-muted-foreground">Patisserie · version <span class="font-mono">{{ BUILD_ID }}</span></p>
    </template>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { forward, originView, slideLeft, useOrigin } from '@native-vue-router/core'
import { RiArrowRightSLine } from '@remixicon/vue'

import { BUILD_ID } from '@/lib/app-update'
import { useAppService } from '@/services/app'

import PageShell from '@/components/layout/PageShell.vue'
import RelayWarning from '@/components/settings/RelayWarning.vue'
import SettingsTabRail from '@/components/settings/SettingsTabRail.vue'
import { settingsTabs, type SettingsTab } from '@/components/settings/tabs'
import SettingsTabPage from '@/pages/SettingsTabPage.vue'

const app = useAppService()
const settings = app.settings
const isDesktop = settings.isDesktop

const tabs = settingsTabs(app)

/** The tab open on desktop, remembered; one that's gone (developer mode turned off) falls back to General */
const tab = computed({
  get: () => (tabs.value.some((option) => option.id === settings.settingsTab.value) ? settings.settingsTab.value : 'general'),
  set: (value: string) => (settings.settingsTab.value = value),
})

// A newly opened tab starts at its top, not wherever the last one was scrolled to
const scroller = ref<HTMLElement | null>(null)
watch(tab, () => nextTick(() => scroller.value?.scrollTo({ top: 0 })))

/** Mobile: push the tab as its own page. It's remembered too, for when the window is wide again */
const origin = useOrigin()
const openTab = (option: SettingsTab) => {
  settings.settingsTab.value = option.id
  void origin.perform(forward(
    originView(SettingsTabPage, { tab: option.id }, { key: `settings-${option.id}`, name: option.label }),
    slideLeft,
  ))
}
</script>
