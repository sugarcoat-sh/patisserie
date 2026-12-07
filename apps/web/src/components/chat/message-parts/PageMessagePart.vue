<!--
 A page the agent showed (`meshd show-page`): a chart, an interactive demo, a mockup. Its HTML is a
 file on the thread's node, run here in a frame sandboxed to an origin of its own (src/lib/page-frame.ts),
 in the app's colours, and as tall as the page up to a point, past which it scrolls inside.
  - Full screen: the page over the whole window (Escape or the backdrop closes it)
  - Reload starts it over; the code icon opens its HTML in the file viewer
  - A link it has opens outside the app, and only straight after a click in it. A message it offers
    the agent (`window.patisserie.send`) waits here for the user to send it, or not; it can't be
    changed while it waits
  - A page that navigates its frame away (to send something out, say) is taken down at once
-->
<template>
  <figure class="flex w-full flex-col gap-2">
    <div v-if="expanded" class="fixed inset-0 z-40 bg-black/40" aria-hidden="true" @click="expanded = false" />
    <div
      :class="cn(
        'flex flex-col overflow-hidden rounded-xl border bg-background',
        expanded && 'fixed inset-2 z-50 shadow-2xl sm:inset-6',
      )"
      :role="expanded ? 'dialog' : undefined"
      :aria-label="expanded ? title : undefined"
    >
      <div class="flex items-center gap-1 border-b py-1 pr-1 pl-3 text-sm">
        <RiWindowLine size="15" class="mr-1 shrink-0 text-muted-foreground" />
        <span class="min-w-0 flex-1 truncate" :title="title">{{ title }}</span>
        <Button v-if="html" variant="ghost" size="icon-sm" aria-label="Reload the page" title="Reload" @click="reload">
          <RiRefreshLine />
        </Button>
        <Button v-if="part.path" variant="ghost" size="icon-sm" aria-label="Show its HTML" title="HTML" @click="openSource">
          <RiCodeSSlashLine />
        </Button>
        <Button v-if="html && !stopped" variant="ghost" size="icon-sm" :aria-label="expanded ? 'Exit full screen' : 'Full screen'" :title="expanded ? 'Exit full screen' : 'Full screen'" @click="expanded = !expanded">
          <RiFullscreenExitLine v-if="expanded" />
          <RiFullscreenLine v-else />
        </Button>
      </div>

      <p v-if="part.state === 'error' || failed" class="flex items-center gap-2 px-3 py-2.5 text-sm text-muted-foreground">
        {{ part.error ?? failed }}
      </p>
      <p v-else-if="stopped" class="flex items-center gap-2 px-3 py-2.5 text-sm text-muted-foreground">
        <RiErrorWarningLine size="16" class="shrink-0 text-status-attention" />
        The page tried to go to another address, so it was stopped. Reload to run it again.
      </p>
      <div v-else-if="!html" class="h-40 bg-muted motion-safe:animate-pulse" role="status" aria-label="Loading the page" />
      <!-- The frame goes in here: see `mount` -->
      <div v-else ref="host" :class="cn(expanded && 'flex-1')" :style="expanded ? undefined : { height: `${height}px` }" />
    </div>

    <div v-if="offer" class="flex flex-col gap-2 rounded-lg border border-status-attention/50 bg-status-attention/5 px-3 py-2.5 text-sm">
      <p class="flex items-center gap-2 text-muted-foreground">
        <RiChatForwardLine size="16" class="shrink-0 text-status-attention" />
        The page offers to send the agent:
      </p>
      <p class="max-h-48 overflow-auto rounded-md bg-muted px-2.5 py-1.5 whitespace-pre-wrap">{{ offer }}</p>
      <div class="flex flex-wrap items-center gap-2">
        <span v-if="sendError" class="flex-1 text-destructive">{{ sendError }}</span>
        <div class="ml-auto flex gap-2">
          <Button variant="outline" size="sm" @click="offer = null">Don’t send</Button>
          <Button size="sm" @click="send">
            <RiSendPlaneLine />
            Send
          </Button>
        </div>
      </div>
    </div>
  </figure>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { RiChatForwardLine, RiCodeSSlashLine, RiErrorWarningLine, RiFullscreenExitLine, RiFullscreenLine, RiRefreshLine, RiSendPlaneLine, RiWindowLine } from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { frameMessage, pageDocument, readTheme } from '@/lib/page-frame'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { PagePart } from '@/services/messages'

import { Button } from '@/components/ui/button'

const props = defineProps<{
  part: PagePart
}>()

/** How tall the frame starts, and the most it grows to before the page scrolls inside it */
const START_HEIGHT = 160
const MAX_HEIGHT = 640

const app = useAppService()
const threadId = useThreadId()

const html = ref<string | null>(null)
const failed = ref('')
const host = ref<HTMLDivElement | null>(null)
const frame = shallowRef<HTMLIFrameElement | null>(null)
const height = ref(START_HEIGHT)
const expanded = ref(false)
/** Bumped to start the page over */
const generation = ref(0)
/** A message the page offers to send the agent, waiting for the user */
const offer = ref<string | null>(null)
const sendError = ref('')

const title = computed(() => props.part.title || props.part.path?.split('/').at(-1) || 'Page')

watch(() => [threadId?.value, props.part.path, props.part.state] as const, async ([id, path, state]) => {
  html.value = null
  failed.value = ''
  if (!id || !path || state !== 'done') return
  try {
    const loaded = await app.files.page(id, path)
    if (props.part.path === path) html.value = loaded
  } catch (error) {
    failed.value = `Couldn’t load the page: ${error instanceof Error ? error.message : String(error)}`
  }
}, { immediate: true })

/**
 * How often the frame has loaded. Its page loads once (from srcdoc); a second load means it went to
 * another address by itself, which nothing else stops, so it's taken down
 */
let loads = 0
const stopped = ref(false)
const onLoad = () => {
  loads++
  if (loads <= 1) return
  stopped.value = true
  expanded.value = false
  offer.value = null
}

/**
 * Make the frame, here rather than in the template: its page has to be set before it's in the
 * document. Set after, a frame loads twice (about:blank first), and the second load would look like
 * the page going elsewhere. It starts in the app's theme as it is; later changes are sent to it
 */
const mount = () => {
  frame.value?.remove()
  frame.value = null
  loads = 0
  if (!host.value || html.value === null) return
  const created = document.createElement('iframe')
  created.setAttribute('sandbox', 'allow-scripts')
  created.setAttribute('referrerpolicy', 'no-referrer')
  created.setAttribute('allow', '')
  created.title = title.value
  created.className = 'block h-full w-full border-0'
  created.srcdoc = pageDocument(html.value, readTheme())
  created.addEventListener('load', onLoad)
  host.value.append(created)
  frame.value = created
}
watch([host, html, generation], mount, { flush: 'post' })

const reload = () => {
  stopped.value = false
  height.value = START_HEIGHT
  generation.value++
}

const openSource = () => {
  if (threadId?.value && props.part.path) app.files.open(threadId.value, props.part.path)
}

const send = async () => {
  const id = threadId?.value
  const text = offer.value
  if (!id || !text) return
  sendError.value = ''
  try {
    await app.messages.send(id, [{ type: 'text', text }], app.composer.options(id))
    offer.value = null
  } catch (error) {
    sendError.value = error instanceof Error ? error.message : String(error)
  }
}

/** What the page says, from its own frame only: anything else posting here is someone else */
const onMessage = (event: MessageEvent) => {
  if (!frame.value || event.source !== frame.value.contentWindow) return
  const message = frameMessage(event.data)
  if (!message) return
  switch (message.type) {
    case 'patisserie:size':
      height.value = Math.min(MAX_HEIGHT, Math.max(48, Math.ceil(message.height)))
      break
    case 'patisserie:open':
      // Only straight after a click in the page: it focuses the frame, and the browser shares the click
      // with the app (user activation, which opening a window uses up). A page can't send the user off by itself
      if (document.activeElement === frame.value && (navigator.userActivation?.isActive ?? true)) window.open(message.url, '_blank', 'noopener,noreferrer')
      break
    case 'patisserie:send':
      // One at a time, and fixed while it waits: a page mustn't change what the user is about to send
      if (offer.value !== null) break
      offer.value = message.text
      sendError.value = ''
      break
  }
}

/** The app's theme changed: the page follows */
const themeWatcher = new MutationObserver(() => {
  const next = readTheme()
  frame.value?.contentWindow?.postMessage({ type: 'patisserie:theme', theme: next }, '*')
})

const onKeydown = (event: KeyboardEvent) => {
  if (event.key === 'Escape' && expanded.value) expanded.value = false
}

onMounted(() => {
  window.addEventListener('message', onMessage)
  window.addEventListener('keydown', onKeydown)
  themeWatcher.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'style'] })
})
onBeforeUnmount(() => {
  window.removeEventListener('message', onMessage)
  window.removeEventListener('keydown', onKeydown)
  themeWatcher.disconnect()
})
</script>
