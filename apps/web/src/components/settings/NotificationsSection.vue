<!--
 Notifications on this device: turning them on (which asks the browser), a test, and why they can't be
 had here when they can't
-->
<template>
  <SettingsSection title="Notifications" :icon="RiNotification3Line">
    <label class="flex items-center gap-3 px-4 py-3">
      <span class="min-w-0 flex-1">
        <span class="block text-sm font-medium">Notify this device</span>
        <span class="block text-sm text-muted-foreground">
          <template v-if="notifications.missing === 'home-screen'">Your device allows this once Patisserie is on its Home Screen: open the browser’s Share menu, choose Add to Home Screen, and turn it on from there.</template>
          <template v-else-if="notifications.missing === 'desktop'">Not in the desktop app yet. Turn it on in a browser, or on your phone.</template>
          <template v-else-if="notifications.missing">This browser can’t.</template>
          <template v-else>When a thread is done or needs you, with the app closed too. Not for the thread you’re looking at. Your servers encrypt them, so only this device can read them.</template>
        </span>
      </span>
      <input
        :checked="notifications.on.value"
        :disabled="!!notifications.missing || notifications.busy.value"
        type="checkbox"
        class="size-4 shrink-0 accent-brand"
        @change="toggle"
      >
    </label>
    <div v-if="notifications.on.value && !notifications.blocked.value" class="flex items-center gap-3 px-4 py-3">
      <span class="min-w-0 flex-1 text-sm text-muted-foreground">
        <template v-if="outdated">{{ outdated }} can’t send any until {{ notifications.outdated.value.length === 1 ? 'it’s' : 'they’re' }} updated.</template>
        <template v-else>See that they arrive.</template>
      </span>
      <Button variant="outline" size="sm" class="shrink-0" :disabled="notifications.busy.value" @click="notifications.test()">Send a test</Button>
    </div>
    <p v-if="notifications.blocked.value" class="px-4 py-3 text-sm text-destructive">Your browser or device is set not to show them. Allow notifications for Patisserie in its settings, or turn this off and on again to be asked.</p>
    <p v-else-if="notifications.error.value" role="alert" class="px-4 py-3 text-sm text-destructive">{{ notifications.error.value }}</p>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { RiNotification3Line } from '@remixicon/vue'

import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'

const notifications = useAppService().notifications

const outdated = computed(() => notifications.outdated.value.map((server) => server.name).join(', '))

const toggle = async (event: Event) => {
  const box = event.target as HTMLInputElement
  await (box.checked ? notifications.turnOn() : notifications.turnOff())
  // Not allowed after all
  box.checked = notifications.on.value
}
</script>
