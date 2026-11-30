<!--
 Add a device (from Settings → Devices), the signed-in side of pairing:
  - QR code: a one-time invite with an expiry countdown, for the new device to scan
  - Use a code: paste the new device's code, copy back the reply (no camera needed)
 Adding a device takes the account key, so a device that doesn't hold it asks for it first.
 When the new device is added, shows it was.
-->
<template>
  <PageShell title="Add a device">
    <!-- Added -->
    <div v-if="added" class="flex flex-col items-center gap-3 py-12 text-center">
      <span class="grid size-12 place-items-center rounded-full bg-status-done/15 text-status-done">
        <RiCheckboxCircleFill size="26" />
      </span>
      <h2 class="text-base font-semibold">{{ added.name }} was added</h2>
      <p class="max-w-xs text-sm text-muted-foreground">It can now see your threads and connect to your servers.</p>
      <Button class="mt-2" @click="app.navigation.back()">Done</Button>
    </div>

    <section v-else-if="!identity.accountKey.value" class="rounded-xl border bg-card p-4">
      <AccountKeyForm reason="Adding a device takes your account key: the 24 words you saved when you made the account." @unlocked="newInvite" />
    </section>

    <template v-else>
      <p class="text-[15px] leading-relaxed text-muted-foreground">
        On the new device, open Patisserie and choose <span class="font-medium text-foreground">I already have an account</span>.
      </p>

      <SegmentedControl v-model="method" label="Pairing method" :options="methods" />

      <!-- QR code -->
      <section v-if="method === 'qr'" class="flex flex-col items-center gap-4 rounded-xl border bg-card p-6 text-center">
        <template v-if="invite && !expired">
          <QRCode :value="invite.qrPayload" label="One-time pairing code" />
          <div class="flex flex-col gap-1">
            <p class="text-sm font-medium">Scan this with the new device</p>
            <p class="text-sm text-muted-foreground tabular-nums">Works once · expires in {{ countdown }}</p>
          </div>
        </template>
        <template v-else-if="expired">
          <p class="text-sm text-muted-foreground">This code expired.</p>
          <Button variant="outline" size="sm" @click="newInvite">
            <RiRefreshLine />
            Make a new code
          </Button>
        </template>
        <span v-else class="size-[244px] animate-pulse rounded-2xl bg-muted" />
      </section>

      <!-- Copy-paste -->
      <template v-else>
        <section class="flex flex-col gap-2.5 rounded-xl border bg-card p-4">
          <h2 class="text-sm font-medium"><span class="text-muted-foreground">1.</span> Paste the code from the new device</h2>
          <p class="text-sm text-muted-foreground">It’s under Log in → Pair with a code, and starts with PATISSERIE-REQ-.</p>
          <textarea
            v-model="request"
            rows="2"
            aria-label="Code from the new device"
            placeholder="PATISSERIE-REQ-…"
            autocomplete="off"
            autocapitalize="off"
            spellcheck="false"
            :disabled="!!reply"
            class="w-full resize-none rounded-lg border bg-background px-3 py-2 font-mono text-base outline-none focus-visible:border-ring/50 focus-visible:ring-4 focus-visible:ring-ring/10 disabled:opacity-60 md:text-xs"
          />
          <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
          <Button v-if="!reply" size="sm" class="self-start" :disabled="!request.trim() || busy" @click="createReply">
            {{ busy ? 'Creating…' : 'Create reply' }}
          </Button>
        </section>

        <section v-if="reply" class="flex flex-col gap-2.5 rounded-xl border bg-card p-4">
          <h2 class="text-sm font-medium"><span class="text-muted-foreground">2.</span> Give this reply to the new device</h2>
          <code class="rounded-lg bg-muted px-3 py-2 font-mono text-xs break-all">{{ reply }}</code>
          <CopyButton :text="reply" label="Copy reply" class="self-start" />
          <p class="text-sm text-muted-foreground">The new device is already added; it signs in when you enter this reply.</p>
        </section>
      </template>

      <p v-if="method === 'qr' && error" class="text-sm text-destructive">{{ error }}</p>
    </template>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { RiCheckboxCircleFill, RiLinksLine, RiQrCodeLine, RiRefreshLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'
import type { Device } from '@/services/identity'
import type { PairingInvite } from '@/services/pairing'

import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'
import PageShell from '@/components/layout/PageShell.vue'
import QRCode from '@/components/auth/QRCode.vue'
import AccountKeyForm from '@/components/auth/AccountKeyForm.vue'

const app = useAppService()
const identity = app.identity

const methods = [
  { value: 'qr' as const, label: 'QR code', icon: RiQrCodeLine },
  { value: 'code' as const, label: 'Use a code', icon: RiLinksLine },
]
const method = ref<'qr' | 'code'>('qr')

// QR invite with a live countdown
const invite = ref<PairingInvite | null>(null)
const now = ref(Date.now())
const ticker = setInterval(() => (now.value = Date.now()), 1000)
onBeforeUnmount(() => clearInterval(ticker))

const remaining = computed(() => (invite.value ? Math.max(0, invite.value.expiresAt - now.value) : 0))
const expired = computed(() => !!invite.value && remaining.value === 0)
const countdown = computed(() => {
  const seconds = Math.ceil(remaining.value / 1000)
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
})

const newInvite = () => {
  invite.value?.cancel()
  invite.value = null
  error.value = ''
  if (!identity.accountKey.value) return
  invite.value = app.pairing.createInvite((device) => (added.value = device), (e) => (error.value = e.message))
}
onMounted(newInvite)
onBeforeUnmount(() => invite.value?.cancel())

// Copy-paste
const request = ref('')
const reply = ref('')
const error = ref('')
const busy = ref(false)

const createReply = async () => {
  busy.value = true
  error.value = ''
  try {
    reply.value = (await app.pairing.replyToRequest(request.value)).reply
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'That code didn’t work.'
  } finally {
    busy.value = false
  }
}

// Done
const added = ref<Device | null>(null)
</script>
