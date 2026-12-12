<!--
 A server's version, and (for one that updates itself: the orchestrator's image) its updates:
  - Up to date, or the release that's out; "Update now" installs it, "Check" looks again
  - While it updates: downloading, installing, waiting for its threads to finish, restarting
  - "Update automatically", on unless turned off
 Followed while shown (more often while something is under way); a server restarting onto its new
 release drops off for a moment and comes back on it.
-->
<template>
  <div v-if="server.info" class="flex flex-wrap items-center gap-x-3 gap-y-1 border-t py-3 text-xs text-muted-foreground">
    <span class="flex w-full flex-col gap-1">
      <span class="text-sm font-medium text-foreground">Server version {{ status?.current ?? server.info.version }}</span>
      <template v-if="updates">
        <span :class="cn(status?.state === 'failed' && 'text-destructive', status?.available && status.state === 'idle' && 'text-foreground')">{{ summary }}</span>
      </template>
    </span>

    <template v-if="updates && status">
      <Button
        v-if="status.available && status.state === 'idle' || status.state === 'failed' && status.available"
        size="sm" class="h-10 max-sm:w-full" :disabled="acting"
        @click="act('update.apply')"
      >
        <RiDownloadLine /> Update to {{ status.latest }}
      </Button>
      <Button
        v-else-if="!busy" variant="outline" size="sm" class="h-10 max-sm:w-full" :disabled="acting"
        @click="act('update.check')"
      >
        Check for updates
      </Button>
      <label class="flex min-h-11 items-center gap-2 sm:ml-auto" title="Install new releases as they come out, restarting once no thread on it is working">
        <input type="checkbox" class="size-4 accent-brand" :checked="status.auto" :disabled="acting" @change="configure(($event.target as HTMLInputElement).checked)">
        Update automatically
      </label>
    </template>
    <p v-if="error" class="w-full text-destructive">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { RiDownloadLine } from '@remixicon/vue'
import type { UpdateStatus } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { Server } from '@/services/servers'

import { Button } from '@/components/ui/button'

const props = defineProps<{
  server: Server
}>()

const app = useAppService()
const status = ref<UpdateStatus | null>(null)
const acting = ref(false)
const error = ref('')

/** It says so itself, now: its record in the mesh can be from before it could */
const updates = computed(() => props.server.state === 'connected' && Boolean(props.server.info?.capabilities.includes('update')))
const busy = computed(() => ['checking', 'downloading', 'installing', 'waiting', 'restarting'].includes(status.value?.state ?? ''))

const summary = computed(() => {
  const current = status.value
  if (!current) return 'Updates itself'
  switch (current.state) {
    case 'checking': return 'Checking for updates…'
    case 'downloading': return `Downloading ${current.latest ?? 'the update'}…`
    case 'installing': return `Installing ${current.latest ?? 'the update'}…`
    case 'waiting': return `${current.latest} is installed: restarting once its threads finish`
    case 'restarting': return `Restarting onto ${current.latest}…`
    case 'failed': return current.error ?? 'The update failed'
  }
  if (current.needsImage) return current.needsImage
  if (current.available) return `${current.latest} is out`
  return current.checkedAt ? `Up to date · checked ${since(current.checkedAt)}` : 'Up to date'
})

const notice = computed(() => {
  if (!updates.value || !status.value) return ''
  if (error.value || status.value.state === 'failed') return 'Server update failed'
  if (status.value.needsImage) return 'Server image required'
  if (busy.value && status.value.state !== 'checking') return summary.value
  return status.value.available ? 'Server update available' : ''
})
defineExpose({ notice })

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
    status.value = await (await rpc()).call('update.status')
  } catch {
    // Restarting, most likely: it's back in a moment
  }
}

async function act(method: 'update.apply' | 'update.check'): Promise<void> {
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
    status.value = await (await rpc()).call('update.configure', { auto })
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
