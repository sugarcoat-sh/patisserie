<!--
 Desktop app only: add a local environment, a server on this computer. A name, the folder it's
 scoped to, the agents it offers, and how its threads run: in containers (Apple's on macOS, else
 Docker) or straight on this computer. A way that isn't installed is shown greyed out, with how to
 install it. One button installs what's missing (the environment itself the first time, and the
 agents picked that aren't there yet), then starts it; the app downloads only what's picked.
-->
<template>
  <DialogRoot :open="open" @update:open="(value) => emit('update:open', value)">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
      <DialogContent
        class="fixed top-[8vh] left-1/2 z-50 flex max-h-[84vh] w-[calc(100vw-2rem)] max-w-lg -translate-x-1/2 flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
      >
        <div class="border-b p-4">
          <DialogTitle class="text-base font-semibold">Add a local environment</DialogTitle>
          <DialogDescription class="text-sm text-muted-foreground">
            Agents on this computer, working in a folder you choose. It runs while Patisserie is open (or in the
            {{ trayWord }}), and joins your account by itself.
          </DialogDescription>
        </div>

        <form class="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4" @submit.prevent="create">
          <label class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Name</span>
            <Input v-model="name" placeholder="e.g. Projects" autocomplete="off" />
          </label>

          <div class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Folder</span>
            <div class="flex gap-2">
              <Input v-model="workspace" class="font-mono text-sm" placeholder="/path/to/folder" spellcheck="false" autocomplete="off" />
              <Button type="button" variant="outline" @click="browse">
                <RiFolderOpenLine />
                Browse
              </Button>
            </div>
            <span class="text-xs text-muted-foreground">Threads start here, and its thread containers can only use folders inside it.</span>
          </div>

          <div class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Agents</span>
            <ul :class="cn('grid gap-2', harnessOptions.length > 3 ? 'sm:grid-cols-2' : 'sm:grid-cols-3')">
              <li v-for="harness in harnessOptions" :key="harness.id">
                <label
                  :class="cn(
                    'flex h-full cursor-pointer flex-col gap-0.5 rounded-xl border p-3 transition-colors',
                    harnesses.includes(harness.id) ? 'border-brand bg-brand/5' : 'hover:bg-accent/50',
                  )"
                >
                  <span class="flex items-center gap-2 text-sm font-medium">
                    <input v-model="harnesses" type="checkbox" class="accent-brand" :value="harness.id">
                    {{ harness.label }}
                  </span>
                  <span class="text-xs text-muted-foreground">{{ harness.description }}</span>
                  <span v-if="installedHarnesses.includes(harness.id)" class="mt-1 text-[10px] font-medium text-status-done">Installed</span>
                </label>
              </li>
            </ul>
            <span class="text-xs text-muted-foreground">Only the ones you pick are downloaded. You can add more later.</span>
          </div>

          <div class="flex flex-col gap-1.5">
            <span class="text-sm font-medium">Threads run</span>
            <p v-if="!runtimes" class="text-sm text-muted-foreground">Checking what this computer has…</p>
            <ul v-else class="flex flex-col gap-2">
              <li v-for="option in options" :key="option.id">
                <label
                  :class="cn(
                    'flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition-colors',
                    runtime === option.id ? 'border-brand bg-brand/5' : 'hover:bg-accent/50',
                    !option.status.available && 'cursor-not-allowed opacity-60',
                  )"
                >
                  <input
                    v-model="runtime"
                    type="radio"
                    name="runtime"
                    class="mt-1 accent-brand"
                    :value="option.id"
                    :disabled="!option.status.available"
                  >
                  <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span class="flex items-center gap-2 text-sm font-medium">
                      <component :is="option.icon" size="16" class="text-muted-foreground" />
                      {{ option.label }}
                      <span v-if="option.recommended && option.status.available" class="rounded-full bg-brand/10 px-1.5 py-0.5 text-[10px] font-medium text-brand">Recommended</span>
                    </span>
                    <span class="text-xs text-muted-foreground">{{ option.status.available ? option.description : option.status.reason }}</span>
                  </span>
                </label>
                <details v-if="!option.status.available && option.guide" class="group mt-1 ml-9 text-xs">
                  <summary class="cursor-pointer list-none text-brand hover:underline">
                    <RiArrowRightSLine size="14" class="inline transition-transform group-open:rotate-90" />
                    How to install it
                  </summary>
                  <ol class="mt-2 flex list-decimal flex-col gap-1.5 pl-5 text-muted-foreground">
                    <li v-for="(step, index) in option.guide" :key="index">
                      <template v-for="(part, partIndex) in step" :key="partIndex">
                        <code v-if="part.code" class="rounded bg-muted px-1 py-0.5 font-mono text-foreground select-all">{{ part.code }}</code>
                        <a v-else-if="part.href" :href="part.href" target="_blank" rel="noreferrer" class="text-brand underline-offset-2 hover:underline">{{ part.text }}</a>
                        <template v-else>{{ part.text }}</template>
                      </template>
                    </li>
                  </ol>
                  <Button type="button" variant="ghost" size="sm" class="mt-1 -ml-2" :disabled="checking" @click="detect">
                    <RiRefreshLine />
                    {{ checking ? 'Checking…' : 'Check again' }}
                  </Button>
                </details>
              </li>
            </ul>

            <div v-if="runtime === 'host'" class="mt-1 flex gap-2.5 rounded-xl border border-status-attention/40 bg-status-attention/10 p-3 text-xs">
              <RiErrorWarningLine size="16" class="mt-px shrink-0 text-status-attention" />
              <span>
                <strong class="font-medium">No sandbox.</strong>
                Agents on this server run as you: they can read and change any of your files, use your SSH keys and
                sign-ins, and reach your network. Use it for work you’d let them do unsupervised, and prefer approvals
                for anything else.
              </span>
            </div>
          </div>

          <div v-if="installing" class="flex flex-col gap-1.5 rounded-xl border p-3">
            <span class="text-sm font-medium">{{ environment?.step ?? 'Getting ready…' }}</span>
            <div class="h-1.5 overflow-hidden rounded-full bg-muted">
              <div
                :class="cn('h-full rounded-full bg-brand transition-[width]', environment?.progress === undefined && 'w-1/3 animate-pulse')"
                :style="environment?.progress !== undefined ? { width: `${environment.progress}%` } : undefined"
              />
            </div>
            <span class="text-xs text-muted-foreground">You can close this: it carries on, and the environment starts once it’s done.</span>
          </div>
          <p v-else-if="toInstall" class="text-xs text-muted-foreground">{{ toInstall }}</p>

          <p v-if="environment?.unavailable" class="text-sm text-destructive">{{ environment.unavailable }}</p>
          <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
        </form>

        <div class="flex justify-end gap-2 border-t p-3">
          <Button variant="ghost" @click="emit('update:open', false)">Cancel</Button>
          <Button :disabled="!canCreate || creating" @click="create">
            {{ creating ? (installing ? 'Installing…' : 'Starting…') : toInstall ? 'Install and start' : 'Create and start' }}
          </Button>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { computed, ref, watch, type Component } from 'vue'
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import {
  RiAppleLine, RiArrowRightSLine, RiComputerLine, RiErrorWarningLine, RiFolderOpenLine, RiRefreshLine, RiShipLine,
} from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { HarnessId, RuntimeId, RuntimeStatus } from '@/services/desktop'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const props = defineProps<{ open: boolean }>()
const emit = defineEmits<{ 'update:open': [open: boolean] }>()

const desktop = useAppService().desktop
const mac = computed(() => desktop.platform === 'darwin')
const trayWord = computed(() => (mac.value ? 'menu bar' : 'system tray'))

const environment = computed(() => desktop.environment.value)
const installedHarnesses = computed(() => (environment.value?.status === 'ready' || environment.value?.status === 'installing' ? environment.value.harnesses : []))
const installing = computed(() => creating.value && environment.value?.status === 'installing')

/** `ownInstaller`: the server installs it itself, with its maker's installer, the first time it's used */
type HarnessOption = { id: HarnessId; label: string; description: string; ownInstaller?: boolean }
const harnessOptions = computed<HarnessOption[]>(() => [
  { id: 'claude', label: 'Claude Code', description: 'Anthropic’s coding agent.' },
  { id: 'codex', label: 'Codex', description: 'OpenAI’s coding agent.' },
  { id: 'pi', label: 'pi', description: 'A small agent for any model.' },
  // A desktop app from before it refuses it
  ...(desktop.knowsAntigravity ? [{ id: 'antigravity' as const, label: 'Antigravity', description: 'Google’s coding agent, the Antigravity CLI.', ownInstaller: true }] : []),
])
const harnesses = ref<HarnessId[]>([])

/** What pressing the button will download first, if anything */
const toInstall = computed(() => {
  const missing = harnessOptions.value.filter((harness) => harnesses.value.includes(harness.id) && !installedHarnesses.value.includes(harness.id) && !harness.ownInstaller).map((harness) => harness.label)
  const base = environment.value?.status !== 'ready'
  if (!base && missing.length === 0) return ''
  const agents = missing.length ? missing.join(' and ') : ''
  if (base) return `Downloads the local environment (Node.js and Patisserie’s server)${agents ? ` and ${agents}` : ''}, once.`
  return `Downloads ${agents} first.`
})

const name = ref('')
const workspace = ref('')
const runtime = ref<RuntimeId>('host')
const runtimes = ref<RuntimeStatus[] | null>(null)
const checking = ref(false)
const creating = ref(false)
const error = ref<string | null>(null)

type GuideStep = { text?: string; code?: string; href?: string }[]

const guides: Record<'apple' | 'docker-mac' | 'docker-linux', GuideStep[]> = {
  apple: [
    [{ text: 'Needs macOS 26 or later on an Apple silicon Mac.' }],
    [{ text: 'Download the signed installer (container-…-installer-signed.pkg) from ' }, { text: 'Apple’s container releases', href: 'https://github.com/apple/container/releases' }, { text: ' and open it.' }],
    [{ text: 'In Terminal, run ' }, { code: 'container system start' }, { text: ' and let it install the default kernel.' }],
    [{ text: 'Come back here and check again.' }],
  ],
  'docker-mac': [
    [{ text: 'Install ' }, { text: 'Docker Desktop', href: 'https://www.docker.com/products/docker-desktop/' }, { text: ', or with Homebrew: ' }, { code: 'brew install --cask docker-desktop' }],
    [{ text: 'Open Docker once and wait until it says it’s running.' }],
    [{ text: 'Come back here and check again.' }],
  ],
  'docker-linux': [
    [{ text: 'Install Docker Engine: ' }, { code: 'curl -fsSL https://get.docker.com | sh' }, { text: ' (or see ' }, { text: 'the install guide', href: 'https://docs.docker.com/engine/install/' }, { text: ').' }],
    [{ text: 'Let your user use it without sudo: ' }, { code: 'sudo usermod -aG docker $USER' }, { text: ', then log out and back in.' }],
    [{ text: 'Check it runs: ' }, { code: 'docker run --rm hello-world' }],
    [{ text: 'Come back here and check again.' }],
  ],
}

type Option = { id: RuntimeId; label: string; description: string; icon: Component; recommended?: boolean; guide?: GuideStep[]; status: RuntimeStatus }

const options = computed<Option[]>(() => {
  const status = (id: RuntimeId): RuntimeStatus => runtimes.value?.find((entry) => entry.id === id) ?? { id, available: false }
  const list: Option[] = []
  if (mac.value) {
    list.push({ id: 'apple', label: 'Apple containers', icon: RiAppleLine, recommended: true, guide: guides.apple, status: status('apple'), description: 'Each thread in its own lightweight VM, seeing only its folder.' })
  }
  const appleUp = mac.value && status('apple').available
  list.push({ id: 'docker', label: 'Docker', icon: RiShipLine, recommended: !appleUp, guide: mac.value ? guides['docker-mac'] : guides['docker-linux'], status: status('docker'), description: 'Each thread in its own container, seeing only its folder.' })
  list.push({ id: 'host', label: 'On this computer (no container)', icon: RiComputerLine, status: status('host'), description: 'Threads run directly as you, with full access.' })
  return list
})

const detect = async () => {
  checking.value = true
  try {
    runtimes.value = await desktop.detectRuntimes()
  } catch {
    runtimes.value = [{ id: 'host', available: true }]
  } finally {
    checking.value = false
  }
  // Keep a working choice: the recommended one if it's there, else running on this computer
  const current = options.value.find((option) => option.id === runtime.value)
  if (!current?.status.available || runtime.value === 'host') {
    runtime.value = options.value.find((option) => option.recommended && option.status.available)?.id ?? 'host'
  }
}

watch(() => props.open, (open) => {
  if (!open) return
  error.value = null
  name.value = desktop.servers.value.length === 0 ? (desktop.state.value?.hostname ?? '') : ''
  workspace.value = desktop.state.value?.home ?? ''
  harnesses.value = installedHarnesses.value.length ? [...installedHarnesses.value] : ['claude']
  runtimes.value = null
  void detect()
}, { immediate: true })

const browse = async () => {
  const folder = await desktop.chooseFolder(workspace.value || undefined)
  if (folder) {
    workspace.value = folder
    if (!name.value.trim()) name.value = folder.split('/').filter(Boolean).at(-1) ?? ''
  }
}

const canCreate = computed(() => name.value.trim()
  && workspace.value.trim().startsWith('/')
  && harnesses.value.length > 0
  && !environment.value?.unavailable
  && options.value.find((option) => option.id === runtime.value)?.status.available)

const create = async () => {
  if (!canCreate.value || creating.value) return
  creating.value = true
  error.value = null
  try {
    await desktop.add({
      name: name.value.trim(),
      workspace: workspace.value.trim().replace(/(.)\/+$/, '$1'),
      runtime: runtime.value,
      harnesses: [...harnesses.value],
      autoStart: true,
    })
    emit('update:open', false)
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : String(cause)
  } finally {
    creating.value = false
  }
}
</script>
