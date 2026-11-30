<!-- A titled group of settings in a card -->
<template>
  <section class="flex flex-col gap-2.5">
    <div class="flex items-center gap-2 px-1">
      <component :is="icon" v-if="icon" size="16" class="text-muted-foreground" />
      <h2 class="text-sm font-semibold">{{ title }}</h2>
    </div>
    <div class="divide-y rounded-xl border bg-card">
      <slot />
    </div>
  </section>
</template>

<script setup lang="ts">
import type { Component } from 'vue'

defineProps<{
  title: string
  icon?: Component
}>()
</script>
