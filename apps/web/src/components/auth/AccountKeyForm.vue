<!--
 Asks for the account key's 24 words, for the few things only the account key can do
 (adding or removing a device). Optionally keeps it on this device so it isn't asked for again.
-->
<template>
  <form class="flex flex-col gap-3" @submit.prevent="unlock">
    <p class="text-sm text-muted-foreground">{{ reason }}</p>
    <textarea
      v-model="text"
      rows="3"
      aria-label="Account key words"
      placeholder="Your 24 words, in order"
      autocomplete="off"
      autocapitalize="off"
      spellcheck="false"
      class="w-full resize-none rounded-lg border bg-background px-3 py-2 font-mono text-base outline-none focus-visible:border-ring/50 focus-visible:ring-4 focus-visible:ring-ring/10 md:text-sm"
    />
    <label class="flex items-center gap-2 text-sm text-muted-foreground">
      <input v-model="remember" type="checkbox" class="accent-brand">
      Keep the account key on this device
    </label>
    <p v-if="error" class="text-sm text-destructive">{{ error }}</p>
    <Button type="submit" size="sm" class="self-start" :disabled="words.length === 0 || busy">
      {{ busy ? 'Checking…' : 'Continue' }}
    </Button>
  </form>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'

import { useAppService } from '@/services/app'
import { splitKeyWords } from '@/services/identity'

import { Button } from '@/components/ui/button'

defineProps<{
  /** Why it's needed, shown above the words */
  reason: string
}>()

const emit = defineEmits<{ unlocked: [] }>()

const identity = useAppService().identity

const text = ref('')
const remember = ref(false)
const error = ref('')
const busy = ref(false)
const words = computed(() => splitKeyWords(text.value))

const unlock = async () => {
  busy.value = true
  error.value = ''
  try {
    await identity.unlockAccount(words.value, remember.value)
    text.value = ''
    emit('unlocked')
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'That key didn’t work.'
  } finally {
    busy.value = false
  }
}
</script>
