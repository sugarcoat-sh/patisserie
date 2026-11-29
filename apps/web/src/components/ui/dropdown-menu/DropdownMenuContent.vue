<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import type { DropdownMenuContentProps } from "reka-ui"
import { DropdownMenuContent, DropdownMenuPortal } from "reka-ui"
import { cn } from "@/lib/utils"

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  side?: DropdownMenuContentProps["side"]
  align?: DropdownMenuContentProps["align"]
  sideOffset?: number
  class?: HTMLAttributes["class"]
}>(), {
  side: "top",
  align: "start",
  sideOffset: 6,
})
</script>

<template>
  <DropdownMenuPortal>
    <DropdownMenuContent
      data-slot="dropdown-menu-content"
      :side="side"
      :align="align"
      :side-offset="sideOffset"
      :collision-padding="8"
      v-bind="$attrs"
      :class="cn(
        'z-50 max-h-(--reka-dropdown-menu-content-available-height) min-w-48 overflow-y-auto rounded-lg border bg-popover p-1 text-popover-foreground shadow-lg',
        'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
        'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
        props.class,
      )"
    >
      <slot />
    </DropdownMenuContent>
  </DropdownMenuPortal>
</template>
