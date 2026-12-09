<!--
 The vault's home files (see HomeFile in @patisserie/core): config put in each thread container's
 home folder before its harness starts, whatever the harness (Claude Code, Codex, pi, a homemade one).
 Only in containers: a server that runs threads on the machine itself never writes them, since its
 home folder is the user's own, so the list below says which servers apply them.
-->
<template>
  <SettingsSection title="Home files" :icon="RiFileSettingsLine">
    <p class="px-4 pt-3 text-sm text-muted-foreground">
      Files put in each thread container's home folder before the agent starts, in place of what's there, such as
      <span class="font-mono">~/.claude/settings.json</span> for Claude Code or <span class="font-mono">~/.codex/config.toml</span> for Codex.
      Only threads in containers get them: a server that runs threads on the machine itself uses that machine's own files.
      Agents can read these, so tokens belong in Secrets.
    </p>
    <ul v-if="rows.length" class="mt-2 divide-y border-t">
      <li v-for="(row, index) in rows" :key="index" class="flex flex-col gap-2 px-4 py-3">
        <div class="flex items-center gap-2">
          <Input
            v-model="row.path"
            class="flex-1 font-mono text-sm"
            placeholder="~/.claude/settings.json"
            aria-label="Path in the home folder"
            :aria-invalid="Boolean(row.path.trim()) && !homeFilePath(row.path.trim())"
          />
          <Button variant="ghost" size="sm" class="text-muted-foreground" @click="rows.splice(index, 1)">Remove</Button>
        </div>
        <p v-if="managed(row.path)" class="text-xs text-status-attention">
          {{ managed(row.path) }} writes this file itself (its sign-in or state): replacing it every time may undo that.
        </p>
        <textarea
          v-model="row.content"
          :rows="Math.min(14, Math.max(3, row.content.split('\n').length))"
          spellcheck="false"
          autocomplete="off"
          placeholder="The file's contents"
          aria-label="Contents"
          class="placeholder:text-muted-foreground dark:bg-input/30 border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full min-w-0 resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-[3px]"
        />
        <Input
          v-model="row.folders"
          class="font-mono text-xs"
          placeholder="Folders it's for, comma separated (e.g. /home/me/code/app). Empty: every thread"
          aria-label="Folders"
        />
      </li>
    </ul>
    <div class="flex flex-wrap items-center gap-2 px-4 py-3">
      <Button variant="outline" size="sm" @click="rows.push({ path: '', content: '', folders: '' })">
        <RiAddLine />
        Add
      </Button>
      <Button size="sm" :disabled="!changed || busy || Boolean(problem)" @click="save">{{ busy ? 'Saving…' : 'Save and push to servers' }}</Button>
      <span v-if="problem || error" class="text-sm text-destructive">{{ problem || error }}</span>
      <span v-else-if="large" class="text-sm text-status-attention">That's a lot for the vault: some relays may refuse it</span>
    </div>
    <ul v-if="servers.length" class="flex flex-col gap-1 border-t px-4 py-3 text-sm">
      <li v-for="server in servers" :key="server.id" class="flex items-baseline gap-2">
        <span class="font-medium">{{ server.name }}</span>
        <span class="text-muted-foreground">{{ server.status }}</span>
      </li>
    </ul>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiAddLine, RiFileSettingsLine } from '@remixicon/vue'
import { homeFilePath, type HomeFile } from '@patisserie/core'

import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'

const app = useAppService()
const vault = app.vault

type Row = { path: string; content: string; folders: string }
const toRows = (files: HomeFile[]): Row[] =>
  files.map((file) => ({ path: file.path, content: file.content, folders: (file.folders ?? []).join(', ') }))
const toFiles = (rows: Row[]): HomeFile[] => rows.filter((row) => row.path.trim()).map((row) => {
  const folders = row.folders.split(',').map((folder) => folder.trim()).filter(Boolean)
  return { path: row.path.trim(), content: row.content, ...(folders.length ? { folders } : {}) }
})

/** Files harnesses write themselves, which a copy from the vault would keep undoing */
const MANAGED: Record<string, string> = {
  '~/.claude.json': 'Claude Code',
  '~/.claude/.credentials.json': 'Claude Code',
  '~/.codex/auth.json': 'Codex',
  '~/.pi/agent/auth.json': 'pi',
  '~/.gemini/antigravity-cli/antigravity-oauth-token': 'Antigravity',
}
const managed = (path: string) => MANAGED[path.trim()]

const rows = ref<Row[]>(toRows(vault.files.value))
// Another device saved: show what's there now
watch(vault.files, (files) => (rows.value = toRows(files)))

const changed = computed(() => JSON.stringify(toFiles(rows.value)) !== JSON.stringify(vault.files.value))
const problem = computed(() => {
  const paths = rows.value.map((row) => row.path.trim()).filter(Boolean)
  const bad = paths.find((path) => !homeFilePath(path))
  if (bad) return `${bad} isn't a path in the home folder: start it with ~/, without . or ..`
  const twice = paths.find((path, index) => paths.indexOf(path) !== index)
  if (twice) return `${twice} is there twice`
  return ''
})
/** The vault is one Nostr event, and relays commonly refuse ones over 64–128 KB */
const large = computed(() => new TextEncoder().encode(JSON.stringify(toFiles(rows.value))).length > 48 * 1024)

/** Which servers put the files in their threads' home folders, and why the others don't */
const servers = computed(() => app.servers.workspaces.value.map((server) => {
  const info = server.info
  const status = !info ? 'not connected: it gets them when it next connects'
    : info.files === undefined ? 'needs an update to take files'
    : info.isolated ? 'writes them in its thread containers'
    : 'runs threads on the machine itself, so uses its own files there'
  return { id: server.id, name: server.name, status }
}))

const busy = ref(false)
const error = ref('')

const save = async () => {
  busy.value = true
  error.value = ''
  try {
    await vault.save(vault.env.value, vault.secrets.value, toFiles(rows.value))
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Couldn’t save.'
  } finally {
    busy.value = false
  }
}
</script>
