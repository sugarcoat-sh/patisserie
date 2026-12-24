<template>
  <li class="wrap-anywhere">
    <button
      type="button"
      class="flex w-full items-center gap-3 rounded-xl px-4 py-3 text-left hover:bg-muted/50"
      :aria-expanded="expanded"
      @click="expanded = !expanded; confirming = false"
    >
      <span :class="cn('size-2 shrink-0 rounded-full', serverStates[server.state].dot)" />
      <span class="flex min-w-0 flex-1 flex-col gap-0.5">
        <span class="text-sm font-medium">{{ server.name }}</span>
        <span class="text-xs text-muted-foreground">
          {{ serverStates[server.state].label }}<template v-if="server.state === 'connected' && server.relayedVia">
            <span title="Another server carries this encrypted connection"> via {{ server.relayedVia.map((relay) => relay.name).join(' → ') }}</span>
          </template> · <template v-if="server.bridge">
            <span title="Carries encrypted connections between devices and servers">Bridge</span>
          </template><template v-else>{{ threads }} thread{{ threads === 1 ? '' : 's' }}</template>
          <template v-if="server.info"> · v{{ server.info.version }}</template>
        </span>
        <span v-if="notice" class="text-xs font-medium text-brand">{{ notice }}</span>
      </span>
      <RiArrowDownSLine size="18" class="shrink-0 text-muted-foreground transition-transform duration-300 ease-smooth motion-reduce:transition-none" :class="{ 'rotate-180': expanded }" />
    </button>
    <div
      :class="cn(
        'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
        expanded ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
      )"
      :inert="!expanded"
    >
      <div class="min-h-0 overflow-hidden">
        <div class="px-4 pb-3">
          <ServerUpdates ref="updates" :server="server" />
          <AgentUpdates ref="agents" :server="server" />
          <ServerLinting :server="server" />
          <div class="flex flex-wrap items-center justify-between gap-2 border-t pt-2">
            <label v-if="server.capabilities.includes('spawn')" class="flex min-h-11 items-center gap-2 text-sm" title="Run each new thread in its own container">
              <input
                type="checkbox"
                class="size-4 accent-brand"
                :checked="app.mesh.view.value?.spawners.has(server.id)"
                @change="(event) => app.mesh.setSpawnGrant(server.id, (event.target as HTMLInputElement).checked)"
              >
              Thread containers
            </label>
            <div v-if="confirming" class="flex items-center gap-2">
              <Button variant="ghost" @click="confirming = false">Cancel</Button>
              <Button variant="destructive" @click="confirming = false; app.mesh.remove(server.id)">Remove</Button>
            </div>
            <Button v-else variant="ghost" class="text-destructive" @click="confirming = true">Remove server</Button>
          </div>
        </div>
      </div>
    </div>
  </li>
</template>

<script setup lang="ts">
import { computed, ref, useTemplateRef } from 'vue'
import { RiArrowDownSLine } from '@remixicon/vue'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { ConnectionState, Server } from '@/services/servers'
import { Button } from '@/components/ui/button'
import ServerUpdates from './ServerUpdates.vue'
import AgentUpdates from './AgentUpdates.vue'
import ServerLinting from './ServerLinting.vue'

defineProps<{ server: Server, threads: number }>()

const app = useAppService()
const expanded = ref(false)
const confirming = ref(false)
const updates = useTemplateRef<InstanceType<typeof ServerUpdates>>('updates')
const agents = useTemplateRef<InstanceType<typeof AgentUpdates>>('agents')
const notice = computed(() => [updates.value?.notice, agents.value?.notice].filter(Boolean).join(' · '))

const serverStates: Record<ConnectionState, { label: string, dot: string }> = {
  connected: { label: 'Connected', dot: 'bg-status-done' },
  connecting: { label: 'Connecting…', dot: 'bg-status-attention animate-status-pulse' },
  offline: { label: 'Offline', dot: 'bg-status-error' },
}

</script>
