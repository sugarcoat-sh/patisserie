<!--
 Files on a thread's node: a folder to browse, or a file to read. Opened from a file link in a
 reply, a tool call, the files a turn changed, or a thread's card (browse its folder).
  - Folders: entries, folders first; the path above goes back up
  - Files: text with line numbers (the line a link named, highlighted), images shown, videos played
    (see VideoView), other binary files only described
  - On this computer (desktop app): show it in the file manager, or open it in its app
 Paths are the node's own; read with fs.list and fs.read, so it works for remote threads too.
-->
<template>
  <DialogRoot :open="viewing !== null" @update:open="(value) => { if (!value) app.files.close() }">
    <DialogPortal>
      <DialogOverlay class="fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0" />
      <DialogContent
        class="fixed top-1/2 left-1/2 z-50 flex h-[min(85vh,52rem)] w-[calc(100vw-2rem)] max-w-4xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-2xl border bg-popover text-popover-foreground shadow-2xl outline-none data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95"
      >
        <header v-if="viewing" class="flex flex-col gap-2 border-b px-4 py-3">
          <div class="flex items-center gap-2">
            <component :is="viewing.kind === 'folder' ? RiFolder3Line : RiFileTextLine" size="16" class="shrink-0 text-muted-foreground" />
            <DialogTitle class="min-w-0 flex-1 truncate text-sm font-semibold">{{ baseName(viewing.path) || viewing.path }}</DialogTitle>
            <span v-if="where" class="hidden shrink-0 text-xs text-muted-foreground sm:inline">{{ where }}</span>
            <DialogClose class="grid size-7 shrink-0 place-items-center rounded-lg text-muted-foreground hover:bg-accent hover:text-foreground" aria-label="Close">
              <RiCloseLine size="16" />
            </DialogClose>
          </div>
          <DialogDescription class="sr-only">{{ viewing.kind === 'folder' ? 'Folder' : 'File' }} {{ viewing.path }}</DialogDescription>
          <!-- The path, each folder in it a way back up -->
          <nav class="flex min-w-0 flex-wrap items-center gap-0.5 font-mono text-xs text-muted-foreground" aria-label="Path">
            <template v-for="(crumb, index) in crumbs" :key="crumb.path">
              <span v-if="index > 0" class="opacity-50">/</span>
              <button
                type="button"
                :class="cn('rounded px-0.5 hover:bg-accent hover:text-foreground', index === crumbs.length - 1 && 'text-foreground')"
                @click="browse(crumb.path, index === crumbs.length - 1 && viewing.kind === 'file')"
              >{{ crumb.name }}</button>
            </template>
          </nav>
          <div class="flex flex-wrap gap-1.5">
            <Button v-if="local" variant="outline" size="sm" class="h-7" @click="act(() => app.files.reveal(viewing!.threadId, viewing!.path))">
              <RiFolderOpenLine />
              Show in {{ app.files.fileManager }}
            </Button>
            <Button v-if="local && viewing.kind === 'file'" variant="outline" size="sm" class="h-7" @click="act(() => app.files.openExternally(viewing!.threadId, viewing!.path))">
              <RiExternalLinkLine />
              Open in its app
            </Button>
            <CopyButton :text="viewing.path" label="Copy path" size="sm" class="h-7" />
            <CopyButton v-if="file?.text !== undefined" :text="file.text" label="Copy contents" size="sm" class="h-7" />
          </div>
          <p v-if="actionError" class="text-xs text-destructive">{{ actionError }}</p>
        </header>

        <div ref="body" class="min-h-0 flex-1 overflow-auto">
          <p v-if="loading" class="px-4 py-8 text-center text-sm text-muted-foreground">Loading…</p>
          <p v-else-if="error" class="px-4 py-8 text-center text-sm text-muted-foreground">{{ error }}</p>

          <!-- Folder -->
          <ul v-else-if="viewing?.kind === 'folder' && listing" class="p-1.5">
            <li v-if="listing.path !== '/'">
              <button type="button" class="flex h-9 w-full items-center gap-2.5 rounded-lg px-3 text-left text-sm hover:bg-accent" @click="browse(parentOf(listing.path))">
                <RiCornerLeftUpLine size="16" class="shrink-0 text-muted-foreground" />
                ..
              </button>
            </li>
            <li v-for="entry in listing.entries" :key="entry.name">
              <button
                type="button"
                class="flex h-9 w-full min-w-0 items-center gap-2.5 rounded-lg px-3 text-left text-sm hover:bg-accent"
                @click="entry.kind === 'dir' ? browse(join(listing.path, entry.name)) : view(join(listing.path, entry.name))"
              >
                <RiGitRepositoryLine v-if="entry.isGitRepo" size="16" class="shrink-0 text-brand" />
                <RiFolder3Line v-else-if="entry.kind === 'dir'" size="16" class="shrink-0 text-muted-foreground" />
                <RiFileLine v-else size="16" class="shrink-0 text-muted-foreground" />
                <span :class="cn('min-w-0 flex-1 truncate', entry.name.startsWith('.') && 'text-muted-foreground')">{{ entry.name }}</span>
              </button>
            </li>
            <li v-if="!listing.entries.length" class="px-3 py-6 text-center text-sm text-muted-foreground">Empty folder</li>
          </ul>

          <!-- File -->
          <div v-else-if="viewing?.kind === 'file' && video" class="grid h-full place-items-center p-4">
            <VideoView :key="`${viewing.threadId}:${viewing.path}`" :thread-id="viewing.threadId" :path="viewing.path" fill fresh class="max-h-full" />
          </div>
          <img v-else-if="viewing?.kind === 'file' && image" :src="image" :alt="viewing.path" class="mx-auto max-h-full max-w-full object-contain p-4" />
          <template v-else-if="viewing?.kind === 'file' && file">
            <div v-if="file.binary" class="px-4 py-8 text-center text-sm text-muted-foreground">
              A binary file ({{ formatBytes(file.size) }}), which can’t be shown here.
            </div>
            <table v-else class="w-full border-collapse font-mono text-xs leading-relaxed">
              <tbody>
                <tr
                  v-for="(text, index) in lines"
                  :key="index"
                  :data-line="index + 1"
                  :class="viewing.line === index + 1 ? 'bg-status-attention/15' : undefined"
                >
                  <td class="w-px px-3 text-right align-top text-muted-foreground/60 select-none">{{ index + 1 }}</td>
                  <td class="pr-4 whitespace-pre-wrap break-all">{{ text }}</td>
                </tr>
              </tbody>
            </table>
            <p v-if="file.truncated" class="border-t px-4 py-2 text-xs text-muted-foreground">
              Showing the first {{ formatBytes(shownBytes) }} of {{ formatBytes(file.size) }}.
              <button type="button" class="font-medium text-foreground hover:underline" @click="loadMore">Show more</button>
            </p>
          </template>
        </div>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import {
  RiCloseLine, RiCornerLeftUpLine, RiExternalLinkLine, RiFileLine, RiFileTextLine, RiFolder3Line, RiFolderOpenLine, RiGitRepositoryLine,
} from '@remixicon/vue'
import type { FileContent, FsEntry } from '@patisserie/core'

import { parentOf } from '@/lib/folder-path'
import { formatBytes } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import { imageType, videoType } from '@/services/files'

import VideoView from '@/components/chat/VideoView.vue'

import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'

const app = useAppService()
const viewing = computed(() => app.files.viewing.value)

const listing = shallowRef<{ path: string; entries: FsEntry[] } | null>(null)
const file = shallowRef<FileContent | null>(null)
const loading = ref(false)
const error = ref('')
const actionError = ref('')
const body = ref<HTMLElement | null>(null)

const DEFAULT_LIMIT = 1024 * 1024
const shownBytes = ref(DEFAULT_LIMIT)

const local = computed(() => (viewing.value ? app.files.isLocal(viewing.value.threadId) : false))
const where = computed(() => {
  const thread = viewing.value ? app.threads.get(viewing.value.threadId) : undefined
  return thread ? `on ${app.servers.get(thread.serverId)?.name ?? 'its server'}` : ''
})

const join = (folder: string, name: string) => `${folder.replace(/\/+$/, '')}/${name}`
const baseName = (path: string) => path.replace(/\/+$/, '').split('/').pop() ?? ''

const crumbs = computed(() => {
  const path = viewing.value?.path ?? '/'
  const parts = path.split('/').filter(Boolean)
  return [{ name: '/', path: '/' }, ...parts.map((name, index) => ({ name, path: `/${parts.slice(0, index + 1).join('/')}` }))]
})

const lines = computed(() => (file.value?.text ?? '').split('\n'))

/** An image, read whole (see Files.image) rather than as much as text would be */
const image = ref<string | null>(null)
/** A video, which plays in its own view (it reads the file itself, a piece at a time) */
const video = ref(false)


/** Whatever the viewer shows now, loaded */
watch(viewing, async (current) => {
  listing.value = null
  file.value = null
  image.value = null
  video.value = false
  error.value = ''
  actionError.value = ''
  shownBytes.value = DEFAULT_LIMIT
  if (!current) return
  loading.value = true
  try {
    if (current.kind === 'folder') listing.value = await app.files.list(current.threadId, current.path)
    // Opened to see it as it is: asked whether it's changed, however recently it was read
    else if (imageType(current.path)) image.value = await app.files.image(current.threadId, current.path, { maxAge: 0 })
    else if (videoType(current.path)) video.value = true
    else {
      file.value = await app.files.read(current.threadId, current.path, shownBytes.value)
    }
  } catch (failure) {
    const message = failure instanceof Error ? failure.message : String(failure)
    // A path a link named may be a folder
    if (current.kind === 'file' && /isn’t a file/.test(message)) return browse(current.path)
    error.value = message || 'Couldn’t open that.'
  } finally {
    loading.value = false
  }
  if (current.kind === 'file' && current.line) {
    await nextTick()
    body.value?.querySelector(`[data-line="${current.line}"]`)?.scrollIntoView({ block: 'center' })
  }
}, { immediate: true })

const browse = (path: string, stay = false) => {
  if (stay || !viewing.value) return
  app.files.viewing.value = { threadId: viewing.value.threadId, path, kind: 'folder' }
}

const view = (path: string) => {
  if (viewing.value) app.files.viewing.value = { threadId: viewing.value.threadId, path, kind: 'file' }
}

const loadMore = async () => {
  const current = viewing.value
  if (!current) return
  shownBytes.value *= 4
  try {
    file.value = await app.files.read(current.threadId, current.path, shownBytes.value)
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure)
  }
}

const act = async (action: () => Promise<void>) => {
  actionError.value = ''
  try {
    await action()
  } catch (failure) {
    actionError.value = failure instanceof Error ? failure.message : String(failure)
  }
}
</script>
