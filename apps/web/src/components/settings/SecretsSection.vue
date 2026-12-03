<!--
 The vault's secrets (see Secret in @patisserie/core): what agents use without them being in their
 environment. Each is a file on the thread's node, read only in the command that needs it; an SSH
 private key is used by git too, so a deploy key lets threads clone and push. Limited to folders
 when given: only threads working in them get it.
-->
<template>
  <SettingsSection title="Secrets" :icon="RiShieldKeyholeLine">
    <p class="px-4 pt-3 text-sm text-muted-foreground">
      Agents get these as files and are told to use them only inside the command that needs them, so they
      stay out of the conversation. To let threads use GitHub, make an SSH key
      (<span class="font-mono">ssh-keygen -t ed25519 -f deploy_key -N ""</span>), add
      <span class="font-mono">deploy_key.pub</span> to GitHub, and paste <span class="font-mono">deploy_key</span> here:
      git uses it by itself. An agent that sets out to read one can, so give each only what it needs.
    </p>
    <ul v-if="rows.length" class="mt-2 divide-y border-t">
      <li v-for="(row, index) in rows" :key="index" class="flex flex-col gap-2 px-4 py-3">
        <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
          <Input
            v-model="row.name"
            class="font-mono text-sm sm:w-56"
            placeholder="NAME"
            aria-label="Secret name"
            :aria-invalid="Boolean(row.name.trim()) && !valid(row.name.trim())"
          />
          <Input v-model="row.description" class="flex-1 text-sm" placeholder="What it’s for (the agent is told)" aria-label="What it’s for" />
          <Button variant="ghost" size="sm" class="self-end text-muted-foreground sm:self-auto" @click="rows.splice(index, 1)">Remove</Button>
        </div>
        <SecretValue v-model="row.value" :start-revealed="!row.value" />
        <Input
          v-model="row.folders"
          class="font-mono text-xs"
          placeholder="Folders it’s for, comma separated (e.g. /home/me/code/app). Empty: every thread"
          aria-label="Folders"
        />
      </li>
    </ul>
    <div class="flex flex-wrap items-center gap-2 px-4 py-3">
      <Button variant="outline" size="sm" @click="rows.push({ name: '', value: '', description: '', folders: '' })">
        <RiAddLine />
        Add
      </Button>
      <Button size="sm" :disabled="!changed || busy || Boolean(problem)" @click="save">{{ busy ? 'Saving…' : 'Save and push to servers' }}</Button>
      <span v-if="problem || error" class="text-sm text-destructive">{{ problem || error }}</span>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiAddLine, RiShieldKeyholeLine } from '@remixicon/vue'
import { SECRET_NAME, type Secret } from '@patisserie/core'

import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import SecretValue from '@/components/settings/SecretValue.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const vault = useAppService().vault

type Row = { name: string; value: string; description: string; folders: string }
const toRows = (secrets: Secret[]): Row[] =>
  secrets.map((secret) => ({ name: secret.name, value: secret.value, description: secret.description ?? '', folders: (secret.folders ?? []).join(', ') }))
const toSecrets = (rows: Row[]): Secret[] => rows.filter((row) => row.name.trim()).map((row) => {
  const folders = row.folders.split(',').map((folder) => folder.trim()).filter(Boolean)
  const description = row.description.trim()
  return { name: row.name.trim(), value: row.value, ...(description ? { description } : {}), ...(folders.length ? { folders } : {}) }
})
const valid = (name: string) => SECRET_NAME.test(name)

const rows = ref<Row[]>(toRows(vault.secrets.value))
// Another device saved, or an agent's request was saved to the vault: show what's there now
watch(vault.secrets, (secrets) => (rows.value = toRows(secrets)))

const changed = computed(() => JSON.stringify(toSecrets(rows.value)) !== JSON.stringify(vault.secrets.value))
const problem = computed(() => {
  const names = rows.value.map((row) => row.name.trim()).filter(Boolean)
  const bad = names.find((name) => !valid(name))
  if (bad) return `${bad} can’t be a name: use letters, digits, _, . and -`
  const twice = names.find((name, index) => names.indexOf(name) !== index)
  if (twice) return `${twice} is there twice`
  return ''
})
const busy = ref(false)
const error = ref('')

const save = async () => {
  busy.value = true
  error.value = ''
  try {
    await vault.save(vault.env.value, toSecrets(rows.value))
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Couldn’t save.'
  } finally {
    busy.value = false
  }
}
</script>
