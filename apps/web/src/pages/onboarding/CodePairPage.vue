<!--
 Log in by swapping codes with a signed-in device (for when there's no camera):
  1. Copy this device's code to the other device (Settings → Devices → Add a device → Use a code)
  2. Paste back the reply it gives you
-->
<template>
  <OnboardingShell
    title="Pair with a code"
    description="Swap two codes with a device you’re signed in on. Copy them however you like: a message to yourself, a password manager, typing."
    :icon="RiLinksLine"
  >
    <!-- Step 1 -->
    <section class="flex flex-col gap-2.5 rounded-xl border bg-card p-4">
      <h2 class="text-sm font-medium"><span class="text-muted-foreground">1.</span> Copy this code to your other device</h2>
      <p class="text-sm text-muted-foreground">There, open Settings → Devices → Add a device → Use a code.</p>
      <code v-if="request" class="rounded-lg bg-muted px-3 py-2 font-mono text-xs break-all">{{ request }}</code>
      <span v-else class="h-8 animate-pulse rounded-lg bg-muted" />
      <CopyButton v-if="request" :text="request" label="Copy code" class="self-start" />
    </section>

    <!-- Step 2 -->
    <section class="flex flex-col gap-2.5 rounded-xl border bg-card p-4">
      <h2 class="text-sm font-medium"><span class="text-muted-foreground">2.</span> Paste the reply</h2>
      <textarea
        v-model="reply"
        rows="2"
        aria-label="Reply code"
        placeholder="PATISSERIE-REPLY-…"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        class="w-full resize-none rounded-lg border bg-background px-3 py-2 font-mono text-base outline-none focus-visible:border-ring/50 focus-visible:ring-4 focus-visible:ring-ring/10 md:text-xs"
      />
      <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
    </section>

    <template #actions>
      <Button size="lg" class="w-full" :disabled="!reply.trim() || busy" @click="pair">
        {{ busy ? 'Connecting…' : 'Continue' }}
      </Button>
    </template>
  </OnboardingShell>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { RiLinksLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'

import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import OnboardingShell from '@/components/auth/OnboardingShell.vue'

const identity = useAppService().identity

const request = ref('')
const reply = ref('')
const error = ref('')
const busy = ref(false)

onMounted(async () => {
  request.value = await identity.createPairingRequest()
})

const pair = async () => {
  busy.value = true
  error.value = ''
  try {
    // When this resolves the account is set and the app replaces onboarding
    await identity.completePairing(reply.value)
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Pairing didn’t work.'
  } finally {
    busy.value = false
  }
}
</script>
