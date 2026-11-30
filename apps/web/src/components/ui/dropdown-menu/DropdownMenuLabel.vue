<script setup lang="ts">
import { DropdownMenuLabel } from "reka-ui"
</script>

<template>
  <DropdownMenuLabel data-slot="dropdown-menu-label" class="px-2 py-1.5 text-xs font-medium text-muted-foreground">
    <slot />
  </DropdownMenuLabel>
</template>
