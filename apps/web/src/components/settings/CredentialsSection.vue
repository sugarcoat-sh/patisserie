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
        no-servers="Connect a server to sign in with your Google AI subscription, or add a GEMINI_API_KEY below."
      />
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

import SettingsSection from '@/components/settings/SettingsSection.vue'
import HarnessSignIn from '@/components/settings/HarnessSignIn.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const vault = useAppService().vault

type Row = { name: string; value: string; revealed: boolean }
const toRows = (env: Record<string, string>): Row[] => Object.entries(env).map(([name, value]) => ({ name, value, revealed: false }))
const toEnv = (rows: Row[]) => Object.fromEntries(rows.filter((row) => row.name.trim()).map((row) => [row.name.trim(), row.value]))

const rows = ref<Row[]>(toRows(vault.env.value))
// Another device saved: show what it saved
watch(vault.env, (env) => (rows.value = toRows(env)))

const changed = computed(() => JSON.stringify(toEnv(rows.value)) !== JSON.stringify(vault.env.value))
const busy = ref(false)
const error = ref('')

const message = (e: unknown, fallback: string) => (e instanceof Error ? e.message : fallback)

const save = async () => {
  busy.value = true
  error.value = ''
  try {
    await vault.save(toEnv(rows.value))
  } catch (e) {
    error.value = message(e, 'Couldn’t save.')
  } finally {
    busy.value = false
  }
}
</script>
