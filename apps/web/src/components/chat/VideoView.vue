<!--
 A video file on a thread's node, played inline: in a reply (`![demo](out/demo.mp4)`), in the file
 viewer, or attached to the user's message. It's read with fs.read a piece at a time (see
 Files.video), so it works wherever the thread runs.
  - Small enough: loads straight away, with how far it's got
  - Bigger: waits for a click, saying how big it is, so a long recording isn't pulled to a phone unasked
  - Can't be read (gone, too big, an old server): says why, with a way to try again
-->
<template>
  <figure :class="cn('flex max-w-full flex-col gap-1.5', props.class)">
    <video
      v-if="url"
      :src="url"
      controls
      playsinline
      preload="metadata"
      :aria-label="caption || name"
      :class="cn('max-w-full rounded-xl border bg-black', fill ? 'max-h-full' : 'max-h-[28rem]')"
    />

    <div
      v-else-if="failed"
      class="flex items-center gap-2 rounded-xl border border-dashed px-3 py-2.5 text-sm text-muted-foreground"
    >
      <RiFilmLine size="16" class="shrink-0" />
      <span class="min-w-0 flex-1">{{ failed }}</span>
      <button v-if="!tooBig" type="button" class="shrink-0 font-medium text-foreground hover:underline" @click="load">Try again</button>
    </div>

    <button
      v-else
      type="button"
      class="flex aspect-video w-72 max-w-full flex-col items-center justify-center gap-2 rounded-xl border bg-muted text-sm text-muted-foreground transition-colors hover:bg-accent disabled:cursor-default disabled:hover:bg-muted"
      :disabled="loading !== null || size === null"
      :aria-label="`Play ${name}`"
      @click="load"
    >
      <span class="grid size-11 place-items-center rounded-full bg-background/80 text-foreground shadow-sm">
        <RiPlayFill size="20" />
      </span>
      <span v-if="loading" class="flex w-40 flex-col items-center gap-1.5">
        <span class="h-1 w-full overflow-hidden rounded-full bg-background">
          <span class="block h-full rounded-full bg-brand transition-[width]" :style="{ width: `${percent}%` }" />
        </span>
        <span class="tabular-nums">Loading {{ formatBytes(loading.loaded.value) }}{{ size ? ` of ${formatBytes(size)}` : '' }}</span>
      </span>
      <span v-else-if="size !== null" class="max-w-full truncate px-3">{{ name }} · {{ formatBytes(size) }}</span>
      <span v-else class="motion-safe:animate-pulse">Video</span>
    </button>

    <figcaption v-if="caption" class="line-clamp-2 px-1 text-xs text-muted-foreground" :title="caption">{{ caption }}</figcaption>
  </figure>
</template>

<script setup lang="ts">
import { computed, onMounted, ref, shallowRef } from 'vue'
import { RiFilmLine, RiPlayFill } from '@remixicon/vue'

import { formatBytes } from '@/lib/format'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import { VIDEO_LIMIT, type VideoLoad } from '@/services/files'

const props = defineProps<{
  threadId: string
  /** On the thread's node: absolute, or relative to its folder */
  path: string
  caption?: string
  /** When it's known already (an attachment's), so it needn't be asked */
  knownSize?: number
  /** Fill the space it's given (the file viewer), rather than keep to a reply's height */
  fill?: boolean
  /** Ask whether the file has changed however recently it was read (the file viewer: opened to see it as it is) */
  fresh?: boolean
  class?: string
}>()

/** Up to this, a video loads without being asked */
const AUTOLOAD = 32 * 1024 * 1024

const app = useAppService()

const name = computed(() => props.path.split('/').at(-1) ?? 'video')
const size = ref<number | null>(props.knownSize ?? null)
const loading = shallowRef<VideoLoad | null>(null)
const url = ref<string | null>(null)
const failed = ref('')

const tooBig = computed(() => (size.value ?? 0) > VIDEO_LIMIT)

const percent = computed(() => {
  const total = loading.value?.size.value ?? size.value
  return total ? Math.min(100, (100 * (loading.value?.loaded.value ?? 0)) / total) : 0
})

const load = async () => {
  failed.value = ''
  const video = app.files.video(props.threadId, props.path, props.fresh ? { maxAge: 0 } : {})
  loading.value = video
  try {
    url.value = await video.url
  } catch (error) {
    failed.value = error instanceof Error ? error.message : String(error)
  } finally {
    loading.value = null
  }
}

onMounted(async () => {
  // Read already, or uploaded from here: no need to ask
  if (app.files.videoAtHand(props.threadId, props.path)) return void load()
  try {
    size.value ??= await app.files.size(props.threadId, props.path)
  } catch (error) {
    failed.value = `Couldn’t open ${name.value}: ${error instanceof Error ? error.message : String(error)}`
    return
  }
  if (tooBig.value) failed.value = `Too big to play here (${formatBytes(size.value)})`
  else if (size.value <= AUTOLOAD) void load()
})
</script>
