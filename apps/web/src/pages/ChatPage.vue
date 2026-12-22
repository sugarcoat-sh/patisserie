<!--
 Chat page. The root of the scene.
  - No header: the sidebar shows thread name and status (mobile gets a floating ☰)
  - Conversation in a centred reading column: user messages as bubbles, agent replies as plain text
  - Empty states for "no thread" and "no messages yet"
 On mobile it originates the thread drawer: swipe right from the left edge, or tap ☰.
 Switching threads is app state (Threads service), not navigation; the column cross-fades.
-->
<template>
  <OriginGesture class="relative flex h-full flex-col bg-background" :gesture="openDrawerGesture">
    <!-- Mobile: open the thread drawer (the sidebar shows thread name and status on desktop) -->
    <Button
      v-if="!isDesktop"
      variant="ghost"
      size="icon"
      class="absolute top-[calc(0.75rem+env(safe-area-inset-top))] left-3 z-10 rounded-full bg-background/80 shadow-xs ring-1 ring-border backdrop-blur"
      aria-label="Open threads"
      @click="openDrawer"
    >
      <RiMenuLine size="18" />
    </Button>

    <!-- Top right: the agents this thread started, and (developer mode) its transcript -->
    <div v-if="thread" class="pointer-events-none absolute top-[calc(0.75rem+env(safe-area-inset-top))] right-3 z-10 flex items-start gap-2">
      <SubagentDock :thread="thread" />
      <TranscriptMenu v-if="app.settings.devMode.value" :thread-id="thread.id" class="pointer-events-auto" />
    </div>

    <!-- Conversation -->
    <div class="relative flex min-h-0 flex-1 flex-col">
      <Transition
        mode="out-in"
        enter-active-class="transition-opacity duration-150"
        leave-active-class="transition-opacity duration-100"
        enter-from-class="opacity-0"
        leave-to-class="opacity-0"
        @enter="(el) => scrollToEnd(el as HTMLElement)"
      >
        <!--
          pan-y: the browser only scrolls this vertically, so horizontal swipes reach the router (drawer gesture).
          select-text: the gesture area turns selection off for everything inside it; the conversation needs it back
        -->
        <div :key="thread?.id ?? 'none'" ref="scroller" data-scroller class="min-h-0 flex-1 touch-pan-y overflow-x-hidden overflow-y-auto select-text" @scroll="onScroll">
          <!-- One box around whatever shows, so its growing (history arriving, streamed text, images loading) can be watched -->
          <div ref="content" class="flex min-h-full flex-col">
            <!-- No thread selected -->
            <div v-if="!thread" class="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <span class="grid size-11 place-items-center rounded-xl bg-brand-soft text-brand">
                <RiSparkling2Fill size="22" />
              </span>
              <h2 class="text-base font-semibold">Pick a thread</h2>
              <p class="max-w-xs text-sm text-muted-foreground">
                Choose a thread from the list, or start a new one.
              </p>
            </div>

            <!-- A conversation that isn't on this device: its server has it. Shown after a moment, as it's usually here before then -->
            <div v-else-if="!messages.length && missing" class="flex flex-1 animate-late flex-col items-center justify-center gap-3 px-6 text-center" role="status">
              <span class="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
                <RiChat3Line size="22" />
              </span>
              <template v-if="!server || server.state === 'offline'">
                <h2 class="text-base font-semibold">This conversation isn’t on this device yet</h2>
                <p class="max-w-xs text-sm text-muted-foreground">It shows here once {{ server?.name ?? 'its server' }} can be reached.</p>
              </template>
              <p v-else class="text-sm text-muted-foreground"><span class="text-shimmer">Getting the conversation…</span></p>
            </div>

            <!-- Thread with no messages yet -->
            <div v-else-if="!messages.length" class="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <span class="grid size-11 place-items-center rounded-xl bg-muted text-muted-foreground">
                <RiChat3Line size="22" />
              </span>
              <h2 class="text-base font-semibold">Nothing here yet</h2>
              <p class="max-w-xs text-sm text-muted-foreground">
                Describe what you’d like the agent to do, and it’ll get started.
              </p>
              <button
                v-if="isDraft(thread)"
                type="button"
                class="mt-2 flex max-w-sm min-w-0 items-center gap-2 rounded-full bg-muted px-3 py-1.5 text-sm text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                :title="thread.scratch ? 'No folder: an empty one of its own' : thread.folder"
                @click="app.folders.openPicker(thread.id)"
              >
                <RiFolderForbidLine v-if="thread.scratch" size="15" class="shrink-0" />
                <RiFolder3Line v-else size="15" class="shrink-0" />
                <span class="truncate">{{ thread.scratch || thread.folder ? `${threadFolderName(thread)} on ${server?.name ?? 'the server'}` : 'Pick a folder' }}</span>
                <RiArrowDownSLine size="15" class="shrink-0" />
              </button>
            </div>

            <!-- Messages: full width up to the column (a flex item with auto margins would size to its content, and a wide table would push it off screen) -->
            <ol v-else class="mx-auto flex w-full max-w-3xl flex-col gap-8 px-4 pt-[calc(4.5rem+env(safe-area-inset-top))] pb-8 md:px-8 md:pt-10">
              <!-- Started by another thread's agent: the way back to it -->
              <li v-if="parent" class="-mb-4">
                <button
                  type="button"
                  class="flex max-w-full items-center gap-1.5 rounded-full bg-muted px-3 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  @click="parent.thread && app.threads.select(parent.thread.id)"
                >
                  <RiCornerLeftUpLine size="13" class="shrink-0" />
                  <span class="truncate">Started by {{ parent.thread ? `“${parent.thread.name}”` : 'another thread' }}{{ parent.notify ? ' · reports back to it' : '' }}</span>
                </button>
              </li>
              <li
                v-for="message in messages"
                :key="message.id"
                :class="message.role === 'user' ? 'flex flex-col items-end gap-2' : 'flex flex-col gap-3'"
              >
                <template v-if="message.role === 'user'">
                  <!-- User attachments above the bubble -->
                  <div v-if="message.parts.some((part) => part.type === 'media')" class="flex max-w-[85%] flex-wrap justify-end gap-2">
                    <template v-for="(part, index) in message.parts" :key="index">
                      <MediaMessagePart v-if="part.type === 'media'" :part="part" />
                    </template>
                  </div>

                  <!-- User: soft bubble on the right, text exactly as typed -->
                  <div
                    v-if="message.parts.some((part) => part.type === 'text')"
                    :class="['max-w-[85%] rounded-2xl rounded-br-md bg-secondary px-4 py-2.5 text-secondary-foreground', message.queued && 'opacity-60']"
                  >
                    <template v-for="(part, index) in message.parts" :key="index">
                      <TextMessagePart v-if="part.type === 'text'" :text="part.text" :markdown="false" />
                    </template>
                  </div>

                  <!-- In the outbox: sent once the server can be reached -->
                  <span v-if="message.queued" class="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <RiTimeLine size="13" />
                    {{ online ? 'Waiting for the server' : 'Offline' }} · sends when it can
                    <button type="button" class="ml-1 font-medium hover:text-foreground" @click="editQueued(message.id)">Edit</button>
                    <button type="button" class="font-medium hover:text-foreground" @click="app.messages.unqueue(message.threadId, message.id)">Remove</button>
                  </span>
                </template>

                <!-- Agent: full column width; steps grouped, and folded once the turn is done -->
                <AssistantMessage v-else :message="message" :thread="thread" />
              </li>
              <!-- Where the agent is with the latest message: one line that moves through the stages -->
              <li v-if="progress">
                <TurnProgress :progress="progress" :harness="thread.meta?.harness" />
              </li>
            </ol>
          </div>
        </div>
      </Transition>

      <!-- Scrolled up from the latest message: the way back down -->
      <Transition
        enter-active-class="transition duration-150"
        leave-active-class="transition duration-100"
        enter-from-class="translate-y-1 opacity-0"
        leave-to-class="translate-y-1 opacity-0"
      >
        <Button
          v-if="thread && messages.length && awayFromEnd"
          variant="outline"
          size="icon"
          class="absolute bottom-3 left-1/2 z-10 -translate-x-1/2 rounded-full bg-background/90 shadow-md backdrop-blur"
          aria-label="Scroll to bottom"
          title="Scroll to bottom"
          @click="jumpToEnd"
        >
          <RiArrowDownLine size="18" />
        </Button>
      </Transition>
    </div>

    <!-- Composer, aligned with the message column -->
    <div v-if="thread" class="shrink-0 pb-[calc(0.5rem+env(safe-area-inset-bottom))] md:pb-4">
      <div class="mx-auto max-w-3xl px-3 md:px-8">
        <!-- A little more room under these than they need, for what sits on the composer's top edge (a compaction to come) -->
        <p v-if="failure" class="mb-3 px-1 text-sm text-destructive">{{ failure }}</p>
        <!-- The thread moved on while this was being written: the user decides what happens to it -->
        <div v-if="unsent" class="mb-3 flex flex-wrap items-center gap-2 rounded-xl border bg-card px-3 py-2 text-sm">
          <span class="min-w-0 flex-1 text-muted-foreground">
            {{ unsentReasons[unsent.reason] }}
            <span v-if="unsentText" class="block truncate text-foreground">“{{ unsentText }}”</span>
          </span>
          <Button variant="ghost" size="sm" @click="app.messages.takeUnsent(thread.id)">Discard</Button>
          <Button variant="ghost" size="sm" @click="editUnsent">Edit</Button>
          <Button size="sm" @click="app.messages.resend(thread.id)">{{ resendLabels[unsent.reason] }}</Button>
        </div>
        <MessageComposer :thread="thread" />
      </div>
    </div>
  </OriginGesture>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, provide, ref, watch } from 'vue'
import { OriginGesture, forward, gesture, originView, useOrigin } from '@native-vue-router/core'
import { RiArrowDownLine, RiArrowDownSLine, RiChat3Line, RiCornerLeftUpLine, RiFolder3Line, RiFolderForbidLine, RiMenuLine, RiSparkling2Fill, RiTimeLine } from '@remixicon/vue'
import { threadFolderName } from '@/lib/thread-grouping'

import { useAppService } from '@/services/app'
import TranscriptMenu from '@/components/chat/TranscriptMenu.vue'
import { isDraft } from '@/services/threads'
import { threadDrawerOpen } from '@/motions'
import { pageActiveKey } from '@/lib/page'
import { threadIdKey } from '@/lib/chat-context'

import { Button } from '@/components/ui/button'
import MessageComposer from '@/components/chat/MessageComposer.vue'
import TextMessagePart from '@/components/chat/message-parts/TextMessagePart.vue'
import MediaMessagePart from '@/components/chat/message-parts/MediaMessagePart.vue'
import AssistantMessage from '@/components/chat/AssistantMessage.vue'
import SubagentDock from '@/components/chat/SubagentDock.vue'
import TurnProgress from '@/components/chat/TurnProgress.vue'
import ThreadDrawerView from '@/pages/ThreadDrawerView.vue'

const origin = useOrigin()
const app = useAppService()
const { isDesktop } = app.settings

// Floating UI on this page closes as soon as the page stops being the active one
const pageActive = computed(() =>
  origin.scene.nodes.value.find((node) => node.key === origin.nodeKey)?.state === 'active',
)
provide(pageActiveKey, pageActive)

const thread = computed(() => app.threads.activeThread.value)
// File links deep in the conversation open on this thread's node
provide(threadIdKey, computed(() => thread.value?.id ?? null))
/** The thread whose agent started this one, if one did */
const parent = computed(() => {
  const link = thread.value?.meta?.parent
  return link ? { thread: app.threads.get(link.threadId), notify: link.notify } : null
})
const messages = computed(() => thread.value ? app.messages.activePath(thread.value.id) : [])
const missing = computed(() => Boolean(thread.value && app.messages.missing(thread.value.id)))
const server = computed(() => thread.value ? app.servers.get(thread.value.serverId) : undefined)
const failure = computed(() => thread.value ? app.messages.failures.value[thread.value.id] : undefined)
const unsent = computed(() => thread.value ? app.messages.unsent.value[thread.value.id] : undefined)
const progress = computed(() => thread.value ? app.messages.progress(thread.value.id) : null)
const unsentReasons = {
  stale: 'The agent moved on before your message arrived.',
  turn_ended: 'The turn ended before your message could steer it.',
  failed: 'Your message wasn’t sent.',
} as const
const resendLabels = { stale: 'Resend', turn_ended: 'Send as new turn', failed: 'Try again' } as const
const unsentText = computed(() => unsent.value?.parts.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join(' ') ?? '')

/** Back into the composer, to change before sending */
const editUnsent = () => {
  const threadId = thread.value!.id
  const text = app.messages.takeUnsent(threadId).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n')
  app.composer.for(threadId).draft = text
}

/** A queued message back into the composer, out of the outbox */
const editQueued = (messageId: string) => {
  const threadId = thread.value!.id
  const text = app.messages.unqueue(threadId, messageId).flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n\n')
  app.composer.for(threadId).draft = text
}

/** Whether this device is online, for what a queued message is waiting on */
const online = ref(navigator.onLine)
const updateOnline = () => (online.value = navigator.onLine)
onMounted(() => {
  window.addEventListener('online', updateOnline)
  window.addEventListener('offline', updateOnline)
})
onUnmounted(() => {
  window.removeEventListener('online', updateOnline)
  window.removeEventListener('offline', updateOnline)
})

// Open conversations at the latest message, and stay there as the conversation grows (history
// arriving after the switch or on launch, new messages, streamed text, images loading) until the
// user scrolls up to read something. Only switching threads, opening the app, or the button puts
// it back at the end; focusing the window or the composer doesn't move it.
const scroller = ref<HTMLElement | null>(null)
const content = ref<HTMLElement | null>(null)
/** Whether the conversation keeps itself scrolled to the end */
const following = ref(true)
/** Scrolled far enough up that the way back down is worth showing */
const awayFromEnd = ref(false)
/** Within this of the end counts as there, for picking following back up */
const FOLLOW_SLACK_PX = 120
/** Further than this from the end shows the button */
const AWAY_PX = 200
let lastTop = 0

const distanceFromEnd = (el: HTMLElement) => el.scrollHeight - el.scrollTop - el.clientHeight
const scrollToEnd = (el: HTMLElement) => {
  el.scrollTop = el.scrollHeight
  lastTop = el.scrollTop
  awayFromEnd.value = false
}

// Only scrolling up stops following. The conversation growing under the reader moves the end away
// without moving scrollTop, so distance alone would mistake a big chunk of history for the user
// having left; and at the very end (where shrinking content clamps it) it's always following
const onScroll = () => {
  const el = scroller.value
  if (!el) return
  const distance = distanceFromEnd(el)
  if (distance <= 2) following.value = true
  else if (el.scrollTop < lastTop - 1) following.value = false
  else if (distance <= FOLLOW_SLACK_PX) following.value = true
  lastTop = el.scrollTop
  awayFromEnd.value = distance > AWAY_PX
}

/** Back to the latest message, and following again */
const jumpToEnd = () => {
  following.value = true
  awayFromEnd.value = false
  scroller.value?.scrollTo({ top: scroller.value.scrollHeight, behavior: 'smooth' })
}

// A different thread opens at its end, however far up the last one was read
watch(() => thread.value?.id, () => {
  following.value = true
  awayFromEnd.value = false
})

// Whenever the conversation or its viewport changes size: keep to the end while following,
// otherwise just update whether the button shows
const resized = () => {
  const el = scroller.value
  if (!el) return
  if (following.value) scrollToEnd(el)
  else awayFromEnd.value = distanceFromEnd(el) > AWAY_PX
}
const resizes = new ResizeObserver(resized)
// The scroller is replaced on every thread switch (the cross-fade), so watch whichever is current
watch([scroller, content], ([el, inner], _, onCleanup) => {
  if (el) resizes.observe(el)
  if (inner) resizes.observe(inner)
  onCleanup(() => {
    if (el) resizes.unobserve(el)
    if (inner) resizes.unobserve(inner)
  })
}, { flush: 'post' })
onMounted(() => {
  if (scroller.value) scrollToEnd(scroller.value)
})
onUnmounted(() => resizes.disconnect())

// Mobile thread drawer
const drawerView = () => originView(ThreadDrawerView, undefined, { key: 'thread-drawer', name: 'Threads' })

// Mobile only: starts within the left edge strip, so normal horizontal content stays usable
const openDrawerGesture = gesture.from
  // Touch only: a mouse dragging sideways is selecting text
  .when(({ event, point, bounds }) => !isDesktop.value && event.pointerType !== 'mouse' && point.localX <= Math.max(24, bounds.width * 0.7))
  .to.right()
  .navigate(() => forward(drawerView()))
  .animate(threadDrawerOpen)

const openDrawer = () => {
  void origin.perform(forward(drawerView(), threadDrawerOpen))
}
</script>
