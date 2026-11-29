<script setup lang="ts">
import type { HTMLAttributes } from "vue"
import { ContextMenuItem } from "reka-ui"
import { cn } from "@/lib/utils"

const props = defineProps<{
  variant?: "default" | "destructive"
  disabled?: boolean
  class?: HTMLAttributes["class"]
}>()

const emit = defineEmits<{
  select: [event: Event]
}>()
</script>

<template>
  <ContextMenuItem
    data-slot="context-menu-item"
    :data-variant="variant ?? 'default'"
    :disabled="disabled"
    :class="cn(
      'relative flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-none select-none',
      'data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground',
      'data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
      'data-[variant=destructive]:text-destructive data-[variant=destructive]:data-[highlighted]:bg-destructive/10',
      '[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:text-muted-foreground data-[variant=destructive]:[&_svg]:text-destructive',
      props.class,
    )"
    @select="emit('select', $event)"
  >
    <slot />
  </ContextMenuItem>
</template>
