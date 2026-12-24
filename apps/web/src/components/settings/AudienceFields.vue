<!-- Who gets a skill or an MCP server: the folders whose threads do, and the agents -->
<template>
  <div class="flex flex-col gap-2">
    <Input
      v-model="folders"
      class="font-mono text-xs"
      placeholder="Folders it’s for, comma separated (e.g. /home/me/code/app). Empty: every thread"
      aria-label="Folders"
    />
    <div class="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-sm" role="group" aria-label="Agents that get it">
      <label v-for="harness in choices" :key="harness" class="flex items-center gap-1.5">
        <input type="checkbox" class="size-4 accent-brand" :checked="chosen.includes(harness)" @change="toggle(harness)">
        {{ HARNESS_NAMES[harness] }}
      </label>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { HarnessId } from '@patisserie/core'

import { HARNESS_NAMES } from '@/services/composer'

import { Input } from '@/components/ui/input'

const props = defineProps<{
  /** The agents there are to choose from */
  choices: readonly HarnessId[]
}>()
/** As typed: comma separated */
const folders = defineModel<string>('folders', { required: true })
/** Empty: every agent, those added later too */
const harnesses = defineModel<HarnessId[]>('harnesses', { required: true })

const chosen = computed(() => (harnesses.value.length ? harnesses.value : [...props.choices]))
const toggle = (harness: HarnessId) => {
  const next = props.choices.filter((other) => (other === harness ? !chosen.value.includes(other) : chosen.value.includes(other)))
  // None at all is what switching it off is for
  harnesses.value = next.length === props.choices.length || next.length === 0 ? [] : next
}
</script>
