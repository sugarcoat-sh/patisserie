<!-- Settings → Account: account ID, account key on this device, relays, clearing old data, sign out of this device -->
<template>
  <div class="flex flex-col gap-8">
    <SettingsSection title="Account" :icon="RiUserLine">
      <div class="flex items-center gap-3 px-4 py-3">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Account ID</span>
          <span class="truncate font-mono text-sm text-muted-foreground">{{ identity.account.value?.id }}</span>
        </span>
        <CopyButton v-if="identity.account.value" :text="identity.account.value.id" variant="ghost" />
      </div>
      <div class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Account key</span>
          <span class="text-sm text-muted-foreground">
            {{ identity.accountKey.value
              ? 'Kept on this device, so it can add and remove devices without asking.'
              : 'Not kept here. Adding or removing a device asks for your 24 words.' }}
          </span>
        </span>
        <Button v-if="identity.accountKey.value" variant="outline" size="sm" class="shrink-0" @click="identity.forgetAccountKey()">Forget it</Button>
      </div>
      <div class="flex flex-col gap-2 px-4 py-3">
        <span class="flex flex-col">
          <span class="text-sm font-medium">Relays</span>
          <span class="text-sm text-muted-foreground">Where this device finds and reaches your servers. Changes apply when the app reloads.</span>
        </span>
        <Input v-model="relaysText" class="font-mono text-sm" @change="saveRelays" />
        <RelayStatusList class="pt-1" />
      </div>
      <div class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Clear old data</span>
          <span class="text-sm text-muted-foreground">Frees the space deleted threads left on your servers, which may pause for a moment, and clears this device’s copies of conversations that are archived or a month old. Those load from their server again when you open them. Nothing in your thread list is deleted.</span>
          <span v-if="cleared" role="status" class="pt-1 text-sm">{{ cleared }}</span>
        </span>
        <Button variant="outline" size="sm" class="shrink-0" :disabled="clearing" @click="clearOld">
          <RiBrushLine />
          {{ clearing ? 'Clearing…' : 'Clear' }}
        </Button>
      </div>
      <div class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Sign out of this device</span>
          <span class="text-sm text-muted-foreground">You’ll need another device or your account key to sign back in. Conversations stay on your servers; drafts and unsent messages on this device are deleted.</span>
        </span>
        <div class="flex shrink-0 gap-2">
          <template v-if="confirmingSignOut">
            <Button variant="ghost" size="sm" @click="confirmingSignOut = false">Cancel</Button>
            <Button variant="destructive" size="sm" @click="signOut">Sign out</Button>
          </template>
          <Button v-else variant="outline" size="sm" @click="confirmingSignOut = true">
            <RiLogoutBoxRLine />
            Sign out
          </Button>
        </div>
      </div>
    </SettingsSection>
  </div>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { RiBrushLine, RiLogoutBoxRLine, RiUserLine } from '@remixicon/vue'

import { clearOldData } from '@/lib/clear-old-data'
import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import RelayStatusList from '@/components/settings/RelayStatusList.vue'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Input } from '@/components/ui/input'

const app = useAppService()
const settings = app.settings
const identity = app.identity

const relaysText = ref(settings.relays.value.join(', '))
const saveRelays = () => {
  const urls = relaysText.value.split(/[\s,]+/).filter(Boolean)
  if (urls.length > 0) settings.relays.value = urls
}

const clearing = ref(false)
/** What the last clearing did */
const cleared = ref('')
const clearOld = async () => {
  clearing.value = true
  cleared.value = ''
  try {
    cleared.value = await clearOldData(app)
  } catch (error) {
    cleared.value = `Couldn’t clear this device: ${error instanceof Error ? error.message : error}`
  } finally {
    clearing.value = false
  }
}

/** Waiting for a second tap to confirm signing out */
const confirmingSignOut = ref(false)
const signOut = async () => {
  // Leave the app on the chat, so signing back in starts there
  await app.navigation.home()
  await app.signOut()
}
</script>
