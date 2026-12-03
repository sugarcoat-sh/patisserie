<!--
 Settings → Devices: this account's admin devices.
  - Restore this device, when the relays lost the record that makes it part of the account
  - Remove one (takes the account key; the mesh and vault move to new keys it never sees)
  - Add one: pushes the pairing page
-->
<template>
  <div class="flex flex-col gap-8">
    <SettingsSection title="Devices" :icon="RiDeviceLine">
      <div v-if="app.mesh.lostThisDevice.value" class="flex flex-col gap-3 border-b px-4 py-3">
        <p class="text-sm">
          Your relays no longer have the record that makes this device part of your account (it was on a
          relay that’s gone), so your servers won’t accept what it asks, adopting included.
          Your account key can write it again.
        </p>
        <Button v-if="identity.accountKey.value" size="sm" class="self-start" :disabled="restoring" @click="restoreThisDevice">
          {{ restoring ? 'Restoring…' : 'Restore this device' }}
        </Button>
        <AccountKeyForm v-else reason="Enter your account key to restore this device." />
        <p v-if="restoreError" class="text-xs text-destructive">Couldn’t restore it: {{ restoreError }}</p>
      </div>
      <ul class="divide-y">
        <li v-for="device in app.mesh.devices.value" :key="device.id" class="flex items-center gap-3 px-4 py-3">
          <component :is="deviceIcon(device.name)" size="18" class="shrink-0 text-muted-foreground" />
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="truncate text-sm font-medium">{{ device.name }}</span>
            <span class="text-xs text-muted-foreground">{{ device.current ? 'This device' : 'Can manage your servers' }}</span>
          </span>
          <template v-if="!device.current">
            <template v-if="confirming === device.id">
              <Button variant="ghost" size="sm" @click="confirming = null">Cancel</Button>
              <Button variant="destructive" size="sm" :disabled="!identity.accountKey.value" @click="removeDevice(device.id)">Remove</Button>
            </template>
            <Button v-else variant="ghost" size="sm" class="text-muted-foreground" @click="confirming = device.id">Remove</Button>
          </template>
        </li>
      </ul>
      <div v-if="confirmingDevice && !identity.accountKey.value" class="px-4 py-3">
        <AccountKeyForm :reason="`Removing ${confirmingDevice.name} takes your account key.`" />
      </div>
      <button
        type="button"
        class="flex w-full items-center gap-3 rounded-b-xl border-t px-4 py-3 text-left text-sm font-medium text-brand transition-colors hover:bg-accent/50"
        @click="app.navigation.push('add-device')"
      >
        <RiAddLine size="18" class="shrink-0" />
        Add a device
        <RiArrowRightSLine size="18" class="ml-auto text-muted-foreground" />
      </button>
    </SettingsSection>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiAddLine, RiArrowRightSLine, RiComputerLine, RiDeviceLine, RiSmartphoneLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import AccountKeyForm from '@/components/auth/AccountKeyForm.vue'
import { Button } from '@/components/ui/button'

const app = useAppService()
const identity = app.identity

/** Device id waiting for a second tap to confirm removing it */
const confirming = ref<string | null>(null)
const confirmingDevice = computed(() => app.mesh.devices.value.find((device) => device.id === confirming.value))

/** Revoke the device, then move the mesh and vault to new keys it never sees */
const removeDevice = async (deviceId: string) => {
  confirming.value = null
  await app.mesh.removeDevice(deviceId, identity.accountKey.value!)
  await app.vault.rotate()
}

const deviceIcon = (name: string) => (/iOS|Android/.test(name) ? RiSmartphoneLine : RiComputerLine)

const restoring = ref(false)
const restoreError = ref('')
const restoreThisDevice = async () => {
  restoring.value = true
  restoreError.value = ''
  try {
    await app.mesh.restoreThisDevice(identity.accountKey.value!)
  } catch (error) {
    restoreError.value = (error as Error).message
  } finally {
    restoring.value = false
  }
}
</script>
