<!--
 Developer mode: Nostr as this device sees it.
  - The log: what went to and came from each relay, and when a relay's treatment of us changed.
  - On each relay: every record a relay holds for the account, and which relays have its newest
    copy, an older one, or none. Read on request: it's a query to every relay.
 Records are encrypted; what's shown is what a relay sees too (who signed it, what it's about).
-->
<template>
  <SettingsSection title="Nostr" :icon="RiBroadcastLine">
    <div class="flex flex-col gap-2 px-4 py-3">
      <div class="flex items-center gap-2">
        <p class="flex-1 text-sm font-medium">Log</p>
        <div class="flex gap-1">
          <Button v-for="option in filters" :key="option.id" size="sm" :variant="filter === option.id ? 'secondary' : 'ghost'" class="h-7 px-2 text-xs" @click="filter = option.id">
            {{ option.label }}
          </Button>
        </div>
      </div>
      <p class="text-xs text-muted-foreground">
        {{ sentCount }} sent ({{ formatBytes(sentBytes) }}) and {{ receivedCount }} received in the last {{ app.nostr.log.value.length }} entries. Signals start connections; records are the mesh.
      </p>
      <div class="max-h-80 overflow-auto rounded-md border font-mono text-[11px]">
        <table class="w-full">
          <tbody>
            <tr v-for="(entry, index) in shown" :key="index" class="border-b last:border-0 align-top">
              <td class="px-2 py-1 whitespace-nowrap text-muted-foreground">{{ time(entry.at) }}</td>
              <td class="px-1 py-1" :title="entry.direction">{{ arrows[entry.direction] }}</td>
              <td class="px-2 py-1 whitespace-nowrap">{{ host(entry.url) }}</td>
              <td class="w-full px-2 py-1 break-all">
                <span :class="entry.outcome === 'ok' ? '' : entry.outcome === 'blocked' ? 'text-destructive' : 'text-status-attention'">{{ entry.what }}</span>
                <span v-if="entry.detail" class="text-muted-foreground"> · {{ entry.detail }}</span>
              </td>
              <td class="px-2 py-1 text-right whitespace-nowrap text-muted-foreground">{{ entry.bytes ? formatBytes(entry.bytes) : '' }}</td>
            </tr>
            <tr v-if="shown.length === 0"><td class="px-2 py-3 text-muted-foreground">Nothing yet.</td></tr>
          </tbody>
        </table>
      </div>
    </div>

    <div class="flex flex-col gap-2 border-t px-4 py-3">
      <div class="flex items-center gap-2">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">On each relay</span>
          <span class="text-xs text-muted-foreground">
            <template v-if="contents">{{ contents.records.length }} records ({{ formatBytes(totalBytes) }}), read {{ time(contents.readAt) }}.</template>
            <template v-else>Every record each relay holds for your account.</template>
          </span>
        </span>
        <Button variant="outline" size="sm" :disabled="reading" @click="read">{{ reading ? 'Reading…' : contents ? 'Read again' : 'Read' }}</Button>
      </div>
      <p v-if="readError" class="text-xs text-destructive">{{ readError }}</p>
      <div v-if="contents" class="max-h-96 overflow-auto rounded-md border text-[11px]">
        <table class="w-full">
          <thead class="sticky top-0 bg-card">
            <tr class="border-b text-left text-muted-foreground">
              <th class="px-2 py-1 font-medium">Record</th>
              <th class="px-2 py-1 font-medium">Signed by</th>
              <th class="px-2 py-1 font-medium">When</th>
              <th v-for="url in contents.urls" :key="url" class="px-2 py-1 text-center font-mono font-normal" :title="url">{{ host(url).split('.').slice(-2, -1)[0] ?? host(url) }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="record in contents.records" :key="`${record.author}:${record.tag}`" class="border-b last:border-0" :title="record.tag">
              <td class="px-2 py-1">
                <span class="font-mono">{{ record.type }}</span>
                <span v-if="record.about" class="text-muted-foreground"> {{ record.about }}</span>
                <span v-if="record.expires" class="text-muted-foreground"> · until {{ date(record.expires * 1000) }}</span>
              </td>
              <td class="px-2 py-1 whitespace-nowrap">{{ record.author }}</td>
              <td class="px-2 py-1 whitespace-nowrap text-muted-foreground">{{ date(record.at * 1000) }}</td>
              <td v-for="(copy, index) in record.copies" :key="index" class="px-2 py-1 text-center" :title="copyTitles[copy]">
                <span :class="copyMarks[copy].class">{{ copyMarks[copy].mark }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiBroadcastLine } from '@remixicon/vue'
import type { RelayActivity } from '@patisserie/core'

import { Button } from '@/components/ui/button'
import { useAppService } from '@/services/app'
import type { HeldRecord, RelayContents } from '@/services/nostr'

import SettingsSection from './SettingsSection.vue'

const app = useAppService()

const filters = [
  { id: 'all', label: 'All' },
  { id: 'sent', label: 'Sent' },
  { id: 'problems', label: 'Problems' },
] as const
const filter = ref<(typeof filters)[number]['id']>('all')
const shown = computed(() => app.nostr.log.value.filter((entry) =>
  filter.value === 'all' || (filter.value === 'sent' ? entry.direction === 'sent' : entry.outcome !== 'ok')).slice(0, 300))

const sent = computed(() => app.nostr.log.value.filter((entry) => entry.direction === 'sent'))
const sentCount = computed(() => sent.value.length)
const sentBytes = computed(() => sent.value.reduce((total, entry) => total + (entry.bytes ?? 0), 0))
const receivedCount = computed(() => app.nostr.log.value.filter((entry) => entry.direction === 'received').length)

const arrows: Record<RelayActivity['direction'], string> = { sent: '↑', received: '↓', status: '•' }

const contents = ref<RelayContents | null>(null)
const reading = ref(false)
const readError = ref('')
const totalBytes = computed(() => contents.value?.records.reduce((total, record) => total + record.bytes, 0) ?? 0)
const read = async () => {
  reading.value = true
  readError.value = ''
  try {
    contents.value = await app.nostr.contents()
  } catch (error) {
    readError.value = (error as Error).message
  } finally {
    reading.value = false
  }
}

const copyMarks: Record<HeldRecord['copies'][number], { mark: string; class: string }> = {
  newest: { mark: '✓', class: 'text-status-running' },
  older: { mark: 'old', class: 'text-status-attention' },
  missing: { mark: '—', class: 'text-muted-foreground' },
}
const copyTitles: Record<HeldRecord['copies'][number], string> = {
  newest: 'Holds the newest copy',
  older: 'Holds an older copy',
  missing: 'Doesn’t hold it',
}

const host = (url: string) => url.replace(/^wss?:\/\//, '').replace(/\/$/, '')
const time = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const date = (at: number) => new Date(at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const formatBytes = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`)
</script>
