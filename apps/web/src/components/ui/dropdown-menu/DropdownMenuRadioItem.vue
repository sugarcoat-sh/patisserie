<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import { DropdownMenuItemIndicator, DropdownMenuRadioItem } from "reka-ui"
import { RiCheckLine } from "@remixicon/vue"
import { cn } from "@/lib/utils"

const props = defineProps<{
  value: string
  disabled?: boolean
  class?: HTMLAttributes["class"]
}>()
</script>

<template>
  <DropdownMenuRadioItem
    data-slot="dropdown-menu-radio-item"
    :value="value"
    :disabled="disabled"
    :class="cn(
      'relative flex cursor-default items-center gap-2 rounded-md py-1.5 pr-2 pl-8 text-sm outline-none select-none',
      'data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground',
      'data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
      props.class,
    )"
  >
    <span class="absolute top-2 left-2 grid size-4 place-items-center">
      <DropdownMenuItemIndicator>
        <RiCheckLine size="15" />
      </DropdownMenuItemIndicator>
    </span>
    <slot />
  </DropdownMenuRadioItem>
</template>
