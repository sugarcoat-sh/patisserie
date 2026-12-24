<!--
 The vault's MCP servers (see McpServer in @patisserie/core): tools agents get as they start, on every
 server and in every thread, or only some. Edited together and saved at once, like secrets. One is
 usually added by pasting the config its own instructions give.
-->
<template>
  <SettingsSection title="MCP servers" :icon="RiPlugLine">
    <p class="px-4 pt-3 pb-3 text-sm text-muted-foreground">
      Tools for your agents, from the next message in each thread. They run where the thread does, so a command has to be there:
      thread containers have Node (<span class="font-mono">npx</span>), and anything else needs an image of your own.
      Keep tokens in Credentials → Secrets and name them here, as in <span class="font-mono" v-text="'${GITHUB_TOKEN}'" />.
      pi doesn’t take MCP servers.
    </p>
    <ul v-if="rows.length" class="divide-y">
      <li v-for="(row, index) in rows" :key="row.key" class="flex flex-col gap-2 px-4 py-3">
        <div class="flex items-center gap-2">
          <input v-model="row.enabled" type="checkbox" class="size-4 shrink-0 accent-brand" :aria-label="`Use ${row.name || 'this server'}`" title="Whether agents get it">
          <button type="button" class="flex min-w-0 flex-1 items-baseline gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring/50" :aria-expanded="row.open" @click="row.open = !row.open">
            <span :class="cn('shrink-0 text-sm font-medium', !row.enabled && 'text-muted-foreground')">{{ row.name || 'New server' }}</span>
            <span class="truncate font-mono text-xs text-muted-foreground">{{ row.type === 'stdio' ? row.command : row.url }}</span>
          </button>
          <Button variant="ghost" size="sm" class="text-muted-foreground" @click="row.open = !row.open">{{ row.open ? 'Close' : 'Edit' }}</Button>
          <Button variant="ghost" size="sm" class="text-muted-foreground" @click="rows.splice(index, 1)">Remove</Button>
        </div>
        <p v-for="hint in hints(row)" :key="hint" class="text-xs text-status-attention">{{ hint }}</p>
        <div v-if="row.open" class="flex flex-col gap-2">
          <div class="flex flex-col gap-2 sm:flex-row sm:items-center">
            <Input v-model="row.name" class="font-mono text-sm sm:w-56" placeholder="name" aria-label="Name" :aria-invalid="Boolean(row.name.trim()) && !MCP_SERVER_NAME.test(row.name.trim())" />
            <SegmentedControl v-model="row.type" class="sm:w-56" label="How it’s reached" :options="[{ value: 'stdio', label: 'Command' }, { value: 'http', label: 'Address' }]" />
          </div>
          <template v-if="row.type === 'stdio'">
            <Input v-model="row.command" class="font-mono text-sm" placeholder="npx -y @modelcontextprotocol/server-github" aria-label="Command" spellcheck="false" />
            <textarea v-model="row.env" :rows="lines(row.env)" :class="area" placeholder="GITHUB_TOKEN=${GITHUB_TOKEN}" aria-label="Its environment variables, one per line" spellcheck="false" autocomplete="off" />
          </template>
          <template v-else>
            <Input v-model="row.url" class="font-mono text-sm" placeholder="https://example.com/mcp" aria-label="Address" spellcheck="false" />
            <textarea v-model="row.headers" :rows="lines(row.headers)" :class="area" placeholder="Authorization: Bearer ${EXAMPLE_TOKEN}" aria-label="Headers, one per line" spellcheck="false" autocomplete="off" />
          </template>
          <AudienceFields v-model:folders="row.folders" v-model:harnesses="row.harnesses" :choices="MCP_HARNESSES" />
        </div>
      </li>
    </ul>
    <div v-if="pasting" class="flex flex-col gap-2 px-4 py-3">
      <textarea v-model="pasted" rows="7" :class="area" :placeholder="EXAMPLE" aria-label="MCP config to take servers from" spellcheck="false" autocomplete="off" />
      <div class="flex flex-wrap items-center gap-2">
        <Button size="sm" :disabled="!pasted.trim()" @click="take">Add servers</Button>
        <Button variant="ghost" size="sm" @click="pasting = false">Cancel</Button>
        <span v-if="pasteError" class="text-sm text-destructive">{{ pasteError }}</span>
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-2 px-4 py-3">
      <Button variant="outline" size="sm" @click="add"><RiAddLine />Add</Button>
      <Button v-if="!pasting" variant="outline" size="sm" @click="pasting = true"><RiClipboardLine />Paste config</Button>
      <Button size="sm" :disabled="!changed || busy || Boolean(problem)" @click="save">{{ busy ? 'Saving…' : 'Save and push to servers' }}</Button>
      <span v-if="problem || error" class="text-sm text-destructive">{{ problem || error }}</span>
    </div>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiAddLine, RiClipboardLine, RiPlugLine } from '@remixicon/vue'
import { MCP_HARNESSES, MCP_SERVER_NAME, mcpReferences, type McpServer, type McpTransport } from '@patisserie/core'

import { useAppService } from '@/services/app'
import { formatPairs, joinCommand, looksSecret, parseMcpConfig, parsePairs, splitCommand } from '@/lib/mcp-config'
import { cn } from '@/lib/utils'
import { fromAudience, toAudience, type Audience } from './audience'

import AudienceFields from '@/components/settings/AudienceFields.vue'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'

const vault = useAppService().vault

const EXAMPLE = `{
  "mcpServers": {
    "github": { "command": "npx", "args": ["-y", "…"] }
  }
}`
const area = 'placeholder:text-muted-foreground dark:bg-input/30 border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full min-w-0 resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-[3px]'
const lines = (text: string) => Math.min(10, Math.max(2, text.split('\n').length))

type Row = Audience & { key: number; open: boolean; enabled: boolean; name: string; type: McpTransport['type']; command: string; env: string; url: string; headers: string }
let made = 0
const toRow = (server: McpServer, open = false): Row => {
  const { transport } = server
  const local = transport.type === 'stdio' ? transport : undefined
  const remote = transport.type === 'http' ? transport : undefined
  return {
    key: made++, open, enabled: !server.disabled, name: server.name, type: transport.type,
    command: local ? joinCommand([local.command, ...local.args ?? []].filter((word, index) => index > 0 || word)) : '', env: formatPairs(local?.env, '='),
    url: remote?.url ?? '', headers: formatPairs(remote?.headers, ':'),
    ...toAudience(server),
  }
}
const toTransport = (row: Row): McpTransport => {
  if (row.type === 'http') {
    const { pairs } = parsePairs(row.headers, ':')
    return { type: 'http', url: row.url.trim(), ...(Object.keys(pairs).length ? { headers: pairs } : {}) }
  }
  const [command = '', ...args] = splitCommand(row.command)
  const { pairs } = parsePairs(row.env, '=')
  return { type: 'stdio', command, ...(args.length ? { args } : {}), ...(Object.keys(pairs).length ? { env: pairs } : {}) }
}
const toServers = (rows: Row[]): McpServer[] =>
  rows.map((row) => ({ name: row.name.trim(), transport: toTransport(row), ...fromAudience(row), ...(row.enabled ? {} : { disabled: true }) }))

const rows = ref<Row[]>(vault.mcpServers.value.map((server) => toRow(server)))
// Another device saved: show what's there now, with those being looked at still open
watch(vault.mcpServers, (servers) => {
  const open = new Set(rows.value.filter((row) => row.open).map((row) => row.name.trim()))
  rows.value = servers.map((server) => toRow(server, open.has(server.name)))
})

const changed = computed(() => JSON.stringify(toServers(rows.value)) !== JSON.stringify(vault.mcpServers.value.map((server) => toServers([toRow(server)])[0])))

const problemOf = (row: Row): string | undefined => {
  const name = row.name.trim()
  if (!name) return 'Give each server a name'
  if (!MCP_SERVER_NAME.test(name)) return `${name} can’t be a name: use letters, digits, - and _`
  if (row.type === 'http') {
    if (!/^https?:\/\/\S+$/.test(row.url.trim())) return `${name} needs an address that starts with https://`
    const { bad } = parsePairs(row.headers, ':')
    return bad && `“${bad}” isn’t a header: write Name: value`
  }
  if (!splitCommand(row.command)[0]) return `${name} needs a command`
  const { bad } = parsePairs(row.env, '=')
  return bad && `“${bad}” isn’t a variable: write NAME=value`
}
const problem = computed(() => {
  const names = rows.value.map((row) => row.name.trim())
  const twice = names.find((name, index) => name && names.indexOf(name) !== index)
  return rows.value.map(problemOf).find(Boolean) ?? (twice ? `${twice} is there twice` : '')
})

/** Names it refers to that nothing in the vault has. A thread's own variables (HOME, say) are there too */
const missing = (row: Row): string[] => mcpReferences(toTransport(row)).filter((name) =>
  !vault.secrets.value.some((secret) => secret.name === name) && !(name in vault.env.value) && !['HOME', 'PATH', 'USER', 'PWD', 'MESHD_THREAD_ID', 'MESHD_SECRETS'].includes(name))
/** A variable or header with a token written straight into it */
const exposed = (row: Row): string | undefined => {
  const { pairs } = row.type === 'stdio' ? parsePairs(row.env, '=') : parsePairs(row.headers, ':')
  return Object.entries(pairs).find(([name, value]) => looksSecret(name, value))?.[0]
}

/** What's worth looking at before it's saved, or it won't work */
const hints = (row: Row): string[] => {
  const [token, names] = [exposed(row), missing(row)]
  return [
    ...(token ? [`${token} looks like a token. Add it in Credentials → Secrets, and put \${ITS_NAME} here instead.`] : []),
    ...(names.length ? [`There’s no secret named ${names.join(' or ')} yet, so threads go without this server. Add it in Credentials → Secrets.`] : []),
  ]
}

const add = () => rows.value.push(toRow({ name: '', transport: { type: 'stdio', command: '' } }, true))

const pasting = ref(false)
const pasted = ref('')
const pasteError = ref('')
/** Added to the list, to look over before saving. One of the same name is replaced */
const take = () => {
  pasteError.value = ''
  try {
    const servers = parseMcpConfig(pasted.value)
    rows.value = [...rows.value.filter((row) => !servers.some((server) => server.name === row.name.trim())), ...servers.map((server) => toRow(server))]
    pasted.value = ''
    pasting.value = false
  } catch (e) {
    pasteError.value = e instanceof Error ? e.message : 'Couldn’t read that.'
  }
}

const busy = ref(false)
const error = ref('')
const save = async () => {
  busy.value = true
  error.value = ''
  try {
    await vault.saveMcpServers(toServers(rows.value))
    for (const row of rows.value) row.open = false
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Couldn’t save.'
  } finally {
    busy.value = false
  }
}
</script>
