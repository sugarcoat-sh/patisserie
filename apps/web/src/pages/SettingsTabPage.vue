<!--
 One settings tab as its own page, pushed from the Settings list on mobile (like iOS Settings).
 Back, or swiping from the left edge, returns to the list.
 If the window grows to desktop width, it goes back to Settings with this tab open in the rail,
 and if the tab goes away (developer mode turned off from it), back to the list.
-->
<template>
  <PageShell :title="option?.label ?? 'Settings'">
    <component :is="option.panel" v-if="option" />
  </PageShell>
</template>

<script setup lang="ts">
import { computed, watch } from 'vue'

import { useAppService } from '@/services/app'

import PageShell from '@/components/layout/PageShell.vue'
import { settingsTabs } from '@/components/settings/tabs'

const props = defineProps<{
  /** The tab's id (see settings/tabs.ts) */
  tab: string
}>()

const app = useAppService()
const tabs = settingsTabs(app)
const option = computed(() => tabs.value.find((candidate) => candidate.id === props.tab))

watch(
  () => app.settings.isDesktop.value || !option.value,
  (leave) => {
    if (!leave) return
    if (option.value) app.settings.settingsTab.value = props.tab
    void app.navigation.back()
  },
)
</script>
