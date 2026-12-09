<!--
 Run a server on another computer, for this account. Two ways, as tabs:
  - Docker: the published orchestrator image (.github/workflows/images.yml), as a `docker run`
    command or a Compose service. Each thread runs in its own container, seeing only its folder
  - Install script: public/install.sh (published at the site's root) installs the environment the
    desktop app uses and, on Linux, a systemd user service. Threads run as that computer's user
 Either way the server then waits under Servers to be adopted.
-->
<template>
  <SettingsSection title="Run a server elsewhere" :icon="RiTerminalBoxLine">
    <p v-if="!account" class="px-4 py-3 text-sm text-muted-foreground">Sign in first: a server belongs to your account.</p>
    <template v-else>
      <div class="flex flex-col gap-4 p-4">
        <SegmentedControl v-model="method" label="How to run it" :options="methodOptions" class="sm:w-96" />
        <p class="text-sm text-muted-foreground">
          <template v-if="method === 'docker'">
            On any computer with Docker. Each thread runs in its own container that sees only its folder. The server controls that computer’s Docker to start them.
          </template>
          <template v-else>
            On a Linux machine (or a Mac), in a terminal. Threads run as that computer’s user, with its access. It installs just the agents you pick, runs as a service that starts with the computer, and updates when you run it again.
          </template>
        </p>

        <div class="grid gap-4 sm:grid-cols-2">
          <label class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Name</span>
            <Input v-model="name" :placeholder="method === 'docker' ? 'docker' : 'That computer’s name'" autocomplete="off" />
          </label>
          <label class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Folder</span>
            <Input v-model="folder" class="font-mono text-sm" :placeholder="method === 'docker' ? '~/code' : '~'" spellcheck="false" autocomplete="off" />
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
          <p v-if="!agents.length" class="text-xs text-destructive">Pick at least one agent.</p>
        </div>
      </div>

      <template v-if="method === 'docker'">
        <div class="flex flex-col gap-1.5 px-4 py-3">
          <span class="text-sm font-medium">With <span class="font-mono">docker run</span></span>
          <div class="flex items-start gap-2">
            <pre class="min-w-0 flex-1 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre">{{ dockerRun }}</pre>
            <CopyButton :text="dockerRun" variant="ghost" />
          </div>
        </div>
        <div class="flex flex-col gap-1.5 px-4 py-3">
          <span class="text-sm font-medium">Or as a Compose service <span class="font-normal text-muted-foreground">(compose.yaml, then <span class="font-mono">docker compose up -d</span>)</span></span>
          <div class="flex items-start gap-2">
            <pre class="min-w-0 flex-1 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre">{{ compose }}</pre>
            <CopyButton :text="compose" variant="ghost" />
          </div>
        </div>
        <p class="px-4 pb-3 text-xs text-muted-foreground">
          It prints a code: compare it with the one under Servers before you adopt (<span class="font-mono">docker logs patisserie</span>). To update: <span class="font-mono">docker pull {{ IMAGE }}</span>, then run it again.
        </p>
      </template>

      <template v-else>
        <div class="flex items-start gap-2 px-4 py-3">
          <pre class="min-w-0 flex-1 overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs leading-relaxed whitespace-pre">{{ script }}</pre>
          <CopyButton :text="script" variant="ghost" />
        </div>
        <p class="px-4 pb-3 text-xs text-muted-foreground">
          It prints a code: compare it with the one under Servers before you adopt. Logs: <span class="font-mono">journalctl --user -u patisserie</span>.
        </p>
      </template>
    </template>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiTerminalBoxLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { HarnessId } from '@/services/desktop'
import { composeService, dockerRunCommand, installCommand, type ServerOptions } from '@/lib/server-commands'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'
import { CopyButton } from '@/components/ui/copy-button'
import { Input } from '@/components/ui/input'

/** Where install.sh is published */
const SITE = (import.meta.env.VITE_SITE_URL ?? 'https://patisserie.sugarcoat.sh').replace(/\/+$/, '')
/** The published server image */
const IMAGE = import.meta.env.VITE_SERVER_IMAGE ?? 'ghcr.io/sugarcoat-sh/patisserie-orchestrator:latest'

const app = useAppService()
const account = computed(() => app.identity.account.value?.id ?? null)

const method = ref<'docker' | 'script'>('docker')
const name = ref('')
const folder = ref('')
const agents = ref<HarnessId[]>(['claude', 'codex'])

const methodOptions = [
  { value: 'docker' as const, label: 'Docker' },
  { value: 'script' as const, label: 'Install script' },
]
const agentOptions: { id: HarnessId, label: string }[] = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'Codex' },
  { id: 'pi', label: 'pi' },
  { id: 'antigravity', label: 'Antigravity' },
]

const options = computed<ServerOptions>(() => ({
  account: account.value ?? '',
  relays: app.settings.relays.value,
  name: name.value,
  folder: folder.value,
  agents: agents.value,
}))
const dockerRun = computed(() => dockerRunCommand(options.value, IMAGE))
const compose = computed(() => composeService(options.value, IMAGE))
const script = computed(() => installCommand(options.value, SITE))
</script>
