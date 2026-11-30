<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import { DropdownMenuSubTrigger } from "reka-ui"
import { RiArrowRightSLine } from "@remixicon/vue"
import { cn } from "@/lib/utils"

const props = defineProps<{
  disabled?: boolean
  class?: HTMLAttributes["class"]
}>()
</script>

<template>
  <DropdownMenuSubTrigger
    data-slot="dropdown-menu-sub-trigger"
    :disabled="disabled"
    :class="cn(
      'relative flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none',
      'data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[state=open]:bg-accent',
      'data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
      '[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:text-muted-foreground',
      props.class,
    )"
  >
    <slot />
    <RiArrowRightSLine size="16" class="ml-auto" />
  </DropdownMenuSubTrigger>
</template>
