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

    <SettingsSection title="Servers" :icon="RiServerLine">
      <ul class="divide-y">
        <ServerRow
          v-for="server in app.servers.servers.value"
          :key="server.id"
          :server="server"
          :threads="threadCounts[server.id] ?? 0"
        />
      </ul>

      <template v-if="waiting.length">
        <p class="border-t px-4 pt-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Waiting to be adopted</p>
        <ul class="divide-y">
          <li v-for="advert in waiting" :key="advert.pubkey" class="flex flex-wrap items-center gap-3 px-4 py-3">
            <span class="flex min-w-0 flex-1 flex-col max-sm:basis-full">
              <span class="wrap-anywhere text-sm font-medium">{{ advert.name }}</span>
              <span class="text-xs text-muted-foreground">
                <template v-if="isBridge(advert.capabilities)">Bridge · </template>Code <span class="font-mono text-foreground">{{ advert.fingerprint }}</span> · check it matches the server’s logs
              </span>
            </span>
            <label v-if="advert.capabilities.includes('spawn')" class="flex min-h-11 flex-1 items-center gap-2 text-xs text-muted-foreground">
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
      <p v-else-if="!app.servers.servers.value.length" class="border-t px-4 py-3 text-xs text-muted-foreground">
        To add a server, run one on another computer (Run a server elsewhere, below). It appears here to adopt.
      </p>
    </SettingsSection>

    <ConnectionsSection />

    <RemoteServerSection />

    <DownloadSection />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiServerLine } from '@remixicon/vue'
import type { SeenAdvert } from '@patisserie/core'

import { useAppService } from '@/services/app'
import { isBridge } from '@/services/servers'
import { waitingToAdopt } from '@/components/settings/adoption'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import ServerRow from '@/components/settings/ServerRow.vue'
import ConnectionsSection from '@/components/settings/ConnectionsSection.vue'
import ThisComputerSection from '@/components/settings/ThisComputerSection.vue'
import DownloadSection from '@/components/settings/DownloadSection.vue'
import RemoteServerSection from '@/components/settings/RemoteServerSection.vue'
import { Button } from '@/components/ui/button'

const app = useAppService()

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

const threadCounts = computed(() => {
  const counts: Record<string, number> = {}
  for (const thread of app.threads.sortedThreads.value) counts[thread.serverId] = (counts[thread.serverId] ?? 0) + 1
  return counts
})
</script>
