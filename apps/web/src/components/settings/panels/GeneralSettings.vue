<!--
 Settings → General: how the app looks and behaves on this device.
  - Appearance: theme
  - Thread list: composable grouping, archive panel height
  - Notifications: on this device, when a thread is done or needs the user
  - Chat: fold finished work, the files each turn changed, whether the agents card opens by itself
  - Dictation: the speech model on this device, once it's been downloaded, and removing it
-->
<template>
  <div class="flex flex-col gap-8">
    <SettingsSection title="Appearance" :icon="RiPaletteLine">
      <div class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p class="text-sm font-medium">Theme</p>
          <p class="text-sm text-muted-foreground">System follows your device’s setting.</p>
        </div>
        <SegmentedControl
          v-model="settings.theme.value"
          label="Theme"
          :options="themeOptions"
          class="sm:w-80"
        />
      </div>
    </SettingsSection>

    <NotificationsSection />

    <SettingsSection title="Thread list" :icon="RiListUnordered">
      <ThreadGroupingEditor />

      <div class="flex flex-col gap-3 p-4">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p class="text-sm font-medium">Archived threads panel</p>
            <p class="text-sm text-muted-foreground">
              <template v-if="settings.archiveHeightMode.value === 'auto'">Opens just tall enough for its threads.</template>
              <template v-else>Opens to the size you choose. Drag its top edge in the sidebar to adjust.</template>
            </p>
          </div>
          <SegmentedControl
            v-model="settings.archiveHeightMode.value"
            label="Archived threads panel height"
            :options="archiveOptions"
            class="sm:w-72"
          />
        </div>

        <!-- Custom size -->
        <div v-if="settings.archiveHeightMode.value === 'custom'" class="flex items-center gap-4">
          <SliderRoot
            :model-value="[archivePercent]"
            :min="10"
            :max="50"
            :step="5"
            class="relative flex h-6 flex-1 touch-none items-center select-none"
            @update:model-value="(value) => value && (settings.archiveHeight.value = value[0]! / 100)"
          >
            <SliderTrack class="relative h-1.5 grow overflow-hidden rounded-full bg-muted">
              <SliderRange class="absolute h-full rounded-full bg-brand" />
            </SliderTrack>
            <SliderThumb aria-label="Archived threads panel size" class="block size-4 rounded-full border-2 border-brand bg-background shadow outline-none focus-visible:ring-4 focus-visible:ring-ring/30" />
          </SliderRoot>
          <span class="w-28 text-right text-sm text-muted-foreground tabular-nums">{{ archivePercent }}% of the list</span>
        </div>
      </div>
    </SettingsSection>

    <SettingsSection title="Chat" :icon="RiChat3Line">
      <label class="flex items-center gap-3 px-4 py-3">
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-medium">Fold finished work</span>
          <span class="block text-sm text-muted-foreground">Once a turn is done, its thinking and tool calls fold behind one line, leaving the reply.</span>
        </span>
        <input v-model="settings.collapseFinishedWork.value" type="checkbox" class="size-4 shrink-0 accent-brand">
      </label>
      <label class="flex items-center gap-3 px-4 py-3">
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-medium">Files changed</span>
          <span class="block text-sm text-muted-foreground">Under a finished turn: the files it changed, with lines added and removed. Needs the thread’s folder to be a git repository.</span>
        </span>
        <input v-model="settings.showTurnChanges.value" type="checkbox" class="size-4 shrink-0 accent-brand">
      </label>
      <label class="flex items-center gap-3 px-4 py-3">
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-medium">Open the agents card by itself</span>
          <span class="block text-sm text-muted-foreground">When the agent starts a subagent, a thread or a background command. Off, it stays folded at the top right until you tap it.</span>
        </span>
        <input v-model="settings.openAgentsCard.value" type="checkbox" class="size-4 shrink-0 accent-brand">
      </label>
    </SettingsSection>

    <SettingsSection v-if="dictation.downloaded.value" title="Dictation" :icon="RiMicLine">
      <div class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p class="text-sm font-medium">Speech model</p>
          <p class="text-sm text-muted-foreground">
            Takes {{ modelSize }} on this device, and turns your voice into text without sending it anywhere. Removing it frees the space; dictating again downloads it again.
            It’s <a href="https://huggingface.co/FeanorLabs/Kirinki-110M" target="_blank" rel="noreferrer" class="underline underline-offset-2">Kirinki-110M</a> by Feanor Labs, made from NVIDIA’s Parakeet (<a href="https://creativecommons.org/licenses/by/4.0/" target="_blank" rel="noreferrer" class="underline underline-offset-2">CC BY 4.0</a>).
          </p>
        </div>
        <Button variant="outline" size="sm" class="shrink-0" :disabled="removing" @click="removeModel">Remove</Button>
      </div>
    </SettingsSection>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui'
import { RiChat3Line, RiComputerLine, RiListUnordered, RiMicLine, RiMoonLine, RiPaletteLine, RiSunLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'

import NotificationsSection from '@/components/settings/NotificationsSection.vue'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import ThreadGroupingEditor from '@/components/settings/ThreadGroupingEditor.vue'
import { Button } from '@/components/ui/button'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'

const { settings, dictation } = useAppService()

const themeOptions = [
  { value: 'system' as const, label: 'System', icon: RiComputerLine },
  { value: 'light' as const, label: 'Light', icon: RiSunLine },
  { value: 'dark' as const, label: 'Dark', icon: RiMoonLine },
]

const archiveOptions = [
  { value: 'auto' as const, label: 'Fit' },
  { value: 'custom' as const, label: 'Custom' },
]

const modelSize = `${Math.round(dictation.bytes / 1024 ** 2)} MB`
const removing = ref(false)
const removeModel = async () => {
  removing.value = true
  await dictation.remove().finally(() => (removing.value = false))
}

const archivePercent = computed(() => Math.round(settings.archiveHeight.value * 100))
</script>
