<!--
 Run a server on another computer (a Linux box, a VPS, a Mac without the app): the command that
 installs one there for this account, with public/install.sh (published at the site's root). It
 installs the same environment the desktop app does, the agents picked, and on Linux a systemd
 user service; the server then waits under Servers to be adopted.
-->
<template>
  <SettingsSection title="Run a server elsewhere" :icon="RiTerminalBoxLine">
    <p v-if="!account" class="px-4 py-3 text-sm text-muted-foreground">Sign in first: a server belongs to your account.</p>
    <template v-else>
      <div class="flex flex-col gap-4 p-4">
        <p class="text-sm text-muted-foreground">
          On a Linux machine (or a Mac), in a terminal. It installs just the agents you pick, runs as a service that starts with the computer, and then shows under Servers to adopt. Run it again to update it.
        </p>

        <div class="grid gap-4 sm:grid-cols-2">
          <label class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Name</span>
            <Input v-model="name" placeholder="That computer’s name" autocomplete="off" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Folder</span>
            <Input v-model="folder" class="font-mono text-sm" placeholder="~" spellcheck="false" autocomplete="off" />
          </label>
        </div>

        <div class="flex flex-col gap-1.5">
          <span class="text-sm font-medium">Agents</span>
          <div class="flex flex-wrap gap-2">
            <label
              v-for="agent in agentOptions" :key="agent.id"
              :class="cn('flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm transition-colors', agents.includes(agent.id) ? 'border-brand bg-brand/5' : 'hover:bg-accent/50')"
            >
              <input v-model="agents" type="checkbox" class="accent-brand" :value="agent.id">
              {{ agent.label }}
            </label>
          </div>
        </div>

        <div class="flex flex-col gap-1.5">
          <span class="text-sm font-medium">Threads run</span>
          <SegmentedControl v-model="runtime" label="Threads run" :options="runtimeOptions" class="sm:w-96" />
          <span class="text-xs text-muted-foreground">{{ runtime === 'docker'
            ? 'Each thread in its own container, seeing only its folder. Needs Docker on that computer.'
            : 'As that computer’s user, with its access to everything they can reach.' }}</span>
        </div>
      </div>

      <div class="flex items-start gap-2 px-4 py-3">
        <pre class="min-w-0 flex-1 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre">{{ command }}</pre>
        <CopyButton :text="command" variant="ghost" :disabled="!agents.length" />
      </div>
      <p v-if="!agents.length" class="px-4 pb-3 text-xs text-destructive">Pick at least one agent.</p>
      <p v-else class="px-4 pb-3 text-xs text-muted-foreground">
        It prints a code: compare it with the one under Servers before you adopt. Logs: <span class="font-mono">journalctl --user -u patisserie</span>.
      </p>
    </template>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiTerminalBoxLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { HarnessId } from '@/services/desktop'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'
import { CopyButton } from '@/components/ui/copy-button'
import { Input } from '@/components/ui/input'

/** Where install.sh is published */
const SITE = (import.meta.env.VITE_SITE_URL ?? 'https://patisserie.sugarcoat.sh').replace(/\/+$/, '')

const app = useAppService()
const account = computed(() => app.identity.account.value?.id ?? null)

const name = ref('')
const folder = ref('')
const agents = ref<HarnessId[]>(['claude', 'codex'])
const runtime = ref<'docker' | 'host'>('docker')

const agentOptions: { id: HarnessId, label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'pi', label: 'pi' },
]
const runtimeOptions = [
  { value: 'docker' as const, label: 'In containers' },
  { value: 'host' as const, label: 'Directly' },
]

/** Quoted for sh: a leading ~ stays outside the quotes, so the shell expands it */
const quote = (value: string) => {
  const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`
  if (value === '~') return '~'
  if (value.startsWith('~/')) return `~/${quoted(value.slice(2))}`
  return /^[\w@%+=:,./-]+$/.test(value) ? value : quoted(value)
}

const command = computed(() => {
  const options = [
    `--account ${account.value}`,
    `--relays ${quote(app.settings.relays.value.join(','))}`,
    ...(name.value.trim() ? [`--name ${quote(name.value.trim())}`] : []),
    `--agents ${agents.value.join(',') || '…'}`,
    `--runtime ${runtime.value}`,
    ...(folder.value.trim() ? [`--folder ${quote(folder.value.trim())}`] : []),
  ]
  return `curl -fsSL ${SITE}/install.sh | sh -s -- \\\n  ${options.join(' \\\n  ')}`
})
</script>
