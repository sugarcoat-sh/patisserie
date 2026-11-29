<!--
 An attachment in a message.
  - Images: rounded thumbnail; click to view full screen (Esc / click to close)
  - Other files: a chip with the file name and type, which downloads it
-->
<template>
  <DialogRoot v-if="isImage" v-model:open="viewing">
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

  <a
    v-else
    :href="part.url"
    :download="part.alt ?? true"
    class="flex max-w-72 items-center gap-2.5 rounded-xl border bg-card py-2 pr-3.5 pl-2 transition-colors hover:bg-accent/50"
  >
    <span class="grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
      <RiFileLine size="18" />
    </span>
    <span class="flex min-w-0 flex-col">
      <span class="truncate text-sm font-medium">{{ part.alt ?? 'Attachment' }}</span>
      <span class="truncate text-xs text-muted-foreground">{{ fileType }}</span>
    </span>
    <RiDownload2Line size="16" class="ml-1 shrink-0 text-muted-foreground" />
  </a>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { DialogClose, DialogContent, DialogOverlay, DialogPortal, DialogRoot, DialogTitle, DialogTrigger } from 'reka-ui'
import { RiCloseLine, RiDownload2Line, RiFileLine } from '@remixicon/vue'

import type { MessagePart } from '@/services/messages'

const props = defineProps<{
  part: Extract<MessagePart, { type: 'media' }>
}>()

const viewing = ref(false)

const isImage = computed(() => props.part.mimeType.startsWith('image/'))

/** "application/pdf" -> "PDF", falling back to the file extension */
const fileType = computed(() => {
  const subtype = props.part.mimeType.split('/')[1]
  if (subtype && subtype !== 'octet-stream') return subtype.split(/[.+-]/).at(-1)!.toUpperCase()
  return props.part.alt?.split('.').at(-1)?.toUpperCase() ?? 'File'
})
</script>
