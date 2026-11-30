<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import { DropdownMenuPortal, DropdownMenuSubContent } from "reka-ui"
import { cn } from "@/lib/utils"

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  sideOffset?: number
  class?: HTMLAttributes["class"]
}>(), {
  sideOffset: 4,
})
</script>

<template>
  <DropdownMenuPortal>
    <DropdownMenuSubContent
      data-slot="dropdown-menu-sub-content"
      :side-offset="sideOffset"
      :collision-padding="8"
      v-bind="$attrs"
      :class="cn(
        'z-50 min-w-40 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg',
        'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
        'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
        props.class,
      )"
    >
      <slot />
    </DropdownMenuSubContent>
  </DropdownMenuPortal>
</template>
