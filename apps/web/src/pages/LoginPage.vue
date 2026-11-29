<!--
The login page:
  # acquiring the parent private key
   - Scan QR Code to WebRTC connection - parent sends private key to child device through direct connection
   - Copy-paste WebRTC connection - parent sends private key to child device through copy-paste
   - Import private key from file - No transport required, immediately to user instantiation

   # connecting user
   - In the NOSTR:uPublicKey.devices namespace, upload devices device specific public key
   - in the NOSTR:uPublicKey.servers namespace, grab all available servers
   - for each server:
    - check if server is authenticated/signed
    - if it is, establish a WebRTC connection to the server
    - if it is not, add it to the "adopt" list

 So, functionality we need on this page"
 - Scan QR Code
 - Copy-paste WebRTC connection
  - Create WebRTC connection to parent device (this should handle the rest)
 - Import private key from file

 Each option is its own page (src/pages/onboarding/); all end at DeviceSetupPage,
 which does the "connecting user" part.
-->
<template>
  <OnboardingShell
    title="Log in"
    description="Use a device you’re already signed in on, or your account key."
  >
    <ul class="flex flex-col gap-2">
      <li v-for="option in options" :key="option.key">
        <button
          type="button"
          class="flex w-full items-center gap-4 rounded-xl border bg-card p-4 text-left transition-colors hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60"
          @click="go(option)"
        >
          <span class="grid size-10 shrink-0 place-items-center rounded-lg bg-muted text-foreground">
            <component :is="option.icon" size="20" />
          </span>
          <span class="flex min-w-0 flex-1 flex-col gap-0.5">
            <span class="text-sm font-medium">{{ option.title }}</span>
            <span class="text-sm text-muted-foreground">{{ option.description }}</span>
          </span>
          <RiArrowRightSLine size="18" class="shrink-0 text-muted-foreground" />
        </button>
      </li>
    </ul>
  </OnboardingShell>
</template>

<script setup lang="ts">
import type { Component } from 'vue'
import { forward, originView, slideLeft, useOrigin } from '@native-vue-router/core'
import { RiArrowRightSLine, RiKey2Line, RiLinksLine, RiQrScan2Line } from '@remixicon/vue'

import OnboardingShell from '@/components/auth/OnboardingShell.vue'
import ScanPairPage from '@/pages/onboarding/ScanPairPage.vue'
import CodePairPage from '@/pages/onboarding/CodePairPage.vue'
import ImportKeyPage from '@/pages/onboarding/ImportKeyPage.vue'

const origin = useOrigin()

type Option = { key: string, title: string, description: string, icon: Component, page: Component }

const options: Option[] = [
  {
    key: 'scan',
    title: 'Scan a QR code',
    description: 'On your other device, open Settings → Devices → Add a device.',
    icon: RiQrScan2Line,
    page: ScanPairPage,
  },
  {
    key: 'code',
    title: 'Pair with a code',
    description: 'No camera? Swap a code with your other device instead.',
    icon: RiLinksLine,
    page: CodePairPage,
  },
  {
    key: 'key',
    title: 'Use your account key',
    description: 'Enter your 24 words, or open your key file.',
    icon: RiKey2Line,
    page: ImportKeyPage,
  },
]

const go = (option: Option) => {
  void origin.perform(forward(originView(option.page, undefined, { key: option.key, name: option.title }), slideLeft))
}
</script>
