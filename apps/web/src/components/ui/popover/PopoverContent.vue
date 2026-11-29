<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import type { PopoverContentProps } from "reka-ui"
import { PopoverContent, PopoverPortal } from "reka-ui"
import { cn } from "@/lib/utils"

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  side?: PopoverContentProps["side"]
  align?: PopoverContentProps["align"]
  sideOffset?: number
  class?: HTMLAttributes["class"]
}>(), {
  side: "top",
  align: "start",
  sideOffset: 8,
})
</script>

<template>
  <PopoverPortal>
    <PopoverContent
      data-slot="popover-content"
      :side="side"
      :align="align"
      :side-offset="sideOffset"
      :collision-padding="8"
      v-bind="$attrs"
      :class="cn(
        'z-50 rounded-xl border bg-popover p-4 text-popover-foreground shadow-lg outline-none',
        'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95',
        'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
        props.class,
      )"
    >
      <slot />
    </PopoverContent>
  </PopoverPortal>
</template>
