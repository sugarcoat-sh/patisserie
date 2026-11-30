<!--
 Text in a message. Agent replies render as markdown (raw HTML is escaped, see src/lib/markdown.ts);
 the user's own messages show exactly as typed.
-->
<template>
  <!-- eslint-disable-next-line vue/no-v-html -- markdown-it escapes HTML (html: false) -->
  <div v-if="markdown" class="markdown" v-html="html" />
  <p v-else class="text-[15px] leading-relaxed whitespace-pre-wrap">{{ text }}</p>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { renderMarkdown } from '@/lib/markdown'

const props = withDefaults(defineProps<{
  text: string
  markdown?: boolean
}>(), {
  markdown: true,
})

const html = computed(() => (props.markdown ? renderMarkdown(props.text) : ''))
</script>
