<!--
 Text in a message. Agent replies render as markdown (raw HTML is escaped, see src/lib/markdown.ts);
 the user's own messages show exactly as typed.
 File paths in a reply are links: click to view the file (on the thread's node, wherever that is);
 right-click for more: show it in the file manager or open it in its app (when it's on this
 computer, in the desktop app), or copy its path. Images of files (`![](out.png)`) are read from
 there too, and open the same way; videos (`![](out.mp4)`) play in place (VideoView).
-->
<template>
  <!-- Its content is put there by `show`: markdown-it escapes HTML (html: false) -->
  <div v-if="markdown" ref="root" class="markdown" @click="onClick" @contextmenu="onContextMenu" />
  <p v-else class="text-[15px] leading-relaxed whitespace-pre-wrap">{{ text }}</p>

  <Teleport v-if="menu" to="body">
    <div class="fixed inset-0 z-50" @pointerdown="menu = null" @contextmenu.prevent="menu = null" />
    <div
      ref="menuEl"
      role="menu"
      class="fixed z-50 min-w-52 overflow-hidden rounded-xl border bg-popover p-1 text-sm text-popover-foreground shadow-lg"
      :style="{ left: `${menu.x}px`, top: `${menu.y}px` }"
      @keydown.esc="menu = null"
    >
      <p class="truncate px-2 pt-1 pb-1.5 font-mono text-xs text-muted-foreground" :title="menu.path">{{ menu.path }}</p>
      <button v-for="item in menuItems" :key="item.label" type="button" role="menuitem" class="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-accent" @click="run(item.action)">
        <component :is="item.icon" size="15" class="text-muted-foreground" />
        {{ item.label }}
      </button>
      <p v-if="menuError" class="px-2 py-1 text-xs text-destructive">{{ menuError }}</p>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, getCurrentInstance, h, nextTick, onBeforeUnmount, onMounted, ref, render, watch } from 'vue'
import { RiExternalLinkLine, RiEyeLine, RiFileCopyLine, RiFolderOpenLine } from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { renderMarkdownBlocks } from '@/lib/markdown'
import { patchBlocks, type ShownBlock } from '@/lib/patch-blocks'
import { useAppService } from '@/services/app'

import VideoView from '@/components/chat/VideoView.vue'

const props = withDefaults(defineProps<{
  text: string
  markdown?: boolean
}>(), {
  markdown: true,
})

const app = useAppService()
const threadId = useThreadId()

const blocks = computed(() => (props.markdown ? renderMarkdownBlocks(props.text) : []))

const fileLinkOf = (event: Event) => (event.target as HTMLElement | null)?.closest<HTMLElement>('a.file-link, img.file-image')

const root = ref<HTMLElement | null>(null)
let shownIn: HTMLElement | null = null
let shownBlocks: ShownBlock[] = []
const pictures = new Map<string, string>()
const appContext = getCurrentInstance()?.appContext
const videos = new Set<HTMLElement>()

/** Put the text in place, only touching the blocks that changed since last time: a streaming reply grows at its end */
const show = () => {
  if (root.value !== shownIn) {
    shownIn = root.value
    shownBlocks = []
  }
  if (!root.value) return
  shownBlocks = patchBlocks(root.value, blocks.value, shownBlocks)
  fill(root.value)
}

/**
 * Images of files, filled in from the thread's node once they're there, and again when a streaming
 * reply changes around them. One shown already shows straight away while Files checks it hasn't
 * changed (the agent may have drawn it again), and changes if it has
 */
const fill = (within: HTMLElement) => {
  // Players whose place is gone
  for (const place of videos) if (!within.contains(place)) unmountVideo(place)
  const id = threadId?.value
  if (!id) return
  for (const image of within.querySelectorAll<HTMLImageElement>('img.file-image:not([data-state])')) {
    const path = image.dataset.filePath
    if (!path) continue
    const known = pictures.get(path)
    if (known) image.src = known
    image.dataset.state = known ? 'done' : 'loading'
    app.files.image(id, path).then((url) => {
      pictures.set(path, url)
      if (image.src !== url) image.src = url
      image.dataset.state = 'done'
    }, (error: unknown) => {
      if (known) return
      image.dataset.state = 'error'
      image.title = `Couldn’t load ${path}: ${error instanceof Error ? error.message : String(error)}`
    })
  }
  // Videos of files: a player in each place the markdown left
  for (const place of within.querySelectorAll<HTMLElement>('span.file-video')) {
    const path = place.dataset.filePath
    if (!path || videos.has(place)) continue
    const player = h(VideoView, { threadId: id, path, caption: place.dataset.caption || undefined })
    player.appContext = appContext ?? null
    render(player, place)
    videos.add(place)
  }
}
const unmountVideo = (place: HTMLElement) => {
  render(null, place)
  videos.delete(place)
}

onMounted(show)
watch([blocks, root], show, { flush: 'post' })
onBeforeUnmount(() => [...videos].forEach(unmountVideo))

const onClick = (event: MouseEvent) => {
  const link = fileLinkOf(event)
  if (!link) return
  event.preventDefault()
  const path = link.dataset.filePath
  if (path && threadId?.value) app.files.open(threadId.value, path)
}

const menu = ref<{ x: number; y: number; path: string; local: boolean } | null>(null)
const menuEl = ref<HTMLElement | null>(null)
const menuError = ref('')

const onContextMenu = async (event: MouseEvent) => {
  const link = fileLinkOf(event)
  const written = link?.dataset.filePath
  if (!written || !threadId?.value) return
  event.preventDefault()
  const { path } = app.files.locate(threadId.value, written)
  menuError.value = ''
  menu.value = { x: event.clientX, y: event.clientY, path, local: app.files.isLocal(threadId.value) }
  // Kept on screen
  await nextTick()
  const box = menuEl.value?.getBoundingClientRect()
  if (box && menu.value) {
    menu.value.x = Math.max(8, Math.min(menu.value.x, window.innerWidth - box.width - 8))
    menu.value.y = Math.max(8, Math.min(menu.value.y, window.innerHeight - box.height - 8))
  }
  menuEl.value?.querySelector<HTMLElement>('[role=menuitem]')?.focus()
}

type Action = 'view' | 'reveal' | 'open' | 'copy'
const menuItems = computed(() => {
  if (!menu.value) return []
  return [
    { label: 'View', icon: RiEyeLine, action: 'view' as Action },
    ...(menu.value.local
      ? [
          { label: `Show in ${app.files.fileManager}`, icon: RiFolderOpenLine, action: 'reveal' as Action },
          { label: 'Open in its app', icon: RiExternalLinkLine, action: 'open' as Action },
        ]
      : []),
    { label: 'Copy path', icon: RiFileCopyLine, action: 'copy' as Action },
  ]
})

const run = async (action: Action) => {
  const current = menu.value
  const id = threadId?.value
  if (!current || !id) return
  try {
    if (action === 'view') app.files.open(id, current.path)
    else if (action === 'reveal') await app.files.reveal(id, current.path)
    else if (action === 'open') await app.files.openExternally(id, current.path)
    else await navigator.clipboard.writeText(current.path)
    menu.value = null
  } catch (error) {
    menuError.value = error instanceof Error ? error.message : String(error)
  }
}
</script>
