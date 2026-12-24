<!--
 Whether a server lints what its threads write (the `lint` capability), as each turn ends:
  - Off; Report, which shows what was found under the reply; or Agent fixes, which also asks the agent to, once
  - Which rules it uses: the ones it comes with, and the user's own, from a folder on that server
 Each server has its own setting and rules.
-->
<template>
  <div v-if="lints && status" class="space-y-2 border-t py-3 text-xs text-muted-foreground">
    <p class="text-sm font-medium text-foreground">Linting</p>
    <SegmentedControl :model-value="status.mode" label="Linting" :options="modes" class="sm:w-80" @update:model-value="configure" />
    <p>{{ explanation }}</p>
    <p v-if="status.mode !== 'off'" class="wrap-anywhere">
      {{ rules }} Add your own as ast-grep YAML files in <code class="font-mono select-all">{{ status.folder }}</code> on this server.
    </p>
    <p v-if="error" class="text-destructive">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { LintMode, LintStatus } from '@patisserie/core'

import { useAppService } from '@/services/app'
import type { Server } from '@/services/servers'

import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'

const props = defineProps<{
  server: Server
}>()

const app = useAppService()
const status = ref<LintStatus | null>(null)
const error = ref('')

const modes: { value: LintMode, label: string }[] = [
  { value: 'off', label: 'Off' },
  { value: 'report', label: 'Report' },
  { value: 'fix', label: 'Agent fixes' },
]

const lints = computed(() => props.server.state === 'connected' && Boolean(props.server.info?.capabilities.includes('lint')))

const explanation = computed(() => ({
  off: 'What agents write on this server isn’t checked.',
  report: 'When a turn ends, the lines it added are checked, and what’s found is shown under the reply. Only in git repositories.',
  fix: 'When a turn ends, the lines it added are checked, and the agent is asked once to fix what’s found. Only in git repositories.',
})[status.value?.mode ?? 'off'])

const rules = computed(() => {
  const { starter = [], own = [] } = status.value ?? {}
  return `${starter.length} built-in rule${starter.length === 1 ? '' : 's'}${own.length ? ` and ${own.length} rule file${own.length === 1 ? '' : 's'} of your own` : ''}.`
})

const rpc = () => app.connections.rpc(props.server.id)

async function refresh(): Promise<void> {
  if (!lints.value) return
  try {
    status.value = await (await rpc()).call('lint.status')
  } catch {
    // Restarting, most likely: asked again when it's back
  }
}

async function configure(mode: LintMode): Promise<void> {
  if (!status.value || mode === status.value.mode) return
  const before = status.value
  error.value = ''
  // Shown at once, and put back if the server won't have it
  status.value = { ...before, mode }
  try {
    status.value = await (await rpc()).call('lint.configure', { mode })
  } catch (failure) {
    status.value = before
    error.value = failure instanceof Error ? failure.message : String(failure)
  }
}

watch(() => [lints.value, props.server.info?.version], () => void refresh(), { immediate: true })
</script>
