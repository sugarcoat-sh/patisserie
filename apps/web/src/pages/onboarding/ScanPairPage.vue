<!--
 Log in by scanning the one-time QR code shown on a signed-in device
 (Settings → Devices → Add a device). Falls back to pairing with a code.
-->
<template>
  <OnboardingShell
    title="Scan the code"
    description="On a device you’re signed in on, open Settings → Devices → Add a device, then point this camera at the code."
  >
    <div class="relative">
      <QRCodeScanner v-if="state === 'scanning'" :key="attempt" @detected="pair" />

      <div v-else class="flex aspect-square w-full flex-col items-center justify-center gap-3 rounded-2xl border bg-card p-6 text-center">
        <template v-if="state === 'pairing'">
          <span class="size-7 animate-spin rounded-full border-2 border-brand/25 border-t-brand" />
          <p class="text-sm font-medium">Connecting to your other device…</p>
          <p class="text-sm text-muted-foreground">Keep both devices open.</p>
        </template>
        <template v-else>
          <p class="text-sm text-destructive">{{ error }}</p>
          <Button variant="outline" size="sm" @click="retry">
            <RiRefreshLine />
            Scan again
          </Button>
        </template>
      </div>
    </div>

    <Button variant="ghost" class="self-center text-muted-foreground" @click="useCode">
      Pair with a code instead
    </Button>
  </OnboardingShell>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { originView, replace, slideLeft, useOrigin } from '@native-vue-router/core'
import { RiRefreshLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'

import { Button } from '@/components/ui/button'
import OnboardingShell from '@/components/auth/OnboardingShell.vue'
import QRCodeScanner from '@/components/auth/QRCodeScanner.vue'
import CodePairPage from '@/pages/onboarding/CodePairPage.vue'

const origin = useOrigin()
const identity = useAppService().identity

const state = ref<'scanning' | 'pairing' | 'failed'>('scanning')
const error = ref('')
/** Bumped to remount the scanner (restart the camera) */
const attempt = ref(0)

const pair = async (payload: string) => {
  state.value = 'pairing'
  try {
    // When this resolves the account is set and the app replaces onboarding
    await identity.pairFromInvite(payload)
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Pairing didn’t work.'
    state.value = 'failed'
  }
}

const retry = () => {
  attempt.value += 1
  state.value = 'scanning'
}

const useCode = () => {
  void origin.perform(replace(originView(CodePairPage, undefined, { key: 'code', name: 'Pair with a code' }), slideLeft))
}
</script>
