<!-- Button that copies text and briefly confirms with "Copied" -->
<template>
  <Button :variant="variant" :size="size" :class="props.class" @click="copy">
    <component :is="copied ? RiCheckLine : RiFileCopyLine" />
    {{ copied ? 'Copied' : label }}
  </Button>
</template>

<script setup lang="ts">
import { onBeforeUnmount, ref, type HTMLAttributes } from 'vue'
import { RiCheckLine, RiFileCopyLine } from '@remixicon/vue'

import { Button, type ButtonVariants } from '@/components/ui/button'

const props = withDefaults(defineProps<{
  text: string
  label?: string
  variant?: ButtonVariants['variant']
  size?: ButtonVariants['size']
  class?: HTMLAttributes['class']
}>(), {
  label: 'Copy',
  variant: 'outline',
  size: 'sm',
})

const copied = ref(false)
let timer: ReturnType<typeof setTimeout> | undefined

const copy = async () => {
  try {
    await navigator.clipboard.writeText(props.text)
  } catch {
    return
  }
  copied.value = true
  clearTimeout(timer)
  timer = setTimeout(() => (copied.value = false), 1800)
}

onBeforeUnmount(() => clearTimeout(timer))
</script>
