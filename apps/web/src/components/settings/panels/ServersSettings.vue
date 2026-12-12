<!--
 Settings → Servers
  - This computer: the desktop app's local servers (inside the app)
  - Desktop app: its downloads (in a browser)
  - Servers: adopted servers and their connection state, their versions and their agents' (with updates); adopt ones that are advertising, allow thread containers, or remove one
  - Connections, and running a server elsewhere
-->
<template>
  <div class="flex flex-col gap-8">
    <ThisComputerSection />

    <DownloadSection />

    <SettingsSection title="Servers" :icon="RiServerLine">
      <ul class="divide-y">
        <li v-for="server in app.servers.servers.value" :key="server.id" class="flex flex-col gap-2 px-4 py-3">
          <div class="flex items-center gap-3">
            <span :class="cn('size-2 shrink-0 rounded-full', serverStates[server.state].dot)" />
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="truncate text-sm font-medium">{{ server.name }}</span>
              <span class="text-xs text-muted-foreground">
                {{ serverStates[server.state].label }}<template v-if="server.state === 'connected' && server.relayedVia">
                  <span title="This device can’t connect to it directly, so another server passes the connection on. It can’t read it: it stays encrypted end to end"> via {{ server.relayedVia.map((relay) => relay.name).join(' → ') }}</span>
                </template> · <template v-if="server.bridge">
                  <span title="It runs no threads: it carries connections between your other servers and devices, which stay encrypted end to end">Bridge</span>
                </template><template v-else>{{ threadCounts[server.id] ?? 0 }} thread{{ threadCounts[server.id] === 1 ? '' : 's' }}</template>
              </span>
            </span>
            <label v-if="server.capabilities.includes('spawn')" class="flex items-center gap-1.5 text-xs text-muted-foreground" title="Run each new thread in its own container">
              <input
                type="checkbox"
                class="accent-brand"
                :checked="app.mesh.view.value?.spawners.has(server.id)"
                @change="(event) => app.mesh.setSpawnGrant(server.id, (event.target as HTMLInputElement).checked)"
              >
              Thread containers
            </label>
            <template v-if="confirming === server.id">
              <Button variant="ghost" size="sm" @click="confirming = null">Cancel</Button>
              <Button variant="destructive" size="sm" @click="removeServer(server.id)">Remove</Button>
            </template>
            <Button v-else variant="ghost" size="sm" class="text-muted-foreground" @click="confirming = server.id">Remove</Button>
          </div>
          <ServerUpdates :server="server" />
          <AgentUpdates :server="server" />
        </li>
      </ul>

      <template v-if="waiting.length">
        <p class="border-t px-4 pt-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Waiting to be adopted</p>
        <ul class="divide-y">
          <li v-for="advert in waiting" :key="advert.pubkey" class="flex flex-wrap items-center gap-3 px-4 py-3">
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="truncate text-sm font-medium">{{ advert.name }}</span>
              <span class="text-xs text-muted-foreground">
                <template v-if="isBridge(advert.capabilities)">Bridge · </template>Code <span class="font-mono text-foreground">{{ advert.fingerprint }}</span> · check it matches the server’s logs
              </span>
            </span>
            <label v-if="advert.capabilities.includes('spawn')" class="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input v-model="allowSpawn[advert.pubkey]" type="checkbox" class="accent-brand">
              Thread containers
            </label>
            <Button size="sm" :disabled="adopting === advert.pubkey" @click="adopt(advert)">
              {{ adopting === advert.pubkey ? 'Adopting…' : 'Adopt' }}
            </Button>
            <p v-if="adoptError[advert.pubkey]" class="basis-full text-xs text-destructive">
              Couldn’t adopt it: {{ adoptError[advert.pubkey] }}
            </p>
          </li>
        </ul>
      </template>
      <p v-else class="border-t px-4 py-3 text-xs text-muted-foreground">
        To add a server, run one on another computer (Run a server elsewhere, below). It appears here to adopt.
      </p>
    </SettingsSection>

    <ConnectionsSection />

    <RemoteServerSection />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiServerLine } from '@remixicon/vue'
import type { SeenAdvert } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import { isBridge, type ConnectionState } from '@/services/servers'
import { waitingToAdopt } from '@/components/settings/adoption'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import ServerUpdates from '@/components/settings/ServerUpdates.vue'
import AgentUpdates from '@/components/settings/AgentUpdates.vue'
import ConnectionsSection from '@/components/settings/ConnectionsSection.vue'
import ThisComputerSection from '@/components/settings/ThisComputerSection.vue'
import DownloadSection from '@/components/settings/DownloadSection.vue'
import RemoteServerSection from '@/components/settings/RemoteServerSection.vue'
import { Button } from '@/components/ui/button'

const app = useAppService()

/** Server id waiting for a second tap to confirm removing it */
const confirming = ref<string | null>(null)

const removeServer = async (serverId: string) => {
  confirming.value = null
  await app.mesh.remove(serverId)
}

const waiting = computed(() => waitingToAdopt(app))

/** Thread containers are allowed unless unticked */
const allowSpawn = ref<Record<string, boolean>>({})
const adopting = ref<string | null>(null)
const adoptError = ref<Record<string, string>>({})
const adopt = async (advert: SeenAdvert) => {
  adopting.value = advert.pubkey
  delete adoptError.value[advert.pubkey]
  try {
    await app.mesh.adopt(advert, { allowSpawn: allowSpawn.value[advert.pubkey] ?? true })
  } catch (error) {
    adoptError.value[advert.pubkey] = (error as Error).message
  } finally {
    adopting.value = null
  }
}

const serverStates: Record<ConnectionState, { label: string, dot: string }> = {
  connected: { label: 'Connected', dot: 'bg-status-done' },
  connecting: { label: 'Connecting…', dot: 'bg-status-attention animate-status-pulse' },
  offline: { label: 'Offline', dot: 'bg-status-error' },
}

const threadCounts = computed(() => {
  const counts: Record<string, number> = {}
  for (const thread of app.threads.sortedThreads.value) counts[thread.serverId] = (counts[thread.serverId] ?? 0) + 1
  return counts
})
</script>
