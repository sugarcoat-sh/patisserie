<!--
 Signing a harness in from the app, through one of your servers.
  - Claude Code: the server runs `claude setup-token`; you sign in at claude.ai and paste back the
    code it shows. The token goes in the vault, so every server and container uses it.
  - Codex: the server runs `codex login --device-auth`; you type the code shown here in at OpenAI.
    Codex keeps that sign-in on the server (and the thread containers it starts), so it's per server.
  - Antigravity: the server runs `agy acp --login`; you sign in at Google and paste back the code it
    shows. agy keeps that sign-in on the server, in the folder it shares with its thread containers
    (or the user's own, when threads run on the machine), so it's per server too. `unavailable` says
    why other servers can't (Credentials works it out).
-->
<template>
  <div class="flex flex-col gap-3 px-4 py-3">
    <div class="flex flex-wrap items-center gap-3">
      <div class="min-w-0 flex-1">
        <p class="text-sm font-medium">{{ title }}</p>
        <p class="text-sm text-muted-foreground">{{ status }}</p>
        <p v-if="unavailable" class="mt-1 text-xs text-muted-foreground">{{ unavailable }}</p>
      </div>
      <template v-if="!login">
        <select
          v-if="perServer && servers.length > 1"
          v-model="serverId"
          aria-label="Server to sign in on"
          class="h-8 rounded-md border bg-background px-2 text-sm"
        >
          <option v-for="server in servers" :key="server.id" :value="server.id">{{ server.name }}</option>
        </select>
        <Button variant="outline" size="sm" :disabled="!servers.length || busy" @click="start">
          {{ busy ? 'Starting…' : signedIn ? 'Sign in again' : 'Sign in' }}
        </Button>
      </template>
    </div>

    <!-- Device code (Codex): type it in at the link; this finishes by itself -->
    <template v-if="login?.userCode">
      <ol class="list-decimal space-y-2 pl-5 text-sm text-muted-foreground">
        <li>
          Open <a :href="login.url" target="_blank" rel="noopener noreferrer" class="font-medium text-foreground underline underline-offset-2">{{ host(login.url) }}</a>
          and sign in with your {{ account }} account.
        </li>
        <li class="space-y-1.5">
          <span>Enter this code:</span>
          <span class="flex items-center gap-2">
            <code class="rounded-md bg-muted px-2.5 py-1 font-mono text-base tracking-wider text-foreground">{{ login.userCode }}</code>
            <CopyButton :text="login.userCode" />
          </span>
        </li>
      </ol>
      <div class="flex items-center gap-3">
        <span class="flex-1 text-sm text-muted-foreground">Waiting for you to sign in…</span>
        <Button variant="ghost" size="sm" @click="cancel">Cancel</Button>
      </div>
    </template>

    <!-- Code to paste back (Claude Code) -->
    <template v-else-if="login">
      <ol class="list-decimal space-y-1 pl-5 text-sm text-muted-foreground">
        <li>
          Open <a :href="login.url" target="_blank" rel="noopener noreferrer" class="font-medium text-foreground underline underline-offset-2">{{ host(login.url) }}</a>
          and sign in with your {{ account }} account.
        </li>
        <li>Paste the code it shows you here.</li>
      </ol>
      <div class="flex flex-col gap-2 sm:flex-row">
        <Input v-model="code" class="flex-1 font-mono text-sm" placeholder="Code" aria-label="Sign-in code" @keydown.enter="finish" />
        <div class="flex gap-2">
          <Button size="sm" :disabled="!code.trim() || busy" @click="finish">{{ busy ? 'Signing in…' : 'Finish' }}</Button>
          <Button variant="ghost" size="sm" :disabled="busy" @click="cancel">Cancel</Button>
        </div>
      </div>
    </template>

    <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { HarnessId } from '@patisserie/core'

import { useAppService } from '@/services/app'
import type { PendingLogin } from '@/services/vault'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Input } from '@/components/ui/input'

const props = defineProps<{
  harness: HarnessId
  title: string
  /** Whose account: "Claude", "ChatGPT" */
  account: string
  /** Signed in per server (Codex) rather than for every server through the vault (Claude Code) */
  perServer?: boolean
  /** What to say when no connected server can sign it in */
  noServers?: string
  /** Why connected servers that can't sign it in can't, when they could be made to */
  unavailable?: string
}>()

const vault = useAppService().vault

const servers = computed(() => vault.loginServers(props.harness))
const serverId = ref('')
// Default to the first server not signed in yet
watch(servers, (list) => {
  if (list.some((server) => server.id === serverId.value)) return
  const signedInIds = new Set(vault.signedInOn(props.harness).map((server) => server.id))
  serverId.value = (list.find((server) => !signedInIds.has(server.id)) ?? list[0])?.id ?? ''
}, { immediate: true })

const signedInOn = computed(() => vault.signedInOn(props.harness))
const signedIn = computed(() => props.perServer
  ? signedInOn.value.some((server) => server.id === serverId.value)
  : Boolean(vault.env.value.CLAUDE_CODE_OAUTH_TOKEN || vault.env.value.ANTHROPIC_API_KEY))

const status = computed(() => {
  if (props.perServer) {
    const names = signedInOn.value.map((server) => server.name)
    if (names.length) return `Signed in on ${names.join(', ')}, and the containers it starts.`
    return servers.value.length ? `Sign in with your ${props.account} account, on one server at a time.` : props.noServers ?? 'Connect a server to sign in.'
  }
  if (signedIn.value) return 'Signed in. Your servers and their containers use this account.'
  return servers.value.length ? `Sign in with your ${props.account} account.` : 'Connect a server to sign in.'
})

const login = ref<PendingLogin | null>(null)
const code = ref('')
const busy = ref(false)
const error = ref('')

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)
const host = (url: string) => new URL(url).host

const start = async () => {
  busy.value = true
  error.value = ''
  try {
    login.value = await vault.startLogin(props.harness, props.perServer ? serverId.value : undefined)
  } catch (e) {
    error.value = message(e, 'Couldn’t start signing in.')
  } finally {
    busy.value = false
  }
  // A device code: the server answers once the user has signed in
  if (login.value?.userCode) void waitForDevice(login.value)
}

const waitForDevice = async (pending: PendingLogin) => {
  try {
    await vault.finishLogin(pending)
  } catch (e) {
    if (login.value === pending) error.value = message(e, 'Couldn’t sign in.')
  } finally {
    if (login.value === pending) login.value = null
  }
}

const finish = async () => {
  if (!login.value || !code.value.trim() || busy.value) return
  busy.value = true
  error.value = ''
  try {
    await vault.finishLogin(login.value, code.value)
  } catch (e) {
    error.value = message(e, 'Couldn’t sign in.')
  } finally {
    // One go per code: success or not, the next attempt starts afresh
    login.value = null
    code.value = ''
    busy.value = false
  }
}

const cancel = () => {
  if (login.value) vault.cancelLogin(login.value)
  login.value = null
  code.value = ''
  error.value = ''
}
</script>
