<!--
 Message composer for a thread.
  - Auto-growing input. Enter sends, Shift+Enter adds a line (on touch, Enter adds a line).
   16px text on touch so iOS doesn't zoom in when it's focused
  - Attachments: paperclip, drag-and-drop onto the composer, or paste
  - Options for the next message (ComposerOptions)
  - Dictation (DictationButton): what's said is typed at the caret as it's spoken. Sending waits for the last of it, Escape stops
  - Send becomes Stop while the agent is working
  - When the conversation is about to be compacted, a small chip sitting on its top edge, at the right
    ("Auto-compaction: 12 min"), out of the way of what's being written; the whole story in its tooltip.
    Its × says not to: calls off compacting before the cache expires, or keeps the agent from compacting
    by itself during the next message's turn
 Draft, attachments and options are per thread (Composer service), so switching threads keeps them.
-->
<template>
  <div
    ref="root"
    :class="cn(
      '@container relative rounded-2xl border bg-card shadow-sm transition-[border-color,box-shadow]',
      'focus-within:border-ring/50 focus-within:ring-4 focus-within:ring-ring/10',
      dragOver && 'border-ring ring-4 ring-ring/25',
    )"
    @dragenter.prevent="onDragOver"
    @dragover.prevent="onDragOver"
    @drop.prevent="onDrop"
  >
    <!-- Files dragged over the window: show that the composer takes them, and over it, that letting go attaches them -->
    <div
      v-if="draggingFiles"
      aria-hidden="true"
      :class="cn(
        'pointer-events-none absolute -inset-px z-10 flex items-center justify-center gap-2 rounded-2xl border-2 border-dashed text-sm font-medium backdrop-blur-sm transition-colors',
        dragOver ? 'border-ring bg-card/90 text-ring' : 'border-ring/50 bg-card/80 text-muted-foreground',
      )"
    >
      <RiAttachment2 size="18" :class="cn('transition-transform', dragOver && '-translate-y-0.5 scale-110')" />
      {{ dragOver ? 'Drop to attach' : 'Drop files here to attach' }}
    </div>

    <!-- The conversation is about to be compacted: a chip on the top edge, taking no room -->
    <div
      v-if="outlook"
      class="absolute top-0 right-4 z-10 flex -translate-y-1/2 items-center gap-1 rounded-full bg-background/85 py-0.5 pr-1 pl-2 text-[11px] text-muted-foreground shadow-xs ring-1 ring-border backdrop-blur"
      :title="outlookText"
      role="status"
    >
      <RiContractUpDownLine size="12" class="shrink-0" />
      <span class="whitespace-nowrap tabular-nums">{{ chipText }}</span>
      <button
        v-if="outlook.kind === 'planned' || outlook.skippable"
        type="button"
        class="grid size-4 shrink-0 place-items-center rounded-full transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
        :disabled="skipping"
        :aria-label="outlook.kind === 'auto' && state.noCompact ? 'Let it compact' : 'Don’t compact'"
        :title="outlook.kind === 'auto' && state.noCompact ? 'Let it compact' : 'Don’t compact'"
        @click="toggleCompaction"
      >
        <RiArrowGoBackLine v-if="outlook.kind === 'auto' && state.noCompact" size="10" />
        <RiCloseLine v-else size="11" />
      </button>
    </div>

    <!-- Attachments -->
    <ul v-if="state.attachments.length" class="flex flex-wrap gap-2 px-3 pt-3">
      <li
        v-for="attachment in state.attachments"
        :key="attachment.id"
        class="group/attachment relative flex h-12 max-w-56 items-center gap-2 rounded-lg bg-muted pr-3 pl-1.5 text-xs"
      >
        <span v-if="attachment.previewUrl && isVideo(attachment.file)" class="relative size-9 shrink-0">
          <!-- Its first frame, as a thumbnail -->
          <video :src="attachment.previewUrl" muted playsinline preload="metadata" class="size-9 rounded-md bg-black object-cover" aria-hidden="true" />
          <RiPlayFill size="14" class="absolute inset-0 m-auto text-white drop-shadow" />
        </span>
        <img
          v-else-if="attachment.previewUrl"
          :src="attachment.previewUrl"
          :alt="attachment.file.name"
          class="size-9 shrink-0 rounded-md object-cover"
        >
        <span v-else class="grid size-9 shrink-0 place-items-center rounded-md bg-background text-muted-foreground">
          <RiFileTextLine size="18" />
        </span>
        <span class="flex min-w-0 flex-col">
          <span class="truncate font-medium">{{ attachment.file.name }}</span>
          <span class="text-muted-foreground">{{ formatSize(attachment.file.size) }}</span>
        </span>
        <button
          type="button"
          class="absolute -top-1.5 -right-1.5 grid size-5 place-items-center rounded-full border bg-background text-muted-foreground opacity-0 shadow-xs transition group-hover/attachment:opacity-100 hover:text-foreground focus-visible:opacity-100 pointer-coarse:opacity-100"
          :aria-label="`Remove ${attachment.file.name}`"
          @click="app.composer.removeAttachment(thread.id, attachment.id)"
        >
          <RiCloseLine size="12" />
        </button>
      </li>
    </ul>

    <!-- Input -->
    <textarea
      ref="input"
      v-model="state.draft"
      rows="1"
      placeholder="Message the agent…"
      aria-label="Message"
      class="block max-h-60 min-h-[calc(1lh+1.125rem)] w-full resize-none bg-transparent px-4 pt-3.5 pb-1 text-[15px] leading-relaxed outline-none placeholder:text-muted-foreground pointer-coarse:text-base"
      @keydown.enter="onEnter"
      @keydown.esc="onEscape"
      @compositionstart="app.dictation.hold()"
      @compositionend="app.dictation.release()"
      @paste="onPaste"
    />

    <!-- Toolbar -->
    <div class="flex items-center gap-1 px-2 pb-2">
      <button
        type="button"
        :class="iconButtonClass"
        aria-label="Attach files"
        title="Attach files"
        @click="fileInput?.click()"
      >
        <RiAttachment2 size="18" />
      </button>
      <input ref="fileInput" type="file" multiple class="hidden" @change="onFilesPicked">

      <ComposerOptions :thread="thread" class="flex-1" />

      <DictationButton v-if="app.dictation.available" @start="dictate" @stop="app.dictation.finish()" />

      <!-- Send / Stop: typing while the agent works shows Send, which steers the running turn -->
      <button
        v-if="running && !canSend"
        type="button"
        class="grid size-9 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition hover:bg-primary/85"
        aria-label="Stop"
        title="Stop"
        @click="app.messages.stop(thread.id)"
      >
        <RiStopFill size="16" />
      </button>
      <button
        v-else
        type="button"
        class="grid size-9 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground transition hover:bg-primary/85 disabled:bg-muted disabled:text-muted-foreground"
        :disabled="!canSend || sending === thread.id"
        aria-label="Send"
        :title="serverOffline ? `${server?.name} is offline${waits ? ': sends once it’s back' : ''}` : noAgent ? 'No agent is signed in' : 'Send'"
        @click="send"
      >
        <RiArrowUpLine size="18" />
      </button>
    </div>
  </div>

  <!-- Under the composer: why it can't send, or a keyboard hint -->
  <p class="mt-2 px-2 text-center text-xs text-muted-foreground">
    <template v-if="skipError">
      <span class="text-destructive">{{ skipError }}</span>
    </template>
    <template v-else-if="app.dictation.errorIn(thread.id)">
      <span class="text-destructive" role="alert">{{ app.dictation.errorIn(thread.id) }}</span>
    </template>
    <template v-else-if="dictating">
      <span role="status">{{ dictationStatus }}</span>
    </template>
    <template v-else-if="serverOffline">
      {{ server?.name }} is offline. {{ waits ? 'What you send now goes once it’s back.' : 'Switch server, or wait for it to reconnect.' }}
    </template>
    <template v-else-if="noAgent">
      No agent is signed in on {{ server?.name }}. Sign in under Settings → Credentials.
    </template>
    <template v-else>
      <span class="pointer-coarse:hidden">Enter to send · Shift+Enter for a new line</span>
    </template>
  </p>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  RiArrowGoBackLine,
  RiArrowUpLine,
  RiAttachment2,
  RiCloseLine,
  RiContractUpDownLine,
  RiFileTextLine,
  RiPlayFill,
  RiStopFill,
} from '@remixicon/vue'

import { compactionOutlook, durationUntil, untilLabel } from '@/lib/context'
import { videoType } from '@/lib/file-links'
import { inTurn } from '@/lib/thread-status'
import { formatTokens } from '@/lib/usage'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import { HARNESS_NAMES } from '@/services/composer'
import type { MessagePart } from '@/services/messages'
import { isDraft, type Thread } from '@/services/threads'

import ComposerOptions from '@/components/chat/ComposerOptions.vue'
import DictationButton from '@/components/chat/DictationButton.vue'

const props = defineProps<{
  thread: Thread
}>()

const app = useAppService()

const state = computed(() => app.composer.for(props.thread.id))
const server = computed(() => app.servers.get(props.thread.serverId))
const serverOffline = computed(() => server.value?.state === 'offline')
/** A message to a thread that has started waits in the outbox for its server; a new one may do better on another */
const waits = computed(() => !isDraft(props.thread))
/** Connected, but none of its harnesses can run: nothing is signed in */
const noAgent = computed(() => {
  const info = server.value?.state === 'connected' ? server.value.info : null
  return Boolean(info && !info.harnesses.some((harness) => harness.installed && harness.authed))
})
/** There's a turn to stop, or to steer: not just something the agent left running in the background */
const running = computed(() => inTurn(props.thread))

const canSend = computed(() =>
  (!serverOffline.value || waits.value) && !noAgent.value && (state.value.draft.trim().length > 0 || state.value.attachments.length > 0),
)

// The conversation about to be compacted. What's said of times to come counts down
const now = ref(Date.now())
const ticker = setInterval(() => (now.value = Date.now()), 30_000)
onBeforeUnmount(() => clearInterval(ticker))
const outlook = computed(() => (props.thread.meta ? compactionOutlook(props.thread.meta, now.value) : null))
const outlookText = computed(() => {
  const value = outlook.value
  if (!value) return ''
  if (value.kind === 'planned') {
    return `Compacting the conversation ${untilLabel(value.at, now.value)}, before its cache expires, so your next message doesn’t read all ${formatTokens(value.tokens)} tokens in again.`
  }
  if (state.value.noCompact) return `Won’t compact during your next message${value.over ? ', though the context is full: the agent may run out of room' : ''}.`
  const agent = props.thread.meta ? HARNESS_NAMES[props.thread.meta.harness] : 'The agent'
  return value.over
    ? `Context is full: ${agent} will compact the conversation before it carries on.`
    : `Context is ${value.percent}% full: ${agent} will compact the conversation soon, likely during your next message.`
})
/** What the chip says: when, in a word or two */
const chipText = computed(() => {
  const value = outlook.value
  if (!value) return ''
  if (value.kind === 'planned') return `Auto-compaction: ${durationUntil(value.at, now.value)}`
  if (state.value.noCompact) return 'Auto-compaction: off for next message'
  return `Auto-compaction: ${value.over ? 'next message' : 'soon'}`
})
const skipping = ref(false)
const skipError = ref('')
watch(() => props.thread.id, () => (skipError.value = ''))
const toggleCompaction = async () => {
  const value = outlook.value
  if (!value) return
  skipError.value = ''
  if (value.kind === 'auto') {
    state.value.noCompact = !state.value.noCompact
    return
  }
  skipping.value = true
  try {
    await app.threads.setIdleCompaction(props.thread.id, 'skip')
  } catch (error) {
    skipError.value = `Couldn’t call off compacting: ${error instanceof Error ? error.message : String(error)}`
  } finally {
    skipping.value = false
  }
}

// Auto-grow the input to fit its text (capped by max-height, then it scrolls)
const input = ref<HTMLTextAreaElement | null>(null)
const resize = () => {
  const el = input.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${el.scrollHeight}px`
}
watch(() => state.value.draft, () => nextTick(resize))

// Also measure on mount, when the width changes (rotation, sidebar, drawer) and once fonts load,
// otherwise the browser's default one-row height can clip the text (notably on iOS)
let lastWidth = 0
const widthObserver = new ResizeObserver(([entry]) => {
  const width = entry?.contentRect.width ?? 0
  if (width === lastWidth) return
  lastWidth = width
  resize()
})
onMounted(() => {
  if (input.value) widthObserver.observe(input.value)
  resize()
  void document.fonts?.ready.then(resize)
})
onBeforeUnmount(() => widthObserver.disconnect())

// Focus the input when switching threads (not on touch, where it would pop the keyboard)
const coarsePointer = window.matchMedia('(pointer: coarse)')
const focusInput = () => {
  if (!coarsePointer.matches) input.value?.focus()
}
onMounted(focusInput)
watch(() => props.thread.id, () => nextTick(focusInput))

// Dictation: what's said goes into the draft of the thread it began in, wherever the user goes
const dictating = computed(() => app.dictation.in(props.thread.id))
const dictate = () => {
  const el = input.value
  void app.dictation.start(props.thread.id, el?.selectionStart, el?.selectionEnd)
  focusInput()
}
const dictationStatus = computed(() => {
  const keys = (text: string) => (coarsePointer.matches ? '' : ` · ${text}`)
  if (app.dictation.state.value === 'listening') return `Listening${keys('Enter to send · Esc to stop')}`
  return app.dictation.state.value === 'finishing' ? `Writing down the last of it${app.dictation.slow.value ? keys('Esc to skip that') : ''}` : 'Turning the microphone on…'
})
const stopDictating = () => void app.dictation.finish()
watch(() => props.thread.id, stopDictating)
onBeforeUnmount(() => {
  stopDictating()
  app.dictation.release()
})

// Vue sets the text once the caret has been lost to it: do it here first, with the caret where it was in what the user sees
watch(() => state.value.draft, (draft) => {
  const el = input.value
  if (!dictating.value || !el || el.value === draft) return
  const { selectionStart, selectionEnd, scrollHeight, scrollTop, clientHeight } = el
  const atBottom = scrollHeight - scrollTop - clientHeight < 32
  el.value = draft
  el.setSelectionRange(app.dictation.follow(selectionStart), app.dictation.follow(selectionEnd))
  void nextTick(() => {
    if (atBottom) el.scrollTop = el.scrollHeight
  })
}, { flush: 'sync' })

const onEscape = (event: KeyboardEvent) => {
  if (!dictating.value || event.isComposing) return
  event.preventDefault()
  if (app.dictation.state.value === 'finishing') app.dictation.giveUp()
  else stopDictating()
}

/** The thread whose message still waits for the last of what was said */
const sending = ref<string | null>(null)
const send = async () => {
  const { thread } = props
  if (sending.value === thread.id) return
  if (dictating.value) {
    const allowed = (!serverOffline.value || waits.value) && !noAgent.value
    sending.value = thread.id
    const whole = await app.dictation.finish()
    sending.value = null
    // Not without the end of it: that's for the user to see first
    if (!whole || !allowed) return
    // They may have gone to another thread meanwhile: it's sent all the same
    if (props.thread.id !== thread.id) return post(thread)
  }
  if (canSend.value) post(thread)
}

const post = (thread: Thread) => {
  app.dictation.dismissError()
  const { draft, attachments } = app.composer.for(thread.id)
  const parts: MessagePart[] = []
  if (draft.trim()) parts.push({ type: 'text', text: draft.trim() })
  for (const attachment of attachments) {
    parts.push({
      type: 'media',
      url: attachment.previewUrl ?? URL.createObjectURL(attachment.file),
      mimeType: attachment.file.type || videoType(attachment.file.name) || 'application/octet-stream',
      alt: attachment.file.name,
      size: attachment.file.size,
    })
  }

  if (parts.length === 0) return

  app.messages.send(thread.id, parts, app.composer.options(thread.id))
  app.composer.clear(thread.id)
}

// Enter sends; Shift+Enter, IME composition and touch keyboards insert a newline
const onEnter = (event: KeyboardEvent) => {
  if (event.shiftKey || event.isComposing || coarsePointer.matches) return
  event.preventDefault()
  void send()
}

// Attachments
const fileInput = ref<HTMLInputElement | null>(null)

const onFilesPicked = (event: Event) => {
  const target = event.target as HTMLInputElement
  if (target.files) app.composer.addFiles(props.thread.id, target.files)
  target.value = ''
}

const onPaste = (event: ClipboardEvent) => {
  const files = event.clipboardData?.files
  if (files?.length) app.composer.addFiles(props.thread.id, files)
}

// Drag-and-drop. While files are dragged anywhere over the window, the composer shows it takes them,
// so there's somewhere to aim; over the composer itself, it shows that letting go attaches them.
// Counting dragenters against dragleaves to know when the drag has gone isn't reliable (WebKit can
// skip a dragleave, e.g. for an element that re-rendered under the pointer, and the count then
// never gets back to 0), so instead: a dragover always follows a dragleave straight away while the
// drag is still over the page, so a dragleave that isn't followed by one means it left or was let go
const hasFiles = (event: DragEvent) => event.dataTransfer?.types.includes('Files') ?? false

const root = ref<HTMLElement | null>(null)
const draggingFiles = ref(false)
const dragOver = ref(false)
let leaving: ReturnType<typeof setTimeout> | undefined

const onWindowDrag = (event: DragEvent) => {
  if (!hasFiles(event)) return
  clearTimeout(leaving)
  draggingFiles.value = true
  dragOver.value = event.target instanceof Node && (root.value?.contains(event.target) ?? false)
}
const endDrag = () => {
  clearTimeout(leaving)
  draggingFiles.value = false
  dragOver.value = false
}
const onWindowDragLeave = () => {
  clearTimeout(leaving)
  leaving = setTimeout(endDrag, 100)
}
// The mouse only moves for the page once no drag holds it: if a drag's end went unnoticed, it's over now
const onWindowMouseMove = () => {
  if (draggingFiles.value) endDrag()
}

// Capturing, so nothing on the page that handles drags itself can keep them from us
const windowListeners = [
  ['dragenter', onWindowDrag],
  ['dragover', onWindowDrag],
  ['dragleave', onWindowDragLeave],
  ['drop', endDrag],
  ['dragend', endDrag],
  ['mousemove', onWindowMouseMove],
] as const
onMounted(() => {
  for (const [type, listener] of windowListeners) window.addEventListener(type, listener as EventListener, true)
})
onBeforeUnmount(() => {
  for (const [type, listener] of windowListeners) window.removeEventListener(type, listener as EventListener, true)
  clearTimeout(leaving)
})

// Say it's a copy, so the cursor shows the + of something being added rather than moved
const onDragOver = (event: DragEvent) => {
  if (hasFiles(event) && event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
}
const onDrop = (event: DragEvent) => {
  endDrag()
  if (event.dataTransfer?.files.length) app.composer.addFiles(props.thread.id, event.dataTransfer.files)
}

const isVideo = (file: File) => file.type.startsWith('video/') || Boolean(videoType(file.name))

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const iconButtonClass = 'grid size-9 shrink-0 place-items-center rounded-full text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground'
</script>
