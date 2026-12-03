<!--
 The agent asking for a secret (`meshd request-secret`). The value goes to the thread's node only, by
 `secret.provide`: never into the conversation, so neither the agent's context nor any transcript
 holds it. It can be saved to the vault too, for threads in this folder, so the agent has it next time
-->
<template>
  <div
    :class="cn(
      'flex flex-col gap-2.5 rounded-lg border px-3 py-2.5 text-sm',
      part.state === 'waiting' ? 'border-status-attention/50 bg-status-attention/5' : 'text-muted-foreground',
    )"
  >
    <div class="flex items-start gap-2">
      <RiShieldKeyholeLine size="16" :class="cn('mt-0.5 shrink-0', part.state === 'waiting' && 'text-status-attention')" />
      <div class="min-w-0 flex-1">
        <p>
          <template v-if="part.state === 'waiting'">The agent is asking for a secret: </template>
          <template v-else-if="part.state === 'provided'">You gave the agent </template>
          <template v-else>You declined to give the agent </template>
          <span class="font-mono text-foreground">{{ part.name }}</span>
        </p>
        <p v-if="part.reason" class="text-muted-foreground">{{ part.reason }}</p>
      </div>
    </div>

    <template v-if="part.state === 'waiting'">
      <SecretValue v-model="value" start-revealed placeholder="Paste it here. Only the thread’s server gets it; the agent reads it from a file" />
      <label v-if="folder" class="flex items-center gap-2 text-muted-foreground">
        <input v-model="remember" type="checkbox" class="accent-current" />
        <span>Also save it to the vault, for threads in <span class="font-mono">{{ folder }}</span></span>
      </label>
      <div class="flex flex-wrap items-center gap-2">
        <span v-if="error" class="flex-1 text-destructive">{{ error }}</span>
        <div class="ml-auto flex gap-2">
          <Button variant="outline" size="sm" :disabled="busy" @click="answer(false)">
            <RiForbidLine />
            Decline
          </Button>
          <Button size="sm" :disabled="busy || !value" @click="answer(true)">
            <RiCheckLine />
            {{ busy ? 'Sending…' : 'Give it' }}
          </Button>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { RiCheckLine, RiForbidLine, RiShieldKeyholeLine } from '@remixicon/vue'

import { useThreadId } from '@/lib/chat-context'
import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import type { SecretPart } from '@/services/messages'

import { Button } from '@/components/ui/button'
import SecretValue from '@/components/settings/SecretValue.vue'

const props = defineProps<{
  part: SecretPart
}>()

const app = useAppService()
const threadId = useThreadId()

const value = ref('')
const remember = ref(false)
const busy = ref(false)
const error = ref('')
/** The thread's folder on its server, which a saved secret is limited to */
const folder = computed(() => (threadId?.value && app.threads.get(threadId.value)?.folder) || '')

const answer = async (give: boolean) => {
  const thread = threadId?.value
  if (!thread) return
  busy.value = true
  error.value = ''
  try {
    await app.messages.provideSecret(thread, props.part.requestId, give ? value.value : undefined)
    if (give && remember.value && folder.value) {
      await app.vault.saveSecret({ name: props.part.name, value: value.value, ...(props.part.reason ? { description: props.part.reason } : {}), folders: [folder.value] })
    }
    value.value = ''
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Couldn’t send it.'
  } finally {
    busy.value = false
  }
}
</script>
