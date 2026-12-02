<!--
 Picking a server (an environment threads run in), however many there are: a button showing the
 one picked, opening a list with each one's state, filtered by typing. Connected ones come first;
 offline ones can still be picked (a thread waits for its server). ↑/↓ and Enter work in the list.
-->
<template>
  <Popover v-model:open="open">
    <PopoverTrigger as-child>
      <button
        type="button"
        :class="cn('flex h-9 min-w-0 items-center gap-2 rounded-lg border bg-background px-3 text-left text-sm transition-colors hover:bg-accent/50', props.class)"
        :aria-label="label"
      >
        <span v-if="selected" :class="cn('size-2 shrink-0 rounded-full', dot[selected.state])" />
        <RiServerLine v-else size="15" class="shrink-0 text-muted-foreground" />
        <span class="min-w-0 flex-1 truncate">{{ selected?.name ?? 'Pick a server' }}</span>
        <span v-if="selected && selected.state !== 'connected'" class="shrink-0 text-xs text-muted-foreground">{{ stateLabel[selected.state] }}</span>
        <RiArrowDownSLine size="15" class="shrink-0 text-muted-foreground" />
      </button>
    </PopoverTrigger>
    <PopoverContent side="bottom" align="start" class="w-[var(--reka-popover-trigger-width)] min-w-64 p-1.5" @open-auto-focus.prevent="search?.focus()">
      <input
        ref="search"
        v-model="query"
        class="mb-1 h-8 w-full rounded-lg bg-muted/60 px-2.5 text-sm outline-none placeholder:text-muted-foreground"
        :placeholder="`Find among ${servers.length} servers`"
        aria-label="Find a server"
        autocomplete="off"
        spellcheck="false"
        @keydown.down.prevent="move(1)"
        @keydown.up.prevent="move(-1)"
        @keydown.enter.prevent="matches[highlight] && pick(matches[highlight]!.id)"
      >
      <ul class="max-h-72 overflow-y-auto" role="listbox" :aria-label="label">
        <li
          v-for="(server, index) in matches"
          :key="server.id"
          role="option"
          :aria-selected="server.id === modelValue"
          :class="cn(
            'flex h-9 cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-sm',
            index === highlight ? 'bg-accent text-accent-foreground' : 'hover:bg-accent/60',
          )"
          @mousemove="highlight = index"
          @click="pick(server.id)"
        >
          <span :class="cn('size-2 shrink-0 rounded-full', dot[server.state])" />
          <span class="min-w-0 flex-1 truncate">{{ server.name }}</span>
          <span class="shrink-0 text-xs text-muted-foreground">{{ server.state === 'connected' ? hint(server) : stateLabel[server.state] }}</span>
          <RiCheckLine v-if="server.id === modelValue" size="15" class="shrink-0 text-brand" />
        </li>
        <li v-if="!matches.length" class="px-2.5 py-4 text-center text-sm text-muted-foreground">No server called “{{ query }}”</li>
      </ul>
    </PopoverContent>
  </Popover>
</template>

<script setup lang="ts">
import { computed, ref, watch, type HTMLAttributes } from 'vue'
import { RiArrowDownSLine, RiCheckLine, RiServerLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { ConnectionState } from '@/services/connections'
import type { Server } from '@/services/servers'

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'

const props = withDefaults(defineProps<{
  modelValue: string
  label?: string
  class?: HTMLAttributes['class']
}>(), {
  label: 'Server',
})

const emit = defineEmits<{
  'update:modelValue': [value: string]
}>()

const app = useAppService()
const open = ref(false)
const query = ref('')
const highlight = ref(0)
const search = ref<HTMLInputElement | null>(null)

const order: Record<ConnectionState, number> = { connected: 0, connecting: 1, offline: 2 }
const servers = computed(() => [...app.servers.workspaces.value].sort((a, b) => order[a.state] - order[b.state] || a.name.localeCompare(b.name)))
const selected = computed(() => app.servers.get(props.modelValue))
const matches = computed(() => {
  const needle = query.value.trim().toLowerCase()
  return needle ? servers.value.filter((server) => server.name.toLowerCase().includes(needle)) : servers.value
})

watch(open, (value) => {
  if (!value) return
  query.value = ''
  highlight.value = Math.max(0, matches.value.findIndex((server) => server.id === props.modelValue))
})
watch(query, () => (highlight.value = 0))

const move = (by: number) => {
  const count = matches.value.length
  if (count) highlight.value = (highlight.value + by + count) % count
}

const pick = (id: string) => {
  emit('update:modelValue', id)
  open.value = false
}

const dot: Record<string, string> = { connected: 'bg-status-done', connecting: 'bg-status-attention motion-safe:animate-pulse', offline: 'bg-status-idle' }
const stateLabel: Record<string, string> = { connected: 'Connected', connecting: 'Connecting…', offline: 'Offline' }
const hint = (server: Server) => (server.capabilities.includes('spawn') ? 'Containers' : app.desktop.local.value.has(server.id) ? 'This computer' : '')
</script>
