<!--
 A diff, line by line: added lines green, removed red, hunk headers quiet. Takes a unified diff,
 or the text before and after an edit (Claude's Edit tool), shown as removed then added.
-->
<template>
  <div class="max-h-80 overflow-auto rounded-lg bg-muted/40 font-mono text-xs leading-relaxed">
    <div
      v-for="(line, index) in lines"
      :key="index"
      :class="cn(
        'px-3 whitespace-pre-wrap break-all',
        line.kind === 'add' && 'bg-status-done/12 text-foreground',
        line.kind === 'del' && 'bg-destructive/10 text-foreground',
        line.kind === 'hunk' && 'py-0.5 text-muted-foreground',
        line.kind === 'context' && 'text-muted-foreground',
      )"
    ><span class="mr-2 inline-block w-3 select-none opacity-60">{{ marker[line.kind] }}</span>{{ line.text }}</div>
    <p v-if="!lines.length" class="px-3 py-2 text-muted-foreground">No changes to show.</p>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

import { cn } from '@/lib/utils'

const props = defineProps<{
  /** A unified diff */
  diff?: string
  /** Or the text an edit replaced, and what it put there */
  before?: string
  after?: string
}>()

type Line = { kind: 'add' | 'del' | 'hunk' | 'context'; text: string }

const marker: Record<Line['kind'], string> = { add: '+', del: '−', hunk: '', context: '' }

/** File headers (diff --git, index, ---/+++) say nothing the list around it doesn't */
const HEADER = /^(diff --git|index |--- |\+\+\+ |new file mode|deleted file mode|similarity index|rename (from|to)|old mode|new mode|Binary files)/

const lines = computed((): Line[] => {
  if (props.diff !== undefined) {
    return props.diff.split('\n').flatMap((text): Line[] => {
      if (HEADER.test(text)) return []
      if (text.startsWith('@@')) return [{ kind: 'hunk', text: text.replace(/^@@ [^@]* @@ ?/, '') || '⋯' }]
      if (text.startsWith('+')) return [{ kind: 'add', text: text.slice(1) }]
      if (text.startsWith('-')) return [{ kind: 'del', text: text.slice(1) }]
      if (text.startsWith('\\')) return []
      return text ? [{ kind: 'context', text: text.slice(1) }] : []
    })
  }
  const removed = (props.before ?? '').split('\n').filter((_, index, all) => props.before || index < all.length - 1)
  const added = (props.after ?? '').split('\n').filter((_, index, all) => props.after || index < all.length - 1)
  return [
    ...(props.before ? removed.map((text): Line => ({ kind: 'del', text })) : []),
    ...(props.after ? added.map((text): Line => ({ kind: 'add', text })) : []),
  ]
})
</script>
