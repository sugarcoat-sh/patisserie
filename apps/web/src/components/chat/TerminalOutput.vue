<!--
 A command's output as a terminal shows it: lines a program redraws (progress bars, spinners)
 redraw in place, and colours show (see src/lib/terminal.ts). Follows the end while it streams,
 unless the user has scrolled up.
-->
<template>
  <pre
    ref="el"
    :class="cn(
      'max-h-72 overflow-auto rounded-lg px-3 py-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-all',
      error ? 'bg-destructive/10 text-destructive' : 'bg-muted/60',
    )"
  ><template v-for="(line, row) in lines" :key="row"><template v-for="(span, index) in line" :key="index"><span v-if="span.style" :style="styleOf(span.style)">{{ span.text }}</span><template v-else>{{ span.text }}</template></template>{{ row < lines.length - 1 ? '\n' : '' }}</template></pre>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import { renderTerminal, type Style } from '@/lib/terminal'
import { cn } from '@/lib/utils'

const props = defineProps<{
  text: string
  error?: boolean
}>()

const lines = computed(() => renderTerminal(props.text))

function styleOf(style: Style): Record<string, string> {
  const [fg, bg] = style.inverse ? [style.bg ?? 'var(--background)', style.fg ?? 'var(--foreground)'] : [style.fg, style.bg]
  return {
    ...(fg ? { color: fg } : {}),
    ...(bg ? { backgroundColor: bg } : {}),
    ...(style.bold ? { fontWeight: '600' } : {}),
    ...(style.dim ? { opacity: '0.7' } : {}),
    ...(style.italic ? { fontStyle: 'italic' } : {}),
    ...(style.underline ? { textDecoration: 'underline' } : {}),
  }
}

// Stay at the end as output streams in, unless the user scrolled up to read
const el = ref<HTMLElement | null>(null)
watch(() => props.text.length, async () => {
  const pre = el.value
  if (!pre) return
  const atEnd = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24
  await nextTick()
  if (atEnd) pre.scrollTop = pre.scrollHeight
})
</script>
