<!--
 Last onboarding step: set this device up for the account (device key, mesh key, admin delegation).
 Shows each step's progress; when it finishes the app opens on its own.
-->
<template>
  <OnboardingShell
    :title="newAccount ? 'Creating your account' : 'Setting up this device'"
    :description="newAccount ? 'Almost there.' : 'Connecting this device to your account.'"
    hide-back
  >
    <ol class="flex flex-col gap-1 rounded-xl border bg-card p-2">
      <li v-for="(step, i) in steps" :key="step.id" class="flex items-center gap-3 rounded-lg px-3 py-2.5">
        <span class="grid size-6 shrink-0 place-items-center">
          <RiCheckboxCircleFill v-if="i < currentIndex" size="22" class="text-status-done" />
          <span
            v-else-if="i === currentIndex && !error"
            class="size-5 animate-spin rounded-full border-2 border-brand/25 border-t-brand"
          />
          <span v-else class="size-2 rounded-full bg-muted-foreground/30" />
        </span>
        <span :class="i <= currentIndex ? 'text-sm font-medium' : 'text-sm text-muted-foreground'">
          {{ step.label }}
        </span>
      </li>
    </ol>

    <p v-if="newAccount" class="text-sm leading-relaxed text-muted-foreground">
      You don’t have any servers yet. You can add one from the app once you’re in.
    </p>

    <div v-if="error" class="flex flex-col gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm">
      <p class="text-destructive">{{ error }}</p>
      <Button variant="outline" size="sm" class="self-start" @click="run">Try again</Button>
    </div>
  </OnboardingShell>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RiCheckboxCircleFill } from '@remixicon/vue'

import { useAppService } from '@/services/app'
import { SETUP_STEPS, type NewAccountKey, type SetupStep } from '@/services/identity'

import { Button } from '@/components/ui/button'
import OnboardingShell from '@/components/auth/OnboardingShell.vue'

const props = defineProps<{
  accountKey: NewAccountKey
  /** Signing up (vs logging in to an existing account) */
  newAccount?: boolean
}>()

const identity = useAppService().identity

const labels: Record<SetupStep, string> = {
  device: 'Creating a key for this device',
  'mesh-key': props.newAccount ? 'Creating your mesh key' : 'Finding your mesh',
  publish: 'Adding this device to your account',
}
const steps = SETUP_STEPS.map((id) => ({ id, label: labels[id] }))

const current = ref<SetupStep | null>(null)
const currentIndex = computed(() => (current.value ? SETUP_STEPS.indexOf(current.value) : -1))
const error = ref('')

const run = async () => {
  error.value = ''
  try {
    // When this resolves the account is set and the app replaces onboarding
    await identity.finishSetup(props.accountKey, props.newAccount, (step) => (current.value = step))
  } catch (e) {
    error.value = e instanceof Error ? e.message : 'Something went wrong setting up this device.'
  }
}

onMounted(run)
</script>
