<!--
 The versions of a server's agent CLIs (Claude Code, Codex), for one that keeps them up to date
 itself between releases (the `harness-updates` capability):
  - Each one's version, and the newer one that's out; "Update agents" installs them, "Check" looks again
  - "Update agents automatically", on unless turned off
 Threads pick a new version up when they next start (a thread container when it next wakes).
 Followed while shown, more often while something is under way.
-->
<template>
  <div v-if="updates && status" class="flex flex-wrap items-center gap-x-3 gap-y-1.5 pl-5 text-xs text-muted-foreground">
    <span class="flex min-w-0 flex-wrap items-center gap-x-1.5">
      <span>Agents</span>
      <template v-for="harness in status.harnesses" :key="harness.harness">
        <span aria-hidden="true">·</span>
        <span :title="harness.unmanaged" :class="cn(harness.available && 'text-foreground')">{{ describe(harness) }}</span>
      </template>
      <span aria-hidden="true">·</span>
      <span :class="cn(status.state === 'failed' && 'text-destructive')">{{ summary }}</span>
    </span>

    <Button
      v-if="available && !busy"
      size="sm" class="h-7" :disabled="acting"
      @click="act('harness.updates.apply')"
    >
      <RiDownloadLine /> Update agents
    </Button>
    <Button
      v-else-if="!busy" variant="ghost" size="sm" class="h-7" :disabled="acting"
      @click="act('harness.updates.check')"
    >
      Check for updates
    </Button>
    <label class="ml-auto flex items-center gap-1.5" title="Install new versions of Claude Code and Codex as they come out. Threads pick them up when they next start">
      <input type="checkbox" class="accent-brand" :checked="status.auto" :disabled="acting" @change="configure(($event.target as HTMLInputElement).checked)">
      Update agents automatically
    </label>
    <p v-if="error" class="w-full text-destructive">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { RiDownloadLine } from '@remixicon/vue'
import type { HarnessUpdateStatus, HarnessVersion } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import { HARNESS_NAMES } from '@/services/composer'
import type { Server } from '@/services/servers'

import { Button } from '@/components/ui/button'

const props = defineProps<{
  server: Server
}>()

const app = useAppService()
const status = ref<HarnessUpdateStatus | null>(null)
const acting = ref(false)
const error = ref('')

const updates = computed(() => props.server.state === 'connected' && Boolean(props.server.info?.capabilities.includes('harness-updates')))
const busy = computed(() => status.value?.state === 'checking' || status.value?.state === 'installing')
const available = computed(() => status.value?.harnesses.some((harness) => harness.available) ?? false)

const describe = (harness: HarnessVersion) => {
  const name = HARNESS_NAMES[harness.harness] ?? harness.harness
  if (harness.unmanaged) return `${name}: this machine’s own`
  if (!harness.current) return `${name} isn’t installed yet`
  return harness.available ? `${name} ${harness.current} → ${harness.latest}` : `${name} ${harness.current}`
}

const summary = computed(() => {
  const current = status.value
  if (!current) return ''
  switch (current.state) {
    case 'checking': return 'Checking for new versions…'
    case 'installing': return 'Installing the new versions…'
    case 'failed': return current.error ?? 'Couldn’t update them'
  }
  if (available.value) return 'New versions are out'
  return current.checkedAt ? `Up to date · checked ${since(current.checkedAt)}` : 'Not checked yet'
})

const since = (at: number) => {
  const minutes = Math.round((Date.now() - at) / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  return hours < 24 ? `${hours}h ago` : `${Math.round(hours / 24)}d ago`
}

const rpc = () => app.connections.rpc(props.server.id)

async function refresh(): Promise<void> {
  if (!updates.value) return
  try {
    status.value = await (await rpc()).call('harness.updates.status')
  } catch {
    // Restarting, most likely: it's back in a moment
  }
}

async function act(method: 'harness.updates.apply' | 'harness.updates.check'): Promise<void> {
  acting.value = true
  error.value = ''
  try {
    status.value = await (await rpc()).call(method)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure)
  } finally {
    acting.value = false
  }
}

async function configure(auto: boolean): Promise<void> {
  acting.value = true
  error.value = ''
  try {
    status.value = await (await rpc()).call('harness.updates.configure', { auto })
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure)
  } finally {
    acting.value = false
  }
}

// Followed while shown: every couple of seconds while something is under way, else now and then
let timer: ReturnType<typeof setTimeout> | undefined
const follow = async () => {
  clearTimeout(timer)
  await refresh()
  timer = setTimeout(follow, busy.value ? 2_000 : 60_000)
}
watch(() => [updates.value, props.server.info?.version], () => void follow(), { immediate: true })
watch(busy, (value) => {
  if (value) void follow()
})
onBeforeUnmount(() => clearTimeout(timer))
</script>
