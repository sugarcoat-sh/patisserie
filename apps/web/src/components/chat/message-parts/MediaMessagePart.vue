<!--
 An attachment in a message.
  - Images: rounded thumbnail; click to view full screen (Esc / click to close)
  - Videos: played in place, from the thread's folder once uploaded (VideoView), from this device until then
  - Other files: a chip with the file name and type, which opens it in the file viewer once uploaded,
    and downloads it until then
-->
<template>
  <VideoView
    v-if="isVideo && part.path && threadId"
    :thread-id="threadId"
    :path="part.path"
    :known-size="part.size"
    class="w-80"
  />
  <video
    v-else-if="isVideo && part.url"
    :src="part.url"
    controls
    playsinline
    preload="metadata"
    :aria-label="part.alt ?? 'Video'"
    class="max-h-72 w-80 max-w-full rounded-xl border bg-black"
  />

  <DialogRoot v-else-if="isImage" v-model:open="viewing">
    <DialogTrigger as-child>
      <button
        type="button"
        class="overflow-hidden rounded-xl border bg-muted transition hover:opacity-90 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30"
        :aria-label="`View ${part.alt ?? 'image'}`"
      >
        <img :src="part.url" :alt="part.alt ?? ''" class="max-h-72 max-w-full object-cover">
      </button>
    </DialogTrigger>

    <DialogPortal>
      <DialogOverlay
        class="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0"
      />
      <DialogContent
        class="fixed inset-0 z-50 grid place-items-center p-4 outline-none data-[state=open]:animate-in data-[state=open]:zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:zoom-out-95"
        @click="viewing = false"
      >
        <DialogTitle class="sr-only">{{ part.alt ?? 'Image' }}</DialogTitle>
        <img :src="part.url" :alt="part.alt ?? ''" class="max-h-full max-w-full rounded-lg object-contain shadow-2xl">
        <DialogClose
          class="absolute top-[calc(1rem+env(safe-area-inset-top))] right-4 grid size-10 place-items-center rounded-full bg-black/50 text-white transition hover:bg-black/70"
          aria-label="Close"
        >
          <RiCloseLine size="20" />
        </DialogClose>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>

  <component
    :is="opens ? 'button' : 'a'"
    v-else
    v-bind="opens ? { type: 'button' } : { href: part.url, download: part.alt ?? true }"
    class="flex max-w-72 items-center gap-2.5 rounded-xl border bg-card py-2 pr-3.5 pl-2 text-left transition-colors hover:bg-accent/50"
    @click="open"
  >
    <span class="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
      <RiFileLine size="18" />
    </span>
    <span class="flex min-w-0 flex-col">
      <span class="truncate text-sm font-medium">{{ part.alt ?? 'Attachment' }}</span>
      <span class="truncate text-xs text-muted-foreground">{{ fileType }}{{ part.size !== undefined ? ` · ${formatBytes(part.size)}` : '' }}</span>
    </span>
    <RiEyeLine v-if="opens" size="16" class="ml-1 shrink-0 text-muted-foreground" />
    <RiDownload2Line v-else size="16" class="ml-1 shrink-0 text-muted-foreground" />
  </component>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger } from 'reka-ui'
import { RiCloseLine, RiDownload2Line, RiEyeLine, RiFileLine } from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { videoType } from '@/lib/file-links'
import { formatBytes } from '@/lib/format'
import { useAppService } from '@/services/app'
import type { MessagePart } from '@/services/messages'

import VideoView from '@/components/chat/VideoView.vue'

const props = defineProps<{
  part: Extract<MessagePart, { type: 'media' }>
}>()

const viewing = ref(false)

const app = useAppService()
const thread = useThreadId()
const threadId = computed(() => thread?.value ?? null)

const isImage = computed(() => props.part.mimeType.startsWith('image/'))
const isVideo = computed(() => props.part.mimeType.startsWith('video/') || Boolean(videoType(props.part.path ?? props.part.alt ?? '')))
/** Uploaded to the thread's folder: it opens in the file viewer, from there */
const opens = computed(() => Boolean(props.part.path && threadId.value))

const open = () => {
  if (opens.value) app.files.open(threadId.value!, props.part.path!)
}

/** "application/pdf" -> "PDF", falling back to the file extension */
const fileType = computed(() => {
  const subtype = props.part.mimeType.split('/')[1]
  if (subtype && subtype !== 'octet-stream') return subtype.split(/[.+-]/).at(-1)!.toUpperCase()
  return props.part.alt?.split('.').at(-1)?.toUpperCase() ?? 'File'
})
</script>
