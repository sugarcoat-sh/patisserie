<!--
 Links: which server may SSH into which. A link A → B lets agents on A run `ssh b.mesh`.
 One row per server, listing every other server as a chip: linked, asked for (an agent ran
 `meshd request-link`), or not. Links are one way, so a row reads "A can reach …".
 A chart of arrows tangles as soon as a few servers link both ways; rows stay readable at any size.
  - Tap an unlinked server to link it
  - Tap a linked one for what it is, and to remove it
  - Tap a request to see why it was asked, and allow or deny it
 Spawned children get their parent's links automatically, so only servers show here.
-->
<template>
  <SettingsSection title="Links" :icon="RiShareForwardLine">
    <p v-if="servers.length < 2" class="px-4 py-3 text-sm text-muted-foreground">
      Links let one server’s agents reach another over SSH. Adopt a second server to link them.
    </p>

    <template v-else>
      <ul class="divide-y" @keydown="onKeydown">
        <li
          v-for="server in servers"
          :key="server.subject"
          class="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-start sm:gap-3"
        >
          <div class="flex min-w-0 items-center gap-2 sm:h-8 sm:w-48 sm:shrink-0">
            <span :class="cn('size-2 shrink-0 rounded-full', stateDot[nodeState(server.subject)])" />
            <span class="truncate text-sm font-medium" :title="name(server.subject)">{{ name(server.subject) }}</span>
            <span class="ml-auto shrink-0 text-xs text-muted-foreground sm:hidden">can reach</span>
            <RiArrowRightLine size="14" class="ml-auto hidden shrink-0 text-muted-foreground sm:block" aria-hidden="true" />
          </div>

          <div class="flex min-w-0 flex-1 flex-wrap gap-1.5" role="group" :aria-label="`Servers ${name(server.subject)} can reach`">
            <button
              v-for="cell in row(server.subject)"
              :key="cell.key"
              type="button"
              :class="cn(
                'inline-flex h-8 max-w-56 min-w-0 items-center gap-1.5 rounded-full border px-3 text-xs transition-colors',
                'outline-none focus-visible:ring-2 focus-visible:ring-ring/50 disabled:opacity-50',
                chipStyle[cell.kind],
                isSelected(cell) && 'ring-2 ring-brand/40',
              )"
              :aria-pressed="cell.kind === 'link'"
              :aria-label="chipLabel(cell)"
              :disabled="busy === cell.key"
              @click="tap(cell)"
            >
              <component :is="chipIcon[cell.kind]" size="14" class="shrink-0" aria-hidden="true" />
              <span class="truncate">{{ name(cell.to) }}</span>
            </button>
          </div>
        </li>
      </ul>

      <!-- What's selected, and what you can do with it -->
      <div class="flex min-h-14 flex-wrap items-center gap-3 px-4 py-3 text-sm">
        <template v-if="selectedCell?.kind === 'link'">
          <span class="min-w-0 flex-1">
            <span class="font-medium">{{ name(selectedCell.from) }}</span>
            <span class="text-muted-foreground"> can reach </span>
            <span class="font-medium">{{ name(selectedCell.to) }}</span>
            <span class="block font-mono text-xs text-muted-foreground">ssh {{ host(selectedCell.to) }}</span>
          </span>
          <Button variant="ghost" size="sm" @click="selected = null">Cancel</Button>
          <Button variant="destructive" size="sm" @click="remove(selectedCell)">Remove link</Button>
        </template>
        <template v-else-if="selectedCell?.kind === 'request'">
          <span class="min-w-0 flex-1">
            <span class="font-medium">{{ name(selectedCell.from) }}</span>
            <span class="text-muted-foreground"> asks to reach </span>
            <span class="font-medium">{{ name(selectedCell.to) }}</span>
            <span v-if="selectedCell.reason" class="block text-xs text-muted-foreground">“{{ selectedCell.reason }}”</span>
          </span>
          <Button variant="ghost" size="sm" @click="remove(selectedCell)">Deny</Button>
          <Button size="sm" @click="allow(selectedCell)">Allow</Button>
        </template>
        <span v-else class="min-w-0 flex-1 text-muted-foreground">
          {{ requests.length
            ? `${requests.length} ${requests.length === 1 ? 'request' : 'requests'} waiting: tap one to answer.`
            : 'Each row is what that server’s agents can reach over SSH. Tap a server to link it, or a linked one to remove it.' }}
        </span>
      </div>
      <p v-if="error" class="px-4 pb-3 text-sm text-destructive">{{ error }}</p>
    </template>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, ref, type Component } from 'vue'
import { RiAddLine, RiArrowRightLine, RiCheckLine, RiQuestionLine, RiShareForwardLine } from '@remixicon/vue'
import type { Pubkey } from '@patisserie/core'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'

import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'

type Kind = 'link' | 'request' | 'none'
/** One server's access to another */
type Cell = { key: string; kind: Kind; from: Pubkey; to: Pubkey; reason?: string }

const app = useAppService()
const mesh = app.mesh

/** Top-level nodes: children come and go with their threads */
const servers = computed(() => [...mesh.view.value?.nodes.values() ?? []].filter((node) => !node.parent))
const serverIds = computed(() => new Set(servers.value.map((node) => node.subject)))
const name = (pubkey: string) => mesh.view.value?.nodes.get(pubkey)?.name ?? pubkey.slice(0, 8)
/** As the node's ssh config names it (see meshd's hostAlias) */
const host = (pubkey: string) => `${name(pubkey).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'node'}.mesh`

const nodeState = (pubkey: string) => app.servers.get(pubkey)?.state ?? 'offline'
const stateDot = { connected: 'bg-status-done', connecting: 'bg-status-attention', offline: 'bg-muted-foreground/50' } as const

const chipStyle: Record<Kind, string> = {
  link: 'border-brand/40 bg-brand/10 text-foreground hover:bg-brand/15',
  request: 'border-dashed border-status-attention/60 bg-status-attention/10 text-foreground hover:bg-status-attention/15',
  none: 'border-dashed text-muted-foreground hover:border-foreground/30 hover:text-foreground',
}
const chipIcon: Record<Kind, Component> = { link: RiCheckLine, request: RiQuestionLine, none: RiAddLine }
const chipLabel = (cell: Cell) => {
  const [from, to] = [name(cell.from), name(cell.to)]
  if (cell.kind === 'link') return `${from} can reach ${to}`
  if (cell.kind === 'request') return `${from} asks to reach ${to}`
  return `Let ${from} reach ${to}`
}

const requests = computed(() => mesh.linkRequests.value
  .map(({ record }) => record)
  .filter((record) => serverIds.value.has(record.from) && serverIds.value.has(record.to) && !mesh.view.value?.linked(record.from, record.to)))

/** Every pair, each way round: what one server may do to the other */
const cells = computed(() => {
  const linked = new Set(mesh.links.value.map((link) => `${link.from.subject}>${link.to.subject}`))
  const asked = new Map(requests.value.map((record) => [`${record.from}>${record.to}`, record]))
  const all = new Map<string, Cell>()
  for (const from of servers.value) {
    for (const to of servers.value) {
      if (from.subject === to.subject) continue
      const key = `${from.subject}>${to.subject}`
      const kind: Kind = linked.has(key) ? 'link' : asked.has(key) ? 'request' : 'none'
      all.set(key, { key, kind, from: from.subject, to: to.subject, reason: asked.get(key)?.reason })
    }
  }
  return all
})
const row = (from: Pubkey) => [...cells.value.values()].filter((cell) => cell.from === from)

// Selection: a link or request, waiting on what to do with it
const selected = ref<string | null>(null)
const selectedCell = computed(() => {
  const cell = selected.value ? cells.value.get(selected.value) : undefined
  return cell && cell.kind !== 'none' ? cell : null
})
const isSelected = (cell: Cell) => selectedCell.value?.key === cell.key

const error = ref('')
/** The chip whose change is on its way: tapping it again would send it twice */
const busy = ref<string | null>(null)
const act = async (cell: Cell, action: () => Promise<void>) => {
  error.value = ''
  busy.value = cell.key
  try {
    await action()
    selected.value = null
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : 'That didn’t work. Try again.'
  } finally {
    busy.value = null
  }
}
const allow = (cell: Cell) => act(cell, () => mesh.link(cell.from, cell.to))
const remove = (cell: Cell) => act(cell, () => mesh.unlink(cell.from, cell.to))

/** Linking is one tap; removing, or answering a request, asks first */
const tap = (cell: Cell) => {
  if (cell.kind === 'none') {
    selected.value = null
    void allow(cell)
  } else {
    selected.value = isSelected(cell) ? null : cell.key
  }
}

const onKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape') selected.value = null
  if ((event.key === 'Delete' || event.key === 'Backspace') && selectedCell.value) void remove(selectedCell.value)
}
</script>
