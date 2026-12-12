<!--
 Developer mode: relay records nothing uses any more. Each server looks at the records it signed
 (only an author can ask relays to delete them): mostly the node records, links and keys of thread
 containers that are gone. A preview first, then a deletion request to every relay, after which the
 server says what each relay still holds. Servers also do this by themselves once a day.
-->
<template>
  <SettingsSection title="Storage & cleanup" :icon="RiDeleteBin6Line">
    <p class="px-4 pt-3 text-xs text-muted-foreground">
      Records your servers signed that nothing uses any more: gone thread containers’ nodes, links and keys.
      Relays may ignore deletion requests (NIP-09). Each server keeps a copy of what it asked them to drop.
    </p>
    <ul class="flex flex-col">
      <li v-for="server in servers" :key="server.id" class="flex flex-col gap-2 border-b px-4 py-3 last:border-0">
        <div class="flex items-center gap-2">
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="text-sm font-medium">{{ server.name }}</span>
            <span class="text-xs text-muted-foreground">
              <template v-if="!supported(server)">Its version doesn’t clean up. Update it first.</template>
              <template v-else-if="results[server.id]">{{ summary(results[server.id]!) }}</template>
              <template v-else>Not looked at yet.</template>
            </span>
          </span>
          <template v-if="supported(server)">
            <Button variant="outline" size="sm" :disabled="busy[server.id] !== undefined" @click="run(server.id, true)">
              {{ busy[server.id] === 'preview' ? 'Looking…' : 'Preview' }}
            </Button>
            <Button
              v-if="reclaimable(server.id) > 0 && results[server.id]?.dryRun"
              variant="destructive" size="sm" :disabled="busy[server.id] !== undefined" @click="run(server.id, false)"
            >
              {{ busy[server.id] === 'clean' ? 'Deleting…' : `Delete ${reclaimable(server.id)}` }}
            </Button>
          </template>
        </div>
        <p v-if="errors[server.id]" class="text-xs text-destructive">{{ errors[server.id] }}</p>
        <template v-if="results[server.id]">
          <div v-if="results[server.id]!.records.length" class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
            <span v-for="[reason, group] in byReason(results[server.id]!)" :key="reason">
              {{ reasons[reason] }}: {{ group.count }} ({{ formatBytes(group.bytes) }})
            </span>
          </div>
          <p v-if="results[server.id]!.unread.length" class="text-xs text-status-attention">
            Couldn’t read everything on {{ results[server.id]!.unread.map(host).join(', ') }}: there may be more there.
          </p>
          <table v-if="results[server.id]!.relays?.length" class="w-full text-xs">
            <tbody>
              <tr v-for="relay in results[server.id]!.relays" :key="relay.url">
                <td class="py-0.5 pr-2 font-mono">{{ host(relay.url) }}</td>
                <td class="py-0.5 text-right" :class="relay.error ? 'text-destructive' : relay.remaining ? 'text-status-attention' : 'text-status-running'">
                  <template v-if="relay.error && !relay.requested">{{ relay.error }}</template>
                  <template v-else-if="relay.remaining">still holds {{ relay.remaining }}</template>
                  <template v-else>dropped them</template>
                </td>
              </tr>
            </tbody>
          </table>
          <p v-if="results[server.id]!.archive" class="text-xs break-all text-muted-foreground">Copies kept in {{ results[server.id]!.archive }}</p>
        </template>
      </li>
      <li v-if="servers.length === 0" class="px-4 py-3 text-sm text-muted-foreground">No servers yet.</li>
    </ul>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiDeleteBin6Line } from '@remixicon/vue'
import type { CleanupReason, NostrCleanup, Pubkey } from '@patisserie/core'

import { Button } from '@/components/ui/button'
import { useAppService } from '@/services/app'
import type { Server } from '@/services/servers'

import SettingsSection from './SettingsSection.vue'

const app = useAppService()

const servers = computed(() => app.servers.servers.value)
const results = ref<Record<Pubkey, NostrCleanup>>({})
const busy = ref<Record<Pubkey, 'preview' | 'clean'>>({})
const errors = ref<Record<Pubkey, string>>({})

const supported = (server: Server) => (server.info?.capabilities ?? server.capabilities).includes('nostr-cleanup')
const reclaimable = (server: Pubkey) => results.value[server]?.records.length ?? 0

const run = async (server: Pubkey, dryRun: boolean) => {
  busy.value[server] = dryRun ? 'preview' : 'clean'
  delete errors.value[server]
  try {
    results.value[server] = await app.nostr.cleanup(server, dryRun)
  } catch (error) {
    errors.value[server] = (error as Error).message
  } finally {
    delete busy.value[server]
  }
}

const reasons: Record<CleanupReason, string> = {
  'gone-node': 'Gone containers',
  'gone-link': 'Their links',
  'gone-key': 'Their keys',
  expired: 'Expired',
}

const byReason = (result: NostrCleanup) => {
  const groups = new Map<CleanupReason, { count: number; bytes: number }>()
  for (const record of result.records) {
    const group = groups.get(record.reason) ?? { count: 0, bytes: 0 }
    groups.set(record.reason, { count: group.count + 1, bytes: group.bytes + record.bytes })
  }
  return [...groups]
}

const summary = (result: NostrCleanup) => {
  const bytes = result.records.reduce((total, record) => total + record.bytes, 0)
  const kept = `${result.kept.records} in use (${formatBytes(result.kept.bytes)})`
  if (result.dryRun) return result.records.length ? `${result.records.length} unused (${formatBytes(bytes)}), ${kept}.` : `Nothing to delete. ${kept}.`
  if (!result.relays) return `Nothing to delete. ${kept}.`
  return `Asked to delete ${result.records.length} (${formatBytes(bytes)}). ${kept}.`
}

const host = (url: string) => url.replace(/^wss?:\/\//, '').replace(/\/$/, '')
const formatBytes = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`)
</script>
