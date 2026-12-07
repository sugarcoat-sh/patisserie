<!--
 The agent asking the user something (Claude's AskUserQuestion, Codex's request_user_input, `meshd
 ask-user`), and waiting for the answer.
  - Each question: its options to pick (one, or several when it allows), and a line to write an
    answer of one's own (unless only the options will do). An option's preview shows while it's
    picked or pointed at
  - A secret question's answer is typed hidden, goes to the agent, and isn't kept in the thread
  - Dismiss tells the agent there's no answer. Writing to it in the chat instead answers it too
 Once answered, what was answered (or why not) stays, in a line per question.
-->
<template>
  <div
    :class="cn(
      'flex flex-col gap-3 rounded-lg border px-3 py-2.5 text-sm',
      waiting ? 'border-status-attention/50 bg-status-attention/5' : 'text-muted-foreground',
    )"
  >
    <p class="flex items-center gap-2">
      <RiQuestionAnswerLine size="16" :class="cn('shrink-0', waiting && 'text-status-attention')" />
      <span>{{ heading }}</span>
    </p>

    <template v-if="waiting">
      <fieldset v-for="question in part.questions" :key="question.id" class="flex min-w-0 flex-col gap-2">
        <legend class="mb-2 flex flex-wrap items-baseline gap-2">
          <span v-if="question.header" class="rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">{{ question.header }}</span>
          <span class="text-foreground">{{ question.question }}</span>
          <span v-if="question.multiSelect" class="text-xs text-muted-foreground">Pick any</span>
        </legend>

        <div
          v-if="question.options.length"
          class="flex flex-col gap-1"
          :role="question.multiSelect ? 'group' : 'radiogroup'"
          :aria-label="question.question"
        >
          <button
            v-for="option in question.options"
            :key="option.label"
            type="button"
            :role="question.multiSelect ? 'checkbox' : 'radio'"
            :aria-checked="isPicked(question, option.label)"
            :class="cn(
              'flex items-start gap-2.5 rounded-lg border px-2.5 py-2 text-left transition-colors',
              isPicked(question, option.label) ? 'border-brand/60 bg-brand-soft/60 dark:bg-brand/15' : 'bg-background hover:bg-accent/60',
            )"
            :disabled="busy"
            @click="pick(question, option.label)"
            @pointerenter="pointing[question.id] = option.label"
            @pointerleave="pointing[question.id] = undefined"
            @focus="pointing[question.id] = option.label"
            @blur="pointing[question.id] = undefined"
          >
            <component
              :is="question.multiSelect ? (isPicked(question, option.label) ? RiCheckboxLine : RiCheckboxBlankLine) : (isPicked(question, option.label) ? RiRadioButtonLine : RiCheckboxBlankCircleLine)"
              size="16"
              :class="cn('mt-0.5 shrink-0', isPicked(question, option.label) ? 'text-brand' : 'text-muted-foreground')"
            />
            <span class="flex min-w-0 flex-col">
              <span class="text-foreground">{{ option.label }}</span>
              <span v-if="option.description" class="text-muted-foreground">{{ option.description }}</span>
            </span>
          </button>
        </div>

        <!-- eslint-disable-next-line vue/no-v-html -- markdown-it escapes HTML (html: false) -->
        <div v-if="previewOf(question)" class="markdown max-h-80 overflow-auto rounded-lg border bg-background px-3 py-2" v-html="previewOf(question)" />

        <SecretValue
          v-if="question.secret"
          :model-value="written[question.id] ?? ''"
          :placeholder="question.options.length ? 'Or type an answer: it goes to the agent only' : 'Type it here: it goes to the agent only'"
          @update:model-value="(value: string) => write(question, value)"
        />
        <Input
          v-else-if="!question.noOther"
          :model-value="written[question.id] ?? ''"
          :disabled="busy"
          :placeholder="question.options.length ? 'Or write your own answer' : 'Your answer'"
          :aria-label="`Your answer to: ${question.question}`"
          class="bg-background"
          @update:model-value="(value) => write(question, String(value ?? ''))"
          @keydown.enter.prevent="submit"
        />
      </fieldset>

      <div class="flex flex-wrap items-center gap-2">
        <span v-if="error" class="flex-1 text-destructive">{{ error }}</span>
        <div class="ml-auto flex gap-2">
          <Button variant="outline" size="sm" :disabled="busy" @click="dismiss">
            <RiCloseLine />
            Dismiss
          </Button>
          <Button size="sm" :disabled="busy || !anyAnswer" @click="submit">
            <RiCheckLine />
            {{ busy ? 'Sending…' : 'Answer' }}
          </Button>
        </div>
      </div>
    </template>

    <ul v-else-if="part.state === 'answered'" class="flex flex-col gap-1 pl-6">
      <li v-for="question in part.questions" :key="question.id">
        <span>{{ question.question }}</span>
        <span class="text-foreground"> {{ answerOf(question) }}</span>
      </li>
    </ul>
  </div>
</template>

<script setup lang="ts">
import { computed, reactive, ref } from 'vue'
import {
  RiCheckboxBlankCircleLine, RiCheckboxBlankLine, RiCheckboxLine, RiCheckLine, RiCloseLine, RiQuestionAnswerLine, RiRadioButtonLine,
} from '@remixicon/vue'
import type { Question } from '@patisserie/core'

import { useThreadId } from '@/lib/chat-context'
import { renderMarkdown } from '@/lib/markdown'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { QuestionPart } from '@/services/messages'

import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import SecretValue from '@/components/settings/SecretValue.vue'

const props = defineProps<{
  part: QuestionPart
}>()

const app = useAppService()
const threadId = useThreadId()

/** The options picked, and what was written, per question */
const picked = reactive<Record<string, string[]>>({})
const written = reactive<Record<string, string>>({})
/** The option pointed at (or focused), per question, whose preview shows */
const pointing = reactive<Record<string, string | undefined>>({})
const busy = ref(false)
const error = ref('')

const waiting = computed(() => props.part.state === 'waiting')
const several = computed(() => props.part.questions.length > 1)

const heading = computed(() => {
  if (waiting.value) return several.value ? 'The agent has some questions for you' : 'The agent has a question for you'
  switch (props.part.answers?.unanswered) {
    case 'dismissed': return several.value ? 'You dismissed the agent’s questions' : 'You dismissed the agent’s question'
    case 'replied_in_chat': return 'You answered the agent in the chat instead'
    case 'expired': return 'The agent stopped waiting for an answer'
    default: return several.value ? 'You answered the agent’s questions' : 'You answered the agent’s question'
  }
})

const isPicked = (question: Question, label: string) => (picked[question.id] ?? []).includes(label)

const pick = (question: Question, label: string) => {
  const current = picked[question.id] ?? []
  if (question.multiSelect) {
    picked[question.id] = current.includes(label) ? current.filter((value) => value !== label) : [...current, label]
  } else {
    picked[question.id] = current.includes(label) ? [] : [label]
    // One answer: picking an option replaces one written
    if (picked[question.id]!.length) written[question.id] = ''
  }
}

const write = (question: Question, value: string) => {
  written[question.id] = value
  // One answer: writing one replaces the option picked
  if (!question.multiSelect && value.trim()) picked[question.id] = []
}

const previewOf = (question: Question): string => {
  const label = pointing[question.id] ?? picked[question.id]?.at(-1)
  const preview = question.options.find((option) => option.label === label)?.preview
  return preview ? renderMarkdown(preview) : ''
}

const answersOf = (question: Question): string[] => {
  const own = written[question.id]?.trim()
  return [...picked[question.id] ?? [], ...(own ? [own] : [])]
}

const anyAnswer = computed(() => props.part.questions.some((question) => answersOf(question).length > 0))

const answerOf = (question: Question): string => {
  if (question.secret) return 'Answered privately'
  const values = props.part.answers?.answers[question.id] ?? []
  return values.length ? values.join(', ') : 'Skipped'
}

const send = async (answers: Record<string, string[]>, unanswered?: 'dismissed') => {
  const thread = threadId?.value
  if (!thread) return
  busy.value = true
  error.value = ''
  try {
    await app.messages.answerQuestion(thread, props.part.requestId, { answers, ...(unanswered ? { unanswered } : {}) })
  } catch (failure) {
    error.value = failure instanceof Error ? failure.message : String(failure)
  } finally {
    busy.value = false
  }
}

const submit = () => {
  if (!anyAnswer.value || busy.value) return
  void send(Object.fromEntries(props.part.questions.map((question) => [question.id, answersOf(question)])))
}

const dismiss = () => void send({}, 'dismissed')
</script>
