<!-- A message's parts in runs (see segment in src/lib/tool-summary.ts): each run of tool calls as one group -->
<template>
  <template v-for="entry in segments" :key="entry.type === 'part' ? `p${entry.index}` : `t${entry.steps[0]!.index}`">
    <ToolGroup
      v-if="entry.type === 'tools'"
      :steps="entry.steps"
      :tools="entry.tools"
      @approve="(index) => emit('approve', index)"
      @deny="(index) => emit('deny', index)"
    />
    <TextMessagePart v-else-if="entry.part.type === 'text'" :text="entry.part.text" />
    <ReasoningMessagePart v-else-if="entry.part.type === 'reasoning'" :text="entry.part.text" :duration-ms="entry.part.durationMs" />
    <MediaMessagePart v-else-if="entry.part.type === 'media'" :part="entry.part" class="self-start" />
    <ImageMessagePart v-else-if="entry.part.type === 'image'" :part="entry.part" />
    <SecretMessagePart v-else-if="entry.part.type === 'secret'" :part="entry.part" />
    <QuestionMessagePart v-else-if="entry.part.type === 'question'" :part="entry.part" />
    <PageMessagePart v-else-if="entry.part.type === 'page'" :part="entry.part" />
    <ArtifactMessagePart v-else-if="entry.part.type === 'artifact'" :part="entry.part" />
    <NoticeMessagePart v-else-if="entry.part.type === 'notice'" :part="entry.part" />
  </template>
</template>

<script setup lang="ts">
import type { Segment } from '@/lib/tool-summary'

import ToolGroup from '@/components/chat/ToolGroup.vue'
import TextMessagePart from '@/components/chat/message-parts/TextMessagePart.vue'
import ReasoningMessagePart from '@/components/chat/message-parts/ReasoningMessagePart.vue'
import MediaMessagePart from '@/components/chat/message-parts/MediaMessagePart.vue'
import ImageMessagePart from '@/components/chat/message-parts/ImageMessagePart.vue'
import SecretMessagePart from '@/components/chat/message-parts/SecretMessagePart.vue'
import QuestionMessagePart from '@/components/chat/message-parts/QuestionMessagePart.vue'
import PageMessagePart from '@/components/chat/message-parts/PageMessagePart.vue'
import ArtifactMessagePart from '@/components/chat/message-parts/ArtifactMessagePart.vue'
import NoticeMessagePart from '@/components/chat/message-parts/NoticeMessagePart.vue'

defineProps<{
  segments: Segment[]
}>()

const emit = defineEmits<{
  approve: [index: number]
  deny: [index: number]
}>()
</script>
