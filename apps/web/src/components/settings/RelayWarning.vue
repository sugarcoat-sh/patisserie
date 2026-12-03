<!-- Relays refusing this device, said at the top of Settings, as it can stop servers connecting -->
<template>
  <div v-if="app.nostr.blocking.value.length" class="flex flex-col gap-1 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm">
    <p v-for="relay in app.nostr.blocking.value" :key="relay.url">
      <span class="font-mono">{{ relay.url.replace(/^wss?:\/\//, '') }}</span> is refusing this device: {{ relay.reason }}
    </p>
    <p class="text-muted-foreground">
      Your other relays carry on without it, but if none take what this device sends, it can’t reach your servers.
      Change your relays under Account.
    </p>
  </div>
</template>

<script setup lang="ts">
import { useAppService } from '@/services/app'

const app = useAppService()
</script>
