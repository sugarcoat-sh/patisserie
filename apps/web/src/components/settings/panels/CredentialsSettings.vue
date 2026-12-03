<!-- Settings → Credentials: the vault harnesses run with, and the secrets threads get as files -->
<template>
  <div class="flex flex-col gap-8">
    <CredentialsSection />
    <SecretsSection />
  </div>
</template>

<script setup lang="ts">
import CredentialsSection from '@/components/settings/CredentialsSection.vue'
import SecretsSection from '@/components/settings/SecretsSection.vue'
</script>
