<!--
 The credential vault: environment variables harnesses run with (subscription tokens, API keys).
 Every admin device can read and edit them; saving pushes them to your servers, which hand them to
 the containers they start. Values are hidden until edited. Agents can read these (they're in their
 environment): what an agent should use without seeing goes in Secrets.

 Claude Code, Codex and Antigravity can be signed in from here, through a server (see HarnessSignIn).
-->
<template>
  <SettingsSection title="Credentials" :icon="RiKey2Line">
    <div class="divide-y border-b">
      <HarnessSignIn harness="claude" title="Claude Code" account="Claude" />
      <HarnessSignIn harness="codex" title="Codex" account="ChatGPT" per-server />
      <HarnessSignIn
        harness="antigravity"
        title="Antigravity"
        account="Google"
        per-server
        :no-servers="antigravityServers ? 'None of your servers can sign it in yet. Or add a GEMINI_API_KEY below.' : 'Connect a server to sign in with your Google AI subscription, or add a GEMINI_API_KEY below.'"
        :unavailable="antigravityUnavailable"
      />
    </div>
    <div class="space-y-2 border-b px-4 py-3 text-sm">
      <label for="title-model" class="font-medium">Thread title model</label>
      <select id="title-model" v-model="titleModel" class="block w-full rounded-md border bg-background p-2">
        <option value="">Automatic (Codex · Luna, then Terra, then Sol)</option>
        <option v-for="model in titleModels" :key="model" :value="model">{{ model.replace('/', ' · ') }}</option>
        <option value="off">Off</option>
      </select>
      <p class="text-muted-foreground">
        For new Codex threads, the selected agent receives the opening prompt in a separate request
        if the first turn finishes successfully without a title.
        If the selected model is unavailable, the original title stays.
      </p>
      <label v-if="titleModel !== 'off'" class="flex items-start gap-2">
        <input v-model="titleAll" type="checkbox" class="mt-1" />
        Also send opening prompts from non-Codex threads to the selected agent when they have no title.
      </label>
    </div>
    <ul v-if="rows.length" class="divide-y">
      <li v-for="(row, index) in rows" :key="index" class="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center">
        <Input v-model="row.name" class="font-mono text-sm sm:w-64" placeholder="NAME" aria-label="Variable name" />
        <Input
          v-model="row.value"
          class="flex-1 font-mono text-sm"
          :type="row.revealed ? 'text' : 'password'"
          placeholder="value"
          aria-label="Value"
          @focus="row.revealed = true"
          @blur="row.revealed = false"
        />
        <Button variant="ghost" size="sm" class="self-end text-muted-foreground sm:self-auto" @click="rows.splice(index, 1)">Remove</Button>
      </li>
    </ul>
    <p v-else class="px-4 py-3 text-sm text-muted-foreground">
      None yet. Claude Code takes <span class="font-mono">CLAUDE_CODE_OAUTH_TOKEN</span> (from <span class="font-mono">claude setup-token</span>)
      or <span class="font-mono">ANTHROPIC_API_KEY</span>; Codex and pi take <span class="font-mono">OPENAI_API_KEY</span>;
      Antigravity takes <span class="font-mono">GEMINI_API_KEY</span> (from Google AI Studio).
    </p>
    <div class="flex flex-wrap items-center gap-2 px-4 py-3">
      <Button variant="outline" size="sm" @click="rows.push({ name: '', value: '', revealed: true })">
        <RiAddLine />
        Add
      </Button>
      <Button size="sm" :disabled="!changed || busy" @click="save">{{ busy ? 'Saving…' : 'Save and push to servers' }}</Button>
      <span v-if="error" class="text-sm text-destructive">{{ error }}</span>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiAddLine, RiKey2Line } from '@remixicon/vue'

import { useAppService } from '@/services/app'
import type { Server } from '@/services/servers'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import HarnessSignIn from '@/components/settings/HarnessSignIn.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const app = useAppService()
const vault = app.vault

/**
 * Antigravity signs in on servers one at a time, and only those that run it and can share the
 * sign-in with their thread containers: which connected servers can't, and what would let them
 */
const connectedServers = computed(() => app.servers.servers.value.filter((server) => server.state === 'connected' && server.info && !server.bridge))
const antigravityServers = computed(() => connectedServers.value.length > 0)
const antigravityUnavailable = computed(() => {
  const names = (servers: { name: string }[]) => servers.length < 2
    ? servers[0]?.name ?? ''
    : `${servers.slice(0, -1).map((server) => server.name).join(', ')} and ${servers.at(-1)!.name}`
  const offering = (server: Server) => server.info!.harnesses.find((harness) => harness.id === 'antigravity')
  const local = app.desktop.local.value
  const without = connectedServers.value.filter((server) => !offering(server))
  const here = without.filter((server) => local.has(server.id))
  const elsewhere = without.filter((server) => !local.has(server.id))
  const stuck = connectedServers.value.filter((server) => offering(server) && !offering(server)!.canLogin)
  return [
    here.length ? `${names(here)} ${here.length === 1 ? 'doesn’t' : 'don’t'} run Antigravity: turn it on under This computer → Agents.` : '',
    elsewhere.length ? `${names(elsewhere)} ${elsewhere.length === 1 ? 'doesn’t' : 'don’t'} run Antigravity: add antigravity to MESHD_HARNESSES where ${elsewhere.length === 1 ? 'it’s' : 'they’re'} set up (on 0.1.46 or later).` : '',
    stuck.length ? `${names(stuck)} ${stuck.length === 1 ? 'runs' : 'run'} it but can’t share a sign-in with ${stuck.length === 1 ? 'its' : 'their'} thread containers: update to 0.1.46 or later.` : '',
  ].filter(Boolean).join(' ')
})

type Row = { name: string; value: string; revealed: boolean }
const toRows = (env: Record<string, string>): Row[] => Object.entries(env).map(([name, value]) => ({ name, value, revealed: false }))
const toEnv = (rows: Row[]) => Object.fromEntries(rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value]))

const rows = ref<Row[]>([])
const titleModel = ref('')
const titleAll = ref(false)
const titleModels = computed(() => {
  const ids = connectedServers.value.flatMap(server =>
    server.info!.harnesses.flatMap(agent => agent.models.map(model => `${agent.id}/${model.id}`)))
  if (titleModel.value && titleModel.value !== 'off') ids.push(titleModel.value)
  return [...new Set(ids)]
})

// Another device saved: show what it saved
watch(vault.env, ({ PATISSERIE_TITLE_MODEL, PATISSERIE_TITLE_ALL, ...env }) => {
  rows.value = toRows(env)
  titleModel.value = PATISSERIE_TITLE_MODEL ?? ''
  titleAll.value = PATISSERIE_TITLE_ALL === '1'
}, { immediate: true })

const settings = computed(() => ({
  ...toEnv(rows.value),
  ...(titleModel.value && { PATISSERIE_TITLE_MODEL: titleModel.value }),
  ...(titleAll.value && { PATISSERIE_TITLE_ALL: '1' }),
}))
const changed = computed(() => {
  const saved = vault.env.value
  return Object.keys(settings.value).length !== Object.keys(saved).length ||
    Object.entries(settings.value).some(([key, value]) => saved[key] !== value)
})
const busy = ref(false)
const error = ref('')

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

const save = async () => {
  busy.value = true
  error.value = ''
  try {
    await vault.save(settings.value)
  } catch (e) {
    error.value = message(e, 'Couldn’t save.')
  } finally {
    busy.value = false
  }
}
</script>
