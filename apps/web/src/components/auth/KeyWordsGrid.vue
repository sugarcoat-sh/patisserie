<!--
 The 24 account-key words in a numbered grid.
 Blurred until the user chooses to reveal them, so the key isn't exposed to anyone nearby by default.
-->
<template>
  <div class="relative">
    <ol
      :class="cn(
        'grid grid-cols-2 gap-1.5 rounded-xl border bg-muted/40 p-2.5 transition-[filter] duration-300 sm:grid-cols-3',
        !revealed && 'pointer-events-none blur-md select-none',
      )"
      :aria-hidden="!revealed"
    >
      <li
        v-for="(word, i) in words"
        :key="i"
        class="flex items-baseline gap-2 rounded-lg bg-background px-2.5 py-1.5 font-mono text-sm shadow-xs"
      >
        <span class="w-5 text-right text-xs text-muted-foreground tabular-nums">{{ i + 1 }}</span>
        <span>{{ word }}</span>
      </li>
    </ol>

    <button
      v-if="!revealed"
      type="button"
      class="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-xl text-sm font-medium transition-colors hover:bg-background/20"
      @click="revealed = true"
    >
      <span class="grid size-10 place-items-center rounded-full bg-background shadow-sm">
        <RiEyeLine size="18" />
      </span>
      Reveal your key
      <span class="text-xs font-normal text-muted-foreground">Make sure no one can see your screen</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { RiEyeLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'

defineProps<{
  words: string[]
}>()

const revealed = defineModel<boolean>('revealed', { default: false })
</script>
