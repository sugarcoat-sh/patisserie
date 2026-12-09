<!--
 Desktop app only: the local environments (servers) running on this computer, and the environment
 they run on, which the app installs and updates by itself. Each one's state, how its threads run,
 its workspace, the agents it offers, and start/stop, logs and remove. They join the account by themselves (see the
 Desktop service), so they also show under Servers once adopted.
-->
<template>
  <SettingsSection v-if="desktop.available" title="This computer" :icon="RiComputerLine">
    <p v-if="!app.identity.signedIn.value" class="px-4 py-3 text-sm text-muted-foreground">
      Sign in to run servers on this computer: they belong to your account.
    </p>
    <template v-else>
      <ul v-if="desktop.servers.value.length" class="divide-y">
        <li v-for="server in desktop.servers.value" :key="server.id" class="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <span :class="cn('size-2 shrink-0 rounded-full', statuses[server.status].dot)" />
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="flex items-center gap-2 truncate text-sm font-medium">
              {{ server.name }}
              <span class="rounded-full bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">{{ runtimeLabels[server.runtime] }}</span>
              <span class="truncate text-[10px] font-normal text-muted-foreground">{{ server.harnesses.map((harness) => harnessLabels[harness]).join(' · ') }}</span>
            </span>
            <button type="button" class="truncate text-left font-mono text-xs text-muted-foreground hover:text-foreground" :title="`Open ${server.workspace}`" @click="desktop.showInFolder(server.workspace)">
              {{ server.workspace }}
            </button>
            <span :class="cn('text-xs', server.status === 'error' ? 'text-destructive' : 'text-muted-foreground')">
              {{ describe(server) }}
            </span>
          </span>

          <div class="flex items-center gap-1">
            <Button
              v-if="server.status === 'running' || server.status === 'starting'"
              variant="ghost" size="sm" @click="run(() => desktop.stop(server.id))"
            >
              <RiStopLine /> Stop
            </Button>
            <Button v-else variant="ghost" size="sm" :disabled="server.status === 'stopping'" @click="run(() => desktop.start(server.id))">
              <RiPlayLine /> Start
            </Button>
            <Button variant="ghost" size="sm" :aria-expanded="choosingAgents === server.id" @click="choosingAgents = choosingAgents === server.id ? null : server.id">
              <RiRobot2Line /> Agents
            </Button>
            <Button variant="ghost" size="sm" @click="showLogs(server.id)">
              <RiFileTextLine /> Logs
            </Button>
            <template v-if="confirming === server.id">
              <Button variant="ghost" size="sm" @click="confirming = null">Cancel</Button>
              <Button variant="destructive" size="sm" @click="remove(server.id)">Remove</Button>
            </template>
            <Button v-else variant="ghost" size="sm" class="text-muted-foreground" @click="confirming = server.id">Remove</Button>
          </div>
          <div v-if="choosingAgents === server.id" class="flex w-full flex-col gap-2">
            <div class="flex flex-wrap gap-1.5">
              <Button
                v-for="harness in agentChoices" :key="harness"
                :variant="server.harnesses.includes(harness) ? 'secondary' : 'outline'" size="sm"
                :aria-pressed="server.harnesses.includes(harness)"
                :disabled="changingAgents || (server.harnesses.length === 1 && server.harnesses.includes(harness))"
                @click="toggleAgent(server, harness)"
              >
                <RiCheckLine v-if="server.harnesses.includes(harness)" /> {{ harnessLabels[harness] }}
              </Button>
            </div>
            <p class="text-xs text-muted-foreground">
              {{ changingAgents ? 'Changing its agents…' : 'Changing them restarts it, stopping what its threads are doing. One this computer doesn’t have yet downloads first.' }}
            </p>
          </div>
          <p v-if="confirming === server.id" class="w-full text-xs text-muted-foreground">
            Removing it stops it, deletes its threads’ containers and its data on this computer, and takes it out of your account.
          </p>
        </li>
      </ul>
      <p v-else class="px-4 py-3 text-sm text-muted-foreground">
        Run agents here: a server for your projects in containers, say, and another with the run of the whole machine.
      </p>
      <div class="flex items-center gap-2 px-4 py-3">
        <Button size="sm" @click="adding = true">
          <RiAddLine /> Add local environment
        </Button>
        <p v-if="error" class="text-xs text-destructive">{{ error }}</p>
      </div>

      <div v-if="environment && environment.status !== 'missing'" class="flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-4 py-3">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Local environment{{ environment.version ? ` ${environment.version}` : '' }}</span>
          <span :class="cn('text-xs', environment.error ? 'text-destructive' : 'text-muted-foreground')">{{ environmentText }}</span>
          <div v-if="environment.status === 'installing' && environment.progress !== undefined" class="mt-1 h-1 max-w-60 overflow-hidden rounded-full bg-muted">
            <div class="h-full rounded-full bg-brand transition-[width]" :style="{ width: `${environment.progress}%` }" />
          </div>
        </span>
        <Button v-if="environment.update && environment.status === 'ready'" size="sm" @click="run(() => desktop.updateEnvironment())">
          <RiRestartLine /> Update to {{ environment.update }}
        </Button>
        <Button v-else-if="environment.status === 'error'" variant="ghost" size="sm" @click="run(() => desktop.installEnvironment([]))">
          Try again
        </Button>
      </div>
      <div v-else-if="environment?.status === 'missing' && desktop.servers.value.length" class="flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-4 py-3">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">The local environment isn’t installed</span>
          <span class="text-xs text-muted-foreground">These servers run on it. It downloads once, with the agents they use.</span>
        </span>
        <Button size="sm" :disabled="Boolean(environment.unavailable)" @click="run(() => desktop.installEnvironment(neededHarnesses))">Install</Button>
      </div>
    </template>

    <div v-if="update" class="flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-4 py-3">
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="text-sm font-medium">Patisserie {{ update.current }}</span>
        <span :class="cn('text-xs', update.status === 'error' ? 'text-destructive' : 'text-muted-foreground')">{{ updateText }}</span>
      </span>
      <Button v-if="update.status === 'ready'" size="sm" @click="run(() => desktop.installUpdate())">
        <RiRestartLine /> Restart to update
      </Button>
      <Button
        v-else-if="update.status !== 'off'" variant="ghost" size="sm"
        :disabled="update.status === 'checking' || update.status === 'downloading'"
        @click="run(() => desktop.checkForUpdates())"
      >
        Check for updates
      </Button>
    </div>

    <AddLocalServerDialog v-model:open="adding" />

    <DialogRoot :open="logsFor !== null" @update:open="(value) => { if (!value) logsFor = null }">
      <DialogPortal>
        <DialogOverlay class="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]" />
        <DialogContent class="fixed top-[8vh] left-1/2 z-50 flex max-h-[84vh] w-[calc(100vw-2rem)] max-w-3xl -translate-x-1/2 flex-col overflow-hidden rounded-2xl border bg-popover shadow-2xl outline-none">
          <div class="flex items-center gap-2 border-b p-4">
            <DialogTitle class="flex-1 text-base font-semibold">{{ logsServer?.name }} · logs</DialogTitle>
            <DialogDescription class="sr-only">What the server has printed recently</DialogDescription>
            <CopyButton :text="logs" />
          </div>
          <pre ref="logsEl" class="min-h-0 flex-1 overflow-auto bg-muted/40 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap select-text">{{ logs || 'Nothing yet.' }}</pre>
        </DialogContent>
      </DialogPortal>
    </DialogRoot>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { RiAddLine, RiCheckLine, RiComputerLine, RiFileTextLine, RiPlayLine, RiRestartLine, RiRobot2Line, RiStopLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { HarnessId, LocalServer, LocalServerStatus, RuntimeId } from '@/services/desktop'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import AddLocalServerDialog from '@/components/settings/AddLocalServerDialog.vue'

const app = useAppService()
const desktop = app.desktop

const adding = ref(false)
const confirming = ref<string | null>(null)
const error = ref<string | null>(null)

const runtimeLabels: Record<RuntimeId, string> = { apple: 'Apple containers', docker: 'Docker', host: 'No container' }
const harnessLabels: Record<HarnessId, string> = { claude: 'Claude Code', codex: 'Codex', pi: 'pi', antigravity: 'Antigravity' }

const environment = desktop.environment
const environmentText = computed(() => {
  const state = environment.value
  if (!state) return ''
  if (state.status === 'installing') return `${state.step ?? 'Installing…'}${state.progress !== undefined ? ` · ${state.progress}%` : ''}`
  if (state.error) return state.status === 'ready' ? `Couldn’t update: ${state.error}` : state.error
  if (state.update) {
    const running = desktop.servers.value.some((server) => server.status === 'running')
    return `${state.update} is available.${running ? ' Updating restarts this computer’s servers and their threads.' : ''}`
  }
  return state.harnesses.length ? `With ${state.harnesses.map((harness) => harnessLabels[harness]).join(', ')}. Updates by itself when you say.` : 'Updates by itself when you say.'
})
/** What servers from before (set up in the Electron app) need: what they picked, else Claude */
const neededHarnesses = computed<HarnessId[]>(() => {
  const picked = new Set(desktop.servers.value.flatMap((server) => server.harnesses))
  return picked.size ? [...picked] : ['claude']
})

const statuses: Record<LocalServerStatus, { label: string; dot: string }> = {
  running: { label: 'Running', dot: 'bg-status-done' },
  starting: { label: 'Starting…', dot: 'bg-status-attention animate-status-pulse' },
  stopping: { label: 'Stopping…', dot: 'bg-status-attention animate-status-pulse' },
  stopped: { label: 'Stopped', dot: 'bg-status-idle' },
  error: { label: 'Stopped', dot: 'bg-status-error' },
}

const describe = (server: LocalServer) => {
  if (server.status === 'error') return server.error ?? 'Stopped unexpectedly'
  if (server.activity) return server.activity
  if (server.status === 'running') return server.adopted ? `Running · ${server.fingerprint}` : 'Running · joining your account…'
  return statuses[server.status].label
}

const update = desktop.appUpdate
const updateText = computed(() => {
  const state = update.value
  if (!state) return ''
  switch (state.status) {
    case 'off': return state.reason ?? 'Updates are off'
    case 'checking': return 'Checking for updates…'
    case 'downloading': return `Downloading ${state.version ?? 'an update'}${state.progress ? ` · ${state.progress}%` : '…'}`
    case 'ready': {
      const running = desktop.servers.value.some((server) => server.status === 'running')
      return `${state.version} is ready.${running ? ' Restarting stops this computer’s servers and their threads for a moment.' : ''}`
    }
    case 'error': return `Couldn’t update: ${state.error ?? 'unknown error'}`
    default: return state.checkedAt ? 'Up to date' : 'Checks for updates by itself'
  }
})

const run = async (action: () => Promise<unknown>) => {
  error.value = null
  try {
    await action()
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  }
}

/**
 * Changing the agents a server offers, after it's set up: the app downloads any it doesn't have yet,
 * then restarts the server with them. Antigravity only from an app that knows it (API 4 on)
 */
const choosingAgents = ref<string | null>(null)
const changingAgents = ref(false)
const agentChoices = computed<HarnessId[]>(() => ['claude', 'codex', 'pi', ...(desktop.knowsAntigravity ? ['antigravity' as const] : [])])
const toggleAgent = async (server: LocalServer, harness: HarnessId) => {
  const picked = server.harnesses.includes(harness) ? server.harnesses.filter((other) => other !== harness) : [...server.harnesses, harness]
  if (picked.length === 0) return
  changingAgents.value = true
  try {
    await run(() => desktop.update(server.id, { harnesses: agentChoices.value.filter((choice) => picked.includes(choice)) }))
  } finally {
    changingAgents.value = false
  }
}

const remove = (id: string) => {
  confirming.value = null
  return run(() => desktop.remove(id))
}

/** The logs dialog: refreshed while open, kept scrolled to the end */
const logsFor = ref<string | null>(null)
const logs = ref('')
const logsEl = ref<HTMLElement | null>(null)
const logsServer = computed(() => desktop.servers.value.find((server) => server.id === logsFor.value))
let refresh: ReturnType<typeof setInterval> | undefined

const loadLogs = async () => {
  if (!logsFor.value) return
  const el = logsEl.value
  const atEnd = !el || el.scrollTop + el.clientHeight >= el.scrollHeight - 24
  logs.value = await desktop.logs(logsFor.value)
  if (atEnd) await nextTick(() => logsEl.value?.scrollTo({ top: logsEl.value.scrollHeight }))
}

const showLogs = (id: string) => {
  logsFor.value = id
  logs.value = ''
}

watch(logsFor, (id) => {
  clearInterval(refresh)
  if (!id) return
  void loadLogs()
  refresh = setInterval(() => void loadLogs(), 2_000)
})
onBeforeUnmount(() => clearInterval(refresh))
</script>
