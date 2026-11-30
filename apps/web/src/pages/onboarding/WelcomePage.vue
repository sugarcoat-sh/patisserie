<!-- First screen when signed out: create an account, or log in to an existing one -->
<template>
  <OnboardingShell
    title="Welcome to Patisserie"
    description="Your agents, running on your own servers, from any of your devices."
  >
    <div class="flex items-start gap-3 rounded-xl border bg-card p-4 text-sm">
      <RiShieldKeyholeLine size="20" class="mt-0.5 shrink-0 text-brand" />
      <p class="leading-relaxed text-muted-foreground">
        There’s no email or password. Your account is a key that only you hold, and your devices and servers trust it directly.
      </p>
    </div>

    <template #actions>
      <Button size="lg" class="w-full" @click="go(SignupPage, 'signup', 'Create account')">
        Create an account
      </Button>
      <Button size="lg" variant="outline" class="w-full" @click="go(LoginPage, 'login', 'Log in')">
        I already have an account
      </Button>
    </template>
  </OnboardingShell>
</template>

<script setup lang="ts">
import type { Component } from 'vue'
import { forward, originView, slideLeft, useOrigin } from '@native-vue-router/core'
import { RiShieldKeyholeLine } from '@remixicon/vue'

import { Button } from '@/components/ui/button'
import OnboardingShell from '@/components/auth/OnboardingShell.vue'
import SignupPage from '@/pages/onboarding/SignupPage.vue'
import LoginPage from '@/pages/LoginPage.vue'

const origin = useOrigin()

const go = (page: Component, key: string, name: string) => {
  void origin.perform(forward(originView(page, undefined, { key, name }), slideLeft))
}
</script>
