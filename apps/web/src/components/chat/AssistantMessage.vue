<!--
 What the agent did and said in one message.
  - Tool calls next to each other (and the thinking between them) fold into one line each
  - Once the turn is done, its steps fold behind one line ("Worked for 2m · edited 2 files, ran 4
    commands"), leaving the reply. Settings → Chat turns that off
  - Under the turn's last message: how it ended, and the files it changed
  - Above a turn the agent started itself (a background task it was watching woke it): that it did
  - A turn that only compacted the conversation is that compaction's line alone (and why it failed, if it did)
-->
<template>
  <div class="flex flex-col gap-3">
    <!-- No message of the user's starts this turn: say what did -->
    <p v-if="message.woken" class="flex items-center gap-2 text-sm text-muted-foreground">
      <RiPulseLine size="15" class="shrink-0" />
      Woken by a background task
    </p>

    <!-- A finished turn's steps, folded -->
    <div v-if="folded" class="flex flex-col">
      <button
        type="button"
        class="flex min-w-0 items-center gap-2 self-start rounded-lg py-1 pr-2 text-left text-sm text-muted-foreground transition-colors hover:text-foreground"
        :aria-expanded="workOpen"
        @click="workOpen = !workOpen"
      >
        <component :is="statusIcon" size="15" :class="cn('shrink-0', message.turn?.status === 'failed' && 'text-destructive')" />
        <span class="shrink-0">{{ workLabel }}</span>
        <span v-if="workSummary" class="truncate opacity-80">· {{ workSummary }}</span>
        <RiArrowRightSLine size="15" :class="cn('shrink-0 opacity-60 transition-transform duration-200', workOpen && 'rotate-90')" />
      </button>
      <div
        :class="cn(
          'grid transition-[grid-template-rows] duration-300 ease-smooth motion-reduce:transition-none',
          workOpen ? 'grid-rows-[1fr]' : 'grid-rows-[0fr]',
        )"
        :inert="!workOpen"
      >
        <div class="min-h-0 overflow-hidden">
          <div v-if="workOpen" class="mt-1 ml-[7px] flex flex-col gap-3 border-l-2 border-border pl-4">
            <MessageSegments :segments="workSegments" @approve="approve" @deny="deny" />
          </div>
        </div>
      </div>
    </div>

    <MessageSegments :segments="shownSegments" @approve="approve" @deny="deny" />

    <!-- How the turn ended: folded, the line above says how long; it still says why it stopped -->
    <TurnFooter v-if="footer" :turn="footer" :hide-duration="folded || message.compaction" />
    <TurnChanges v-if="showChanges && !message.compaction" :thread="thread" :turn-id="message.turnId!" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiArrowRightSLine, RiCheckboxCircleLine, RiCloseCircleLine, RiPulseLine, RiStopCircleLine } from '@remixicon/vue'

import { formatDuration } from '@/lib/format'
import { isShownImage, keepSame, replyStart, segment, summarizeWork, type Segment } from '@/lib/tool-summary'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { Message, MessagePart } from '@/services/messages'
import type { Thread } from '@/services/threads'

import MessageSegments from '@/components/chat/MessageSegments.vue'
import TurnChanges from '@/components/chat/TurnChanges.vue'
import TurnFooter from '@/components/chat/TurnFooter.vue'

const props = defineProps<{
  message: Message
  thread: Thread
}>()

const app = useAppService()

/** Where the reply starts: everything before it is the work */
const start = computed(() => replyStart(props.message.parts))
const folded = computed(() => Boolean(props.message.turnDone && app.settings.collapseFinishedWork.value && start.value > 0 && !props.message.compaction))
/** How the turn ended, when there's more to say than the line above does */
const footer = computed(() => {
  const turn = props.message.turn
  if (!turn) return undefined
  if (props.message.compaction) return turn.status === 'failed' && turn.error ? turn : undefined
  return folded.value && turn.status === 'completed' ? undefined : turn
})
const workOpen = ref(false)

/**
 * Parts that stay in sight when the work around them folds, above the reply: pictures, pages and
 * artifacts the agent showed, what meshd told the user (a thread rebuilt), and a secret or an answer it still waits for
 */
const staysShown = (part: MessagePart) => isShownImage(part) || part.type === 'page' || part.type === 'artifact' || part.type === 'notice'
  || ((part.type === 'secret' || part.type === 'question') && part.state === 'waiting')
const workSegments = computed(() => segment(props.message.parts.slice(0, start.value)).filter((entry) => !(entry.type === 'part' && staysShown(entry.part))))
const shownSegments = computed((before?: Segment[]): Segment[] => {
  if (!folded.value) return keepSame(segment(props.message.parts), before)
  const images = props.message.parts.slice(0, start.value).flatMap((part, index): Segment[] => (staysShown(part) ? [{ type: 'part', part, index }] : []))
  return keepSame([...images, ...segment(props.message.parts.slice(start.value), start.value)], before)
})

const workSummary = computed(() => summarizeWork(props.message.parts.slice(0, start.value)))
const workLabel = computed(() => {
  const turn = props.message.turn
  if (!turn) return 'Worked'
  const duration = formatDuration(turn.durationMs)
  return { completed: `Worked for ${duration}`, interrupted: `Stopped after ${duration}`, failed: `Failed after ${duration}` }[turn.status]
})
const statusIcon = computed(() => ({ completed: RiCheckboxCircleLine, interrupted: RiStopCircleLine, failed: RiCloseCircleLine })[props.message.turn?.status ?? 'completed'])

/** The files a turn changed, when it ran anything that could change them */
const showChanges = computed(() => Boolean(
  props.message.turn && props.message.turnId && app.settings.showTurnChanges.value
  && props.thread.meta && props.message.parts.some((part) => part.type === 'tool' && (part.kind === 'edit' || part.kind === 'command')),
))

const approve = (index: number) => app.messages.approveTool(props.message.id, index)
const deny = (index: number) => app.messages.denyTool(props.message.id, index)
</script>
