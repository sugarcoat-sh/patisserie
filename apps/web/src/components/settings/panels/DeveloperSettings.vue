<!--
 Settings → Developer, only listed in developer mode (tap the logo 7 times); turning it off
 hides the tab again.
-->
<template>
  <div class="flex flex-col gap-8">
    <SettingsSection v-if="settings.devMode.value" title="Developer" :icon="RiBugLine">
      <div class="flex items-center gap-3 px-4 py-3">
        <div class="min-w-0 flex-1">
          <p class="text-sm font-medium">Developer mode</p>
          <p class="text-sm text-muted-foreground">Copy or download a thread’s transcript from the top-right of the chat.</p>
        </div>
        <Button variant="outline" size="sm" @click="settings.devMode.value = false">Turn off</Button>
      </div>
      <label class="flex items-center gap-3 px-4 py-3">
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-medium">Performance HUD</span>
          <span class="block text-sm text-muted-foreground">Frame rate, and how smoothly each animation, drag and scroll ran: frames dropped, the worst ones, and (in Chromium) what held them up.</span>
        </span>
        <input v-model="settings.perfHud.value" type="checkbox" class="size-4 shrink-0 accent-brand">
      </label>
    </SettingsSection>

    <NostrSection v-if="settings.devMode.value" />
    <NostrCleanupSection v-if="settings.devMode.value" />
  </div>
</template>

<script setup lang="ts">
import { RiBugLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import NostrSection from '@/components/settings/NostrSection.vue'
import NostrCleanupSection from '@/components/settings/NostrCleanupSection.vue'
import { Button } from '@/components/ui/button'

const settings = useAppService().settings
</script>
