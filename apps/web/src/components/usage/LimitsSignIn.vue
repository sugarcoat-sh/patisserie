<!--
 Signing a server in just to read a harness's plan usage, from its "can't read" card.
  - The vault's Claude token (from `claude setup-token`) can run Claude but not read the plan's usage,
    so the server gets a sign-in of its own (`claude auth login`), kept on it and used for nothing else
  - Open the link, sign in at claude.ai, paste back the code; the card then shows the windows
  - One server is enough: servers on the same account share a card. Signing in more is fine too,
    each keeps its own
-->
<template>
  <div class="flex flex-col gap-3">
    <div v-if="!login" class="flex flex-wrap items-center gap-2">
      <select
        v-if="servers.length > 1"
        v-model="serverId"
        aria-label="Server to sign in on"
        class="h-8 rounded-md border bg-background px-2 text-sm"
      >
        <option v-for="server in servers" :key="server.id" :value="server.id">{{ server.name }}</option>
      </select>
      <Button variant="outline" size="sm" :disabled="!serverId || busy" @click="start">
        {{ busy ? 'Starting…' : servers.length > 1 ? 'Sign in to show usage' : `Sign in on ${servers[0]?.name ?? 'a server'}` }}
      </Button>
      <span class="text-xs text-muted-foreground">The server keeps this sign-in only to read usage; threads still use the vault’s.</span>
    </div>

    <template v-else>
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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { HarnessId } from '@patisserie/core'

import { useAppService } from '@/services/app'
import type { PendingLogin } from '@/services/vault'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const props = defineProps<{
  harness: HarnessId
  /** Whose account: "Claude" */
  account: string
}>()

const limits = useAppService().limits

const servers = computed(() => limits.signInServers(props.harness))
const serverId = ref('')
watch(servers, (list) => {
  if (!list.some((server) => server.id === serverId.value)) serverId.value = list[0]?.id ?? ''
}, { immediate: true })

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
    login.value = await limits.startSignIn(props.harness, serverId.value)
  } catch (e) {
    error.value = message(e, 'Couldn’t start signing in.')
  } finally {
    busy.value = false
  }
}

const finish = async () => {
  if (!login.value || !code.value.trim() || busy.value) return
  busy.value = true
  error.value = ''
  try {
    await limits.finishSignIn(login.value, code.value.trim())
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
  if (login.value) limits.cancelSignIn(login.value)
  login.value = null
  code.value = ''
  error.value = ''
}

// Leaving the page mid-way: the server stops waiting for the code
onBeforeUnmount(cancel)
</script>
