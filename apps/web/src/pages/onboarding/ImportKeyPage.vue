<!--
 Log in with the account key: type/paste the 24 words, or open (or drop) the key file.
 Words are checked as they're entered: unknown words are flagged, then the checksum.
-->
<template>
  <OnboardingShell
    title="Enter your key"
    description="Type or paste your 24 words in order, separated by spaces."
    :icon="RiKey2Line"
  >
    <div
      :class="cn('flex flex-col gap-2 rounded-xl transition-shadow', dragOver && 'ring-4 ring-ring/30')"
      @dragenter.prevent="dragOver = true"
      @dragover.prevent
      @dragleave="dragOver = false"
      @drop.prevent="onDrop"
    >
      <textarea
        v-model="text"
        rows="4"
        aria-label="Account key words"
        placeholder="word word word…"
        autocomplete="off"
        autocapitalize="off"
        autocorrect="off"
        spellcheck="false"
        class="w-full resize-none rounded-xl border bg-card px-4 py-3 font-mono text-base leading-relaxed outline-none focus-visible:border-ring/50 focus-visible:ring-4 focus-visible:ring-ring/10 md:text-sm"
      />

      <!-- Entered words, with unknown ones flagged -->
      <ol v-if="words.length" class="flex flex-wrap gap-1">
        <li
          v-for="(word, i) in words"
          :key="i"
          :class="cn(
            'rounded-md px-1.5 py-0.5 font-mono text-xs',
            isKeyWord(word) ? 'bg-muted text-muted-foreground' : 'bg-destructive/10 text-destructive',
          )"
        >
          <span class="opacity-60">{{ i + 1 }}.</span> {{ word }}
        </li>
      </ol>

      <p :class="cn('flex items-center gap-1.5 text-sm', status.tone)">
        <RiCheckboxCircleFill v-if="status.ok" size="16" />
        {{ status.message }}
      </p>
    </div>

    <div class="flex items-center gap-3 text-xs text-muted-foreground">
      <span class="h-px flex-1 bg-border" />
      or
      <span class="h-px flex-1 bg-border" />
    </div>

    <Button variant="outline" class="w-full" @click="fileInput?.click()">
      <RiUploadCloud2Line />
      Open your key file
    </Button>
    <input ref="fileInput" type="file" accept=".json,application/json" class="hidden" @change="onFilePicked">

    <p v-if="error" class="rounded-xl bg-destructive/10 px-4 py-3 text-sm text-destructive">{{ error }}</p>

    <template #actions>
      <Button size="lg" class="w-full" :disabled="!status.ok || busy" @click="logIn">
        {{ busy ? 'Checking…' : 'Log in' }}
      </Button>
    </template>
  </OnboardingShell>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { originView, replace, slideLeft, useOrigin } from '@native-vue-router/core'
import { RiCheckboxCircleFill, RiKey2Line, RiUploadCloud2Line } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { useAppService } from '@/services/app'
import { KEY_WORD_COUNT, isKeyWord, splitKeyWords, type NewAccountKey } from '@/services/identity'

import { Button } from '@/components/ui/button'
import OnboardingShell from '@/components/auth/OnboardingShell.vue'
import DeviceSetupPage from '@/pages/onboarding/DeviceSetupPage.vue'

const origin = useOrigin()
const identity = useAppService().identity

const text = ref('')
const words = computed(() => splitKeyWords(text.value))
const error = ref('')
const busy = ref(false)

const status = computed(() => {
  const count = words.value.length
  const unknown = words.value.findIndex((word) => !isKeyWord(word))
  if (!count) return { ok: false, tone: 'text-muted-foreground', message: `0 of ${KEY_WORD_COUNT} words` }
  if (unknown !== -1) return { ok: false, tone: 'text-destructive', message: `Word ${unknown + 1} (“${words.value[unknown]}”) isn’t in the key word list.` }
  if (count < KEY_WORD_COUNT) return { ok: false, tone: 'text-muted-foreground', message: `${count} of ${KEY_WORD_COUNT} words` }
  if (count > KEY_WORD_COUNT) return { ok: false, tone: 'text-destructive', message: `That’s ${count} words. Your key has ${KEY_WORD_COUNT}.` }
  if (!identity.validateWords(words.value)) return { ok: false, tone: 'text-destructive', message: 'These words don’t make a valid key. Check the order and spelling.' }
  return { ok: true, tone: 'text-status-done', message: 'Key looks good' }
})

const continueWith = (key: NewAccountKey) => {
  void origin.perform(replace(
    originView(DeviceSetupPage, { accountKey: key }, { key: 'setup', name: 'Setting up' }),
    slideLeft,
  ))
}

const logIn = async () => {
  if (!status.value.ok) return
  busy.value = true
  error.value = ''
  try {
    continueWith(await identity.restoreFromWords(words.value))
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'That key didn’t work.'
  } finally {
    busy.value = false
  }
}

// Key file: pick or drop
const fileInput = ref<HTMLInputElement | null>(null)
const dragOver = ref(false)

const openFile = async (file: File) => {
  error.value = ''
  try {
    continueWith(await identity.restoreFromFile(file))
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'That file didn’t work.'
  }
}

const onFilePicked = (event: Event) => {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (file) void openFile(file)
}

const onDrop = (event: DragEvent) => {
  dragOver.value = false
  const file = event.dataTransfer?.files[0]
  if (file) void openFile(file)
}
</script>
