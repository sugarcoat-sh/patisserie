<!--
 Folder picker: where a new thread works (or where a draft moves to).
  - Server choice at the top when there's more than one: a searchable list, so many servers stay manageable
  - A path input that completes like a shell: what's after the last "/" filters the folders listed
  - ↑/↓ to move, Enter or Tab to go into the highlighted folder, Enter on a finished path to start there,
  - Recent folders on that server as one-tap shortcuts
  - "No folder", first in the list and set apart from the folders: the thread works in an empty folder of
    its own (nothing of the user's mounted), to answer questions or work through linked nodes. Only for
    servers that can (the `scratch` capability)
 Folders come from the server itself (fs.list), so paths are the server's own.
-->
<template>
  <DialogRoot :open="open" @update:open="(value) => { if (!value) folders.closePicker() }">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
      <DialogContent
        class="fixed top-[12vh] left-1/2 z-50 flex max-h-[76vh] w-[calc(100vw-2rem)] max-w-xl -translate-x-1/2 flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
        @open-auto-focus.prevent="inputEl?.$el.focus()"
      >
        <div class="flex flex-col gap-3 border-b p-4">
          <div>
            <DialogTitle class="text-base font-semibold">{{ folders.pickingFor.value ? 'Change folder' : 'New thread' }}</DialogTitle>
            <DialogDescription class="text-sm text-muted-foreground">
              {{ canGoWithoutFolder ? 'Pick the folder the agent works in, or start with none.' : 'Pick the folder the agent works in.' }}
            </DialogDescription>
          </div>

          <!-- Where it runs: a list to search, however many servers there are -->
          <ServerSelect v-if="serverOptions.length > 1" v-model="serverId" label="Run on" />

          <div class="relative">
            <RiFolder3Line size="16" class="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted-foreground" />
            <Input
              ref="inputEl"
              v-model="input"
              class="h-11 pl-9 font-mono text-sm"
              placeholder="/path/to/project"
              aria-label="Folder path"
              autocomplete="off"
              spellcheck="false"
              @keydown="onKeydown"
            />
          </div>

          <div v-if="recent.length" class="flex flex-wrap gap-1.5">
            <button
              v-for="folder in recent"
              :key="folder"
              type="button"
              :title="folder"
              class="flex max-w-full items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              @click="go(asInput(folder))"
            >
              <RiHistoryLine size="12" class="shrink-0" />
              <span class="truncate">{{ folderName(folder) }}</span>
            </button>
          </div>
        </div>

        <!-- Folders in the current one -->
        <ul ref="listEl" class="min-h-24 flex-1 overflow-y-auto p-1.5" role="listbox" aria-label="Folders" @mouseleave="dimmed = true">
          <!-- No folder: an empty one of its own, for questions or work done on linked machines. Not a folder, so set apart -->
          <template v-if="canGoWithoutFolder">
            <li
              role="option"
              :aria-selected="false"
              title="The agent gets an empty folder of its own, with nothing of yours in it"
              class="group flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm hover:bg-brand-soft/60"
              @click="startWithoutFolder"
              @mousemove="dimmed = true"
            >
              <span class="grid size-8 shrink-0 place-items-center rounded-md bg-brand-soft text-brand">
                <RiFolderForbidLine size="16" />
              </span>
              <span class="flex min-w-0 flex-1 flex-col">
                <span class="font-medium">No folder</span>
                <span class="truncate text-xs text-muted-foreground">For questions, or work on the machines it’s linked to</span>
              </span>
              <span class="rounded-md px-2 py-0.5 text-xs text-muted-foreground opacity-0 ring-1 ring-border transition-opacity group-hover:opacity-100">
                Start
              </span>
            </li>
            <li role="separator" aria-hidden="true" class="mx-2 my-1.5 h-px bg-border" />
          </template>
          <!-- New folder: named here, made in the folder being listed -->
          <li v-if="creating && listing" class="flex h-10 items-center gap-2.5 rounded-lg bg-accent/60 px-3">
            <RiFolderAddLine size="16" class="shrink-0 text-muted-foreground" />
            <input
              ref="newNameEl"
              v-model="newName"
              class="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              placeholder="New folder name"
              aria-label="New folder name"
              autocomplete="off"
              spellcheck="false"
              @keydown.enter.prevent="create(newName)"
              @keydown.esc.stop.prevent="stopCreating"
            />
            <Button size="sm" variant="ghost" class="h-7" :disabled="!newName.trim() || making" @click="create(newName)">Create</Button>
          </li>
          <li v-if="!online" class="px-3 py-6 text-center text-sm text-muted-foreground">
            {{ server?.name ?? 'The server' }} is offline, so its folders can’t be listed. You can still type a path.
          </li>
          <li v-else-if="error" class="px-3 py-6 text-center text-sm text-muted-foreground">{{ error }}</li>
          <li v-else-if="loading && !rows.length" class="px-3 py-6 text-center text-sm text-muted-foreground">Loading…</li>
          <li v-else-if="!rows.length" class="px-3 py-6 text-center text-sm text-muted-foreground">
            {{ split.filter ? `No folders starting with “${split.filter}”` : 'No folders in here' }}
          </li>
          <li
            v-for="(entry, index) in rows"
            :key="entry.name"
            role="option"
            :aria-selected="index === highlight"
            :data-index="index"
            :class="cn(
              'group flex h-10 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-sm',
              index === highlight ? (dimmed ? 'bg-accent/40' : 'bg-accent text-accent-foreground') : 'hover:bg-accent/60',
            )"
            @click="go(asInput(pathOf(entry)))"
            @mousemove="point(index)"
          >
            <RiCornerLeftUpLine v-if="entry.name === UP" size="16" class="shrink-0 text-muted-foreground" />
            <RiGitRepositoryLine v-else-if="entry.isGitRepo" size="16" class="shrink-0 text-brand" />
            <RiFolder3Line v-else size="16" class="shrink-0 text-muted-foreground" />
            <span class="min-w-0 flex-1 truncate">{{ entry.name }}</span>
            <button
              type="button"
              class="rounded-md px-2 py-0.5 text-xs text-muted-foreground opacity-0 ring-1 ring-border transition-opacity group-hover:opacity-100 hover:text-foreground"
              :class="index === highlight && !dimmed && 'opacity-100'"
              @click.stop="start(pathOf(entry))"
            >
              Start here
            </button>
          </li>
          <!-- What's typed isn't a folder here: offer to make it -->
          <li
            v-if="canCreateTyped"
            :class="cn(
              'flex h-10 cursor-pointer items-center gap-2.5 rounded-lg px-3 text-sm text-muted-foreground',
              highlight === rows.length ? (dimmed ? 'bg-accent/40' : 'bg-accent text-accent-foreground') : 'hover:bg-accent/60',
            )"
            @click="create(split.filter)"
            @mousemove="point(rows.length)"
          >
            <RiFolderAddLine size="16" class="shrink-0" />
            <span class="min-w-0 flex-1 truncate">New folder “{{ split.filter }}”</span>
          </li>
        </ul>
        <p v-if="createError" class="border-t px-4 py-2 text-sm text-destructive">{{ createError }}</p>

        <div class="flex items-center gap-3 border-t p-3">
          <p class="hidden min-w-0 flex-1 truncate text-xs text-muted-foreground sm:block">
            <kbd class="font-sans">↑↓</kbd> move · <kbd class="font-sans">Tab</kbd> open · <kbd class="font-sans">Enter</kbd> start
          </p>
          <div class="ml-auto flex gap-2">
            <Button variant="ghost" size="sm" :disabled="!listing || !online" @click="startCreating">
              <RiFolderAddLine />
              New folder
            </Button>
            <Button variant="ghost" size="sm" @click="folders.closePicker()">Cancel</Button>
            <Button size="sm" :disabled="!target" :title="target ?? undefined" @click="target && start(target)">
              <span class="max-w-48 truncate">{{ target ? `Start in ${folderName(target)}` : 'Start' }}</span>
            </Button>
          </div>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import { DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { RiCornerLeftUpLine, RiFolder3Line, RiFolderAddLine, RiFolderForbidLine, RiGitRepositoryLine, RiHistoryLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { folderName } from '@/lib/thread-grouping'
import { asInput, parentOf, splitPath } from '@/lib/folder-path'
import { useAppService } from '@/services/app'
import type { Listing } from '@/services/folders'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import ServerSelect from '@/components/chat/ServerSelect.vue'

const app = useAppService()
const folders = app.folders

const open = computed(() => folders.picker.value !== null)

const serverOptions = computed(() => app.servers.workspaces.value.map((server) => ({ value: server.id, label: server.name })))
const serverId = ref('')
const server = computed(() => app.servers.get(serverId.value))
const online = computed(() => server.value?.state === 'connected')
const recent = computed(() => (serverId.value ? folders.recent(serverId.value) : []))
const canGoWithoutFolder = computed(() => Boolean(serverId.value) && folders.canGoWithoutFolder(serverId.value))

const input = ref('')
const split = computed(() => splitPath(input.value))

const listing = ref<Listing | null>(null)
const loading = ref(false)
const error = ref('')
const highlight = ref(-1)
/**
 * Whether the mouse was the last thing to move the highlight and has since moved off it, out of the list or onto
 * "No folder". The highlight stays (the keyboard still acts on it) but dims, so it doesn't look like the pointer is
 * still on it, or like two rows are. The keyboard or the mouse coming back to a folder brightens it again
 */
const dimmed = ref(false)

const point = (index: number) => {
  highlight.value = index
  dimmed.value = false
}

const inputEl = ref<InstanceType<typeof Input> | null>(null)
const listEl = ref<HTMLElement | null>(null)

/** The row that goes up a folder */
const UP = '..'

/** Folders in the listed one that start with what's typed after the last "/", after ".." (but not at "/") */
const rows = computed(() => {
  const needle = split.value.filter.toLowerCase()
  if (!listing.value) return []
  const up = listing.value.path !== '/' && UP.startsWith(needle) ? [{ name: UP, kind: 'dir' as const, isGitRepo: false }] : []
  return [
    ...up,
    ...listing.value.entries.filter((entry) => entry.kind === 'dir' && entry.name.toLowerCase().startsWith(needle)),
  ]
})

const joinPath = (folder: string, name: string) => `${folder.replace(/\/+$/, '')}/${name}`

/** Where a row leads: the folder it names, or the listed one's parent for ".." */
const pathOf = (entry: { name: string }) => (entry.name === UP ? parentOf(listing.value!.path) : joinPath(listing.value!.path, entry.name))

/** The folder "Start" would use: the listed one, or a folder in it the input names exactly */
const target = computed((): string | null => {
  if (!online.value) return input.value.trim().replace(/(.)\/+$/, '$1') || null
  if (!listing.value || error.value) return null
  if (!split.value.filter) return listing.value.path
  const exact = rows.value.find((entry) => entry.name === split.value.filter)
  return exact ? pathOf(exact) : null
})

// Opening: start on the draft's server (or the one the last new thread started on), in the draft's folder or the server's workspace
watch(open, (isOpen) => {
  if (!isOpen) return
  dimmed.value = false
  const draft = folders.pickingFor.value ? app.threads.get(folders.pickingFor.value) : undefined
  serverId.value = draft?.serverId || folders.defaultServer()
  input.value = asInput(draft?.folder || (serverId.value ? folders.startingFolder(serverId.value) : '/'))
})

// Another server: start over in its folder
watch(serverId, (id, previous) => {
  if (previous && id) input.value = asInput(folders.startingFolder(id))
})

// List whichever folder the input is in
let request = 0
watch([() => split.value.parent, serverId, online, open], async ([parent]) => {
  highlight.value = split.value.filter ? 0 : -1
  if (!open.value || !online.value || !parent) {
    listing.value = null
    return
  }
  const mine = ++request
  loading.value = true
  try {
    const result = await folders.list(serverId.value, parent)
    if (mine !== request) return
    listing.value = result
    error.value = ''
  } catch (failure) {
    if (mine !== request) return
    listing.value = null
    error.value = failure instanceof Error ? failure.message : `Can’t open ${parent}`
  } finally {
    if (mine === request) loading.value = false
  }
}, { immediate: true })

// Typing narrows the list: highlight the first match, or nothing once the filter is cleared
watch(() => split.value.filter, (filter) => {
  highlight.value = filter ? 0 : -1
  createError.value = ''
})

// Making a folder: from the "New folder" row, or from a typed name that isn't a folder yet
const creating = ref(false)
const newName = ref('')
const making = ref(false)
const createError = ref('')
const newNameEl = ref<HTMLInputElement | null>(null)

const canCreateTyped = computed(() =>
  online.value && !!listing.value && !error.value && !!split.value.filter && !rows.value.some((entry) => entry.name === split.value.filter))

const startCreating = async () => {
  creating.value = true
  newName.value = ''
  createError.value = ''
  await nextTick()
  newNameEl.value?.focus()
}

const stopCreating = () => {
  creating.value = false
  inputEl.value?.$el.focus()
}

/** Make the folder in the one listed, then go into it */
const create = async (name: string) => {
  const folder = listing.value?.path
  if (!folder || !name.trim() || making.value) return
  making.value = true
  createError.value = ''
  try {
    const made = await folders.create(serverId.value, folder, name.trim())
    creating.value = false
    go(asInput(made))
  } catch (failure) {
    createError.value = failure instanceof Error ? failure.message : 'Couldn’t make that folder.'
  } finally {
    making.value = false
  }
}

watch([open, serverId], () => {
  creating.value = false
  createError.value = ''
})

const go = (path: string) => {
  input.value = path
  inputEl.value?.$el.focus()
}

const start = (folder: string) => {
  if (!serverId.value) return
  folders.choose(serverId.value, folder)
}

const startWithoutFolder = () => {
  if (serverId.value) folders.choose(serverId.value, null)
}

const move = async (step: number) => {
  const count = rows.value.length + (canCreateTyped.value ? 1 : 0)
  if (!count) return
  highlight.value = (highlight.value + step + count) % count
  await nextTick()
  listEl.value?.querySelector(`[data-index="${highlight.value}"]`)?.scrollIntoView({ block: 'nearest' })
}

const onKeydown = (event: KeyboardEvent) => {
  dimmed.value = false
  const highlighted = rows.value[highlight.value]
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault()
    void move(event.key === 'ArrowDown' ? 1 : -1)
  } else if (event.key === 'Tab' && highlighted && listing.value) {
    event.preventDefault()
    go(asInput(pathOf(highlighted)))
  } else if (event.key === 'Enter') {
    event.preventDefault()
    // Cmd/Ctrl+Enter always starts; Enter goes into a highlighted folder the input doesn't name yet
    const named = highlighted && highlighted.name === split.value.filter
    const onCreate = canCreateTyped.value && (highlight.value === rows.value.length || !rows.value.length)
    if (!event.metaKey && !event.ctrlKey && highlighted && listing.value && !named) go(asInput(pathOf(highlighted)))
    else if (target.value) start(target.value)
    else if (onCreate) void create(split.value.filter)
  }
}
</script>
