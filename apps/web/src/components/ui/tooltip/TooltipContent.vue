<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import type { TooltipContentProps } from "reka-ui"
import { TooltipContent, TooltipPortal } from "reka-ui"
import { cn } from "@/lib/utils"

defineOptions({ inheritAttrs: false })

const props = withDefaults(defineProps<{
  side?: TooltipContentProps["side"]
  sideOffset?: number
  align?: TooltipContentProps["align"]
  class?: HTMLAttributes["class"]
}>(), {
  side: "top",
  sideOffset: 6,
  align: "center",
})
</script>

<template>
  <TooltipPortal>
    <TooltipContent
      data-slot="tooltip-content"
      :side="side"
      :side-offset="sideOffset"
      :align="align"
      v-bind="$attrs"
      :class="cn(
        'z-50 max-w-64 rounded-md bg-primary px-2.5 py-1.5 text-xs text-primary-foreground shadow-md',
        'animate-in fade-in-0 zoom-in-95 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95',
        'data-[side=bottom]:slide-in-from-top-1 data-[side=left]:slide-in-from-right-1 data-[side=right]:slide-in-from-left-1 data-[side=top]:slide-in-from-bottom-1',
        props.class,
      )"
    >
      <slot />
    </TooltipContent>
  </TooltipPortal>
</template>
