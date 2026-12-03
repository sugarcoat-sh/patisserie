<!--
 A secret's value: hidden until clicked, then a text area (keys run to many lines), hidden again
 once it loses focus. Shared by the vault's Secrets and an agent's request for one
-->
<template>
  <textarea
    v-if="revealed"
    ref="area"
    v-model="model"
    :rows="rows"
    spellcheck="false"
    autocomplete="off"
    :placeholder="placeholder"
    aria-label="Secret value"
    class="placeholder:text-muted-foreground dark:bg-input/30 border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full min-w-0 resize-y rounded-md border bg-transparent px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-[3px]"
    @blur="revealed = false"
  />
  <button
    v-else
    type="button"
    class="dark:bg-input/30 border-input hover:bg-accent flex h-9 w-full min-w-0 items-center gap-2 rounded-md border bg-transparent px-3 text-left text-sm text-muted-foreground shadow-xs"
    @click="reveal"
  >
    <RiLockLine size="14" class="shrink-0" />
    <span class="truncate">{{ model ? `Hidden (${model.length} characters): click to edit` : placeholder }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useTemplateRef } from 'vue'
import { RiLockLine } from '@remixicon/vue'

const props = withDefaults(defineProps<{ placeholder?: string; startRevealed?: boolean }>(), {
  placeholder: 'Paste the value (a token, a password, an SSH private key)',
  startRevealed: false,
})

const model = defineModel<string>({ required: true })
const revealed = ref(props.startRevealed)
const area = useTemplateRef<HTMLTextAreaElement>('area')
const rows = computed(() => Math.min(8, Math.max(2, model.value.split('\n').length)))

const reveal = async () => {
  revealed.value = true
  await nextTick()
  area.value?.focus()
}
</script>
