<!--
 Sign-up: "Here's your key. Keep it safe."
  - A new account key as 24 words (blurred until revealed), with copy and download
  - The user confirms they've saved it before the account is created
-->
<template>
  <OnboardingShell
    title="Here’s your key"
    description="This key is your account. It’s the only way back in if you lose your devices, so keep it safe and never share it."
    :icon="RiKey2Line"
  >
    <template v-if="key">
      <KeyWordsGrid v-model:revealed="revealed" :words="key.words" />

      <div class="flex gap-2">
        <CopyButton :text="key.words.join(' ')" label="Copy words" class="flex-1" />
        <Button variant="outline" size="sm" class="flex-1" @click="download">
          <RiDownload2Line />
          Download key file
        </Button>
      </div>

      <p class="rounded-xl bg-muted/60 px-4 py-3 text-sm leading-relaxed text-muted-foreground">
        Write the words down, or keep the file somewhere safe like a password manager.
        Anyone with this key can use your account.
      </p>

      <label class="flex cursor-pointer items-start gap-3 rounded-xl border bg-card p-4 text-sm">
        <input v-model="saved" type="checkbox" class="mt-0.5 size-4 shrink-0 accent-(--brand)">
        <span>I’ve saved my key somewhere safe</span>
      </label>
    </template>

    <div v-else class="flex justify-center py-10">
      <span class="size-6 animate-spin rounded-full border-2 border-muted border-t-brand" />
    </div>

    <template #actions>
      <Button size="lg" class="w-full" :disabled="!key || !saved" @click="create">
        Create account
      </Button>
    </template>
  </OnboardingShell>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { originView, replace, slideLeft, useOrigin } from '@native-vue-router/core'
import { RiDownload2Line, RiKey2Line } from '@remixicon/vue'

import { downloadText } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { NewAccountKey } from '@/services/identity'

import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import KeyWordsGrid from '@/components/auth/KeyWordsGrid.vue'
import OnboardingShell from '@/components/auth/OnboardingShell.vue'
import DeviceSetupPage from '@/pages/onboarding/DeviceSetupPage.vue'

const origin = useOrigin()
const identity = useAppService().identity

const key = ref<NewAccountKey | null>(null)
const revealed = ref(false)
const saved = ref(false)

onMounted(async () => {
  key.value = await identity.generateKey()
})

const download = () => {
  if (key.value) downloadText(`patisserie-key-${key.value.accountId}.json`, key.value.backupFile)
}

const create = () => {
  if (!key.value || !saved.value) return
  void origin.perform(replace(
    originView(DeviceSetupPage, { accountKey: key.value, newAccount: true }, { key: 'setup', name: 'Setting up' }),
    slideLeft,
  ))
}
</script>
