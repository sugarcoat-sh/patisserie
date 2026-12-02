<!--
 How each relay is treating this device: taking what it sends, out of reach, or refusing it (a rate
 limit, a ban, a relay that only takes paying users), in the relay's own words.
-->
<template>
  <ul class="flex flex-col gap-1.5">
    <li v-for="relay in app.nostr.status.value" :key="relay.url" class="flex min-w-0 items-baseline gap-2 text-sm">
      <span :class="cn('size-2 shrink-0 translate-y-[-1px] rounded-full', states[relay.state].dot)" />
      <span class="shrink-0 font-mono text-xs">{{ host(relay.url) }}</span>
      <span :class="cn('min-w-0 truncate text-xs', relay.state === 'blocking' ? 'text-destructive' : 'text-muted-foreground')" :title="relay.reason">
        {{ states[relay.state].label }}<template v-if="relay.reason && relay.state !== 'ok'">: {{ relay.reason }}</template>
      </span>
    </li>
  </ul>
</template>

<script setup lang="ts">
import type { RelayState } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'

const app = useAppService()

const states: Record<RelayState, { label: string; dot: string }> = {
  connecting: { label: 'Connecting', dot: 'bg-status-idle' },
  ok: { label: 'Working', dot: 'bg-status-running' },
  unreachable: { label: 'Can’t reach it', dot: 'bg-status-attention' },
  blocking: { label: 'Refusing this device', dot: 'bg-status-error' },
}

const host = (url: string) => url.replace(/^wss?:\/\//, '').replace(/\/$/, '')
</script>
