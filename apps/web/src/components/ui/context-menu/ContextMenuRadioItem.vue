<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import { ContextMenuItemIndicator, ContextMenuRadioItem } from "reka-ui"
import { RiCheckLine } from "@remixicon/vue"
import { cn } from "@/lib/utils"

const props = defineProps<{
  value: string
  class?: HTMLAttributes["class"]
}>()
</script>

<template>
  <ContextMenuRadioItem
    data-slot="context-menu-radio-item"
    :value="value"
    :class="cn(
      'relative flex cursor-default items-center gap-2 rounded-md py-1.5 pr-2 pl-8 text-sm outline-none select-none',
      'data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground',
      props.class,
    )"
  >
    <span class="absolute left-2 grid size-4 place-items-center">
      <ContextMenuItemIndicator>
        <RiCheckLine size="15" />
      </ContextMenuItemIndicator>
    </span>
    <slot />
  </ContextMenuRadioItem>
</template>
