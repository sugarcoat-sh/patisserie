<script setup lang="ts">
import { ContextMenuLabel } from "reka-ui"
</script>

<template>
  <ContextMenuLabel data-slot="context-menu-label" class="px-2 py-1.5 text-xs font-medium text-muted-foreground">
    <slot />
  </ContextMenuLabel>
</template>
