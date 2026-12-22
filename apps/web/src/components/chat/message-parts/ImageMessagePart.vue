<!--
 An image from the agent's side: one it made (Codex's image generation), one it looked at (a file it
 read), or one a tool gave it (a screenshot). The file is on the thread's node and read with fs.read.
  - Made, or from a tool: shown large, with what it was made from under it
  - Looked at: a small thumbnail with the file's name
  - Being made: a placeholder that shimmers; failed: why
 Click to open it in the file viewer, full size, where it can also be shown in the file manager.
-->
<template>
  <figure :class="cn('flex max-w-full flex-col gap-1.5 self-start', small ? 'w-auto' : 'w-full max-w-md')">
    <div
      v-if="part.state === 'working'"
      class="grid aspect-square w-full max-w-md place-items-center rounded-xl border bg-muted motion-safe:animate-pulse"
      role="status"
    >
      <span class="flex items-center gap-2 text-sm text-muted-foreground">
        <RiImageAiLine size="16" />
        Making the image…
      </span>
    </div>

    <div
      v-else-if="part.state === 'error' || failed"
      class="flex items-center gap-2 rounded-xl border border-dashed px-3 py-2.5 text-sm text-muted-foreground"
    >
      <RiImageLine size="16" class="shrink-0" />
      <span>{{ part.error ?? failed }}</span>
    </div>

    <button
      v-else
      type="button"
      :class="cn(
        'group relative overflow-hidden rounded-xl border bg-muted text-left transition hover:opacity-95 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30',
        small ? 'flex items-center gap-2.5 p-1.5 pr-3' : 'block',
      )"
      :aria-label="`Open ${name}`"
      @click="open"
    >
      <span v-if="!url" :class="cn('block bg-muted motion-safe:animate-pulse', small ? 'size-12 rounded-lg' : 'aspect-square w-full max-w-md')" />
      <img
        v-else
        :src="url"
        :alt="part.caption ?? name"
        :class="small ? 'size-12 rounded-lg object-cover' : 'max-h-[28rem] w-full object-contain'"
      >
      <span v-if="small" class="flex min-w-0 flex-col">
        <span class="truncate text-sm">{{ name }}</span>
        <span class="text-xs text-muted-foreground">Looked at</span>
      </span>
    </button>

    <figcaption v-if="part.caption && !small" class="line-clamp-2 px-1 text-xs text-muted-foreground" :title="part.caption">
      {{ part.source === 'tool' ? `From ${part.caption}` : part.caption }}
    </figcaption>
  </figure>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RiImageAiLine, RiImageLine } from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { ImagePart } from '@/services/messages'

const props = defineProps<{
  part: ImagePart
}>()

const app = useAppService()
const threadId = useThreadId()

const url = ref<string | null>(null)
const failed = ref('')

const small = computed(() => props.part.source === 'viewed')
const name = computed(() => props.part.path?.split('/').at(-1) ?? 'image')

// Each on its own: one getter making an array of them would load it again with every event of any thread
watch([() => threadId?.value, () => props.part.path, () => props.part.state], async ([id, path, state]) => {
  url.value = null
  failed.value = ''
  if (!id || !path || state !== 'done') return
  try {
    const loaded = await app.files.image(id, path)
    if (props.part.path === path) url.value = loaded
  } catch (error) {
    failed.value = `Couldn’t load ${name.value}: ${error instanceof Error ? error.message : String(error)}`
  }
}, { immediate: true })

const open = () => {
  if (threadId?.value && props.part.path) app.files.open(threadId.value, props.part.path)
}
</script>
