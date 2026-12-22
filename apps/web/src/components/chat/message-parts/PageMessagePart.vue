<!--
 A page the agent showed (`meshd show-page`): a chart, an interactive demo, a mockup. Its HTML is a
 file on the thread's node, run here in a frame sandboxed to an origin of its own (src/lib/page-frame.ts),
 in the app's colours, and as tall as the page up to a point, past which it scrolls inside.
  - Versions: the agent showing the same file again makes a new version, which stands for the page
    from then on. Earlier ones fold to a line (they open again in place), and the arrows go between them
  - What the page saves (`window.patisserie.setState`) comes back when it loads again, here or on
    another device, and the agent is told of it with the next message
  - Full screen: the page over the whole window (Escape or the backdrop closes it)
  - Reload starts it over (from what it saved); the code icon opens its HTML in the file viewer
  - A link it has opens outside the app, and a message it has for the agent (`window.patisserie.send`)
    is sent as the user's, only straight after a click in it. Otherwise the message waits here for the
    user to send it, or not; it can't be changed while it waits
  - A page that navigates its frame away (to send something out, say) is taken down at once
-->
<template>
  <figure class="flex w-full flex-col gap-2">
    <!-- An earlier version: a line, which opens it again here -->
    <button
      v-if="!open"
      type="button"
      class="flex w-full items-center gap-2 rounded-xl border bg-background py-2 pr-2 pl-3 text-left text-sm transition-colors hover:bg-muted/50"
      :aria-label="`Show ${title}, version ${own + 1}`"
      @click="open = true"
    >
      <RiWindowLine size="15" class="shrink-0 text-muted-foreground" />
      <span class="min-w-0 flex-1 truncate">{{ title }}</span>
      <span class="shrink-0 text-xs text-muted-foreground">Version {{ own + 1 }} · newer below</span>
      <RiArrowDownSLine size="16" class="shrink-0 text-muted-foreground" />
    </button>

    <template v-else>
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
          <div v-if="versions.length > 1" class="flex shrink-0 items-center text-xs text-muted-foreground" role="group" aria-label="Versions">
            <Button variant="ghost" size="icon-sm" aria-label="Earlier version" title="Earlier version" :disabled="selected === 0" @click="select(selected - 1)">
              <RiArrowLeftSLine />
            </Button>
            <span class="text-center tabular-nums" aria-live="polite"><span class="sr-only sm:not-sr-only">Version </span>{{ selected + 1 }} of {{ versions.length }}</span>
            <Button variant="ghost" size="icon-sm" aria-label="Later version" title="Later version" :disabled="selected === versions.length - 1" @click="select(selected + 1)">
              <RiArrowRightSLine />
            </Button>
          </div>
          <Button v-if="html" variant="ghost" size="icon-sm" aria-label="Reload the page" title="Reload" @click="reload">
            <RiRefreshLine />
          </Button>
          <Button v-if="shown.path" variant="ghost" size="icon-sm" aria-label="Show its HTML" title="HTML" @click="openSource">
            <RiCodeSSlashLine />
          </Button>
          <Button v-if="html && !stopped" variant="ghost" size="icon-sm" :aria-label="expanded ? 'Exit full screen' : 'Full screen'" :title="expanded ? 'Exit full screen' : 'Full screen'" @click="expanded = !expanded">
            <RiFullscreenExitLine v-if="expanded" />
            <RiFullscreenLine v-else />
          </Button>
          <Button v-if="!latest && !expanded" variant="ghost" size="icon-sm" aria-label="Fold it away" title="Fold" @click="open = false">
            <RiArrowUpSLine />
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
        <div v-else ref="host" :class="cn('overflow-hidden', expanded && 'flex-1')" :style="expanded ? undefined : { height: `${height}px` }" />
      </div>

      <p v-if="sendError && !offer" class="text-sm text-destructive">Couldn’t send the page’s message: {{ sendError }}</p>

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
            <Button size="sm" @click="sendOffer">
              <RiSendPlaneLine />
              Send
            </Button>
          </div>
        </div>
      </div>
    </template>
  </figure>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import {
  RiArrowDownSLine, RiArrowLeftSLine, RiArrowRightSLine, RiArrowUpSLine, RiChatForwardLine, RiCodeSSlashLine, RiErrorWarningLine,
  RiFullscreenExitLine, RiFullscreenLine, RiRefreshLine, RiSendPlaneLine, RiWindowLine,
} from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { fillFrame, frameMessage, pageDocument, readTheme } from '@/lib/page-frame'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { PagePart, PageVersion } from '@/services/messages'

import { Button } from '@/components/ui/button'

const props = defineProps<{
  part: PagePart
}>()

/** How tall the frame starts, and the most it grows to before the page scrolls inside it */
const START_HEIGHT = 160
const MAX_HEIGHT = 640
/**
 * How tall the page is told its frame is until it says how tall it is itself. A page made to fill its
 * window (height: 100vh) is whatever it's told, so it's told a height worth filling, not START_HEIGHT
 */
const UNSIZED_HEIGHT = 480

const app = useAppService()
const threadId = useThreadId()

/** Every version of the page, and which is this one */
const versions = computed<PageVersion[]>(() => props.part.versions?.length ? props.part.versions : [props.part])
const own = computed(() => Math.max(0, versions.value.findIndex((version) => version.id === props.part.id)))
/** The latest version stands for the page; earlier ones fold away */
const latest = computed(() => own.value === versions.value.length - 1)
const open = ref(latest.value)
/** The version showing: this one, unless the user went to another */
const selected = ref(own.value)
const shown = computed(() => versions.value[selected.value] ?? props.part)

const html = ref<string | null>(null)
const failed = ref('')
const host = ref<HTMLDivElement | null>(null)
const frame = shallowRef<HTMLIFrameElement | null>(null)
/** The version the frame is running: what it saves is that version's */
let running: string | null = null
const height = ref(START_HEIGHT)
const expanded = ref(false)
/** Bumped to start the page over */
const generation = ref(0)
/** A message the page has for the agent, not from a click in it: waiting for the user */
const offer = ref<string | null>(null)
const sendError = ref('')

const title = computed(() => shown.value.title || shown.value.path?.split('/').at(-1) || props.part.title || 'Page')

// A newer version came: this one folds away, as it was
watch(latest, (isLatest) => {
  if (isLatest) return
  open.value = false
  expanded.value = false
  offer.value = null
  selected.value = own.value
})
watch(own, (index) => {
  if (!latest.value) selected.value = index
})

// Each on its own, not one getter making an array of them: that's a new array for every event of any
// thread, which would start the page over with each word of a reply, and with what it saves itself
watch([() => threadId?.value, () => shown.value.path, () => props.part.state, open], async ([id, path, state, isOpen]) => {
  html.value = null
  failed.value = ''
  if (!id || !path || state !== 'done' || !isOpen) return
  try {
    const loaded = await app.files.page(id, path)
    if (shown.value.path === path) html.value = loaded
  } catch (error) {
    if (shown.value.path !== path) return
    failed.value = `Couldn’t load the page: ${error instanceof Error ? error.message : String(error)}`
  }
}, { immediate: true })

/**
 * How often the frame has loaded. Its page loads once; a second load means it went to another address
 * by itself, which nothing else stops, so it's taken down. A frame that's moved in the document loads
 * again too, but in a new window, which a page can't give itself: that one starts over
 */
let loads = 0
let frameWindow: Window | null = null
const stopped = ref(false)
const onLoad = () => {
  if (frame.value?.contentWindow !== frameWindow) {
    mount()
    return
  }
  loads++
  if (loads <= 1) return
  stopped.value = true
  expanded.value = false
  offer.value = null
}

/** Lets go of what the frame's page was held in */
let release = () => {}

/**
 * Make the frame, here rather than in the template: its page has to be set before it's in the
 * document. Set after, a frame loads twice (about:blank first), and the second load would look like
 * the page going elsewhere. It starts in the app's theme as it is, and as the user left it; later
 * theme changes are sent to it
 */
const mount = () => {
  release()
  frame.value?.remove()
  frame.value = null
  frameWindow = null
  running = null
  loads = 0
  const id = threadId?.value
  if (!host.value || html.value === null || !id) return
  const version = shown.value
  const created = document.createElement('iframe')
  created.setAttribute('sandbox', 'allow-scripts')
  created.setAttribute('referrerpolicy', 'no-referrer')
  created.setAttribute('allow', '')
  created.title = title.value
  created.className = 'block h-full w-full border-0'
  if (!expanded.value) created.style.height = `${UNSIZED_HEIGHT}px`
  release = fillFrame(created, pageDocument(html.value, readTheme(), app.messages.pageState(id, version.id, version.saved)))
  created.addEventListener('load', onLoad)
  host.value.append(created)
  frame.value = created
  frameWindow = created.contentWindow
  running = version.id
}
watch([host, html, generation], mount, { flush: 'post' })

const restart = () => {
  stopped.value = false
  height.value = START_HEIGHT
}

const reload = () => {
  restart()
  generation.value++
}

const select = (index: number) => {
  if (index < 0 || index >= versions.value.length || index === selected.value) return
  restart()
  offer.value = null
  selected.value = index
}

const openSource = () => {
  if (threadId?.value && shown.value.path) app.files.open(threadId.value, shown.value.path)
}

const send = async (text: string) => {
  const id = threadId?.value
  if (!id) return
  sendError.value = ''
  try {
    await app.messages.send(id, [{ type: 'text', text }], app.composer.options(id))
    offer.value = null
  } catch (error) {
    sendError.value = error instanceof Error ? error.message : String(error)
  }
}

const sendOffer = () => {
  if (offer.value) void send(offer.value)
}

/**
 * Whether what the page asks comes of the user clicking in it just now: the click focuses the frame,
 * and the browser shares it with the app (user activation, for a few seconds). A page can't act for
 * the user by itself
 */
const fromClick = () => document.activeElement === frame.value && (navigator.userActivation?.isActive ?? true)

/**
 * When the page last sent a message straight away. A click is good for one: opening a window uses it
 * up, but sending doesn't, so a second within the click's few seconds waits for the user instead
 */
let sentAt = 0
const ACTIVATION_MS = 5_000

/** What the page says, from its own frame only: anything else posting here is someone else */
const onMessage = (event: MessageEvent) => {
  if (!frame.value || event.source !== frame.value.contentWindow) return
  const message = frameMessage(event.data)
  const id = threadId?.value
  if (!message || !id) return
  switch (message.type) {
    case 'patisserie:size':
      frame.value.style.height = ''
      height.value = Math.min(MAX_HEIGHT, Math.max(48, Math.ceil(message.height)))
      break
    case 'patisserie:open':
      // Opening a window uses the click up
      if (fromClick()) window.open(message.url, '_blank', 'noopener,noreferrer')
      break
    case 'patisserie:send':
      if (fromClick() && Date.now() - sentAt > ACTIVATION_MS) {
        sentAt = Date.now()
        void send(message.text)
        break
      }
      // One at a time, and fixed while it waits: a page mustn't change what the user is about to send
      if (offer.value !== null) break
      offer.value = message.text
      sendError.value = ''
      break
    case 'patisserie:state':
      if (running) app.messages.savePageState(id, running, message.state)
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
  release()
  window.removeEventListener('message', onMessage)
  window.removeEventListener('keydown', onKeydown)
  themeWatcher.disconnect()
})
</script>
