<!--
 Developer mode only: the open thread's transcript, copied or downloaded as JSON, to hand over when
 something goes wrong. Each action has a format: standard (trimmed for debugging) or raw (everything).
 Sits in the top-right corner of the chat page.
-->
<template>
  <DropdownMenu>
    <DropdownMenuTrigger as-child>
      <Button
        variant="ghost"
        size="sm"
        class="rounded-full bg-background/80 font-mono text-xs text-muted-foreground shadow-xs ring-1 ring-border backdrop-blur"
        title="Transcript (developer mode)"
      >
        <RiBugLine />
        {{ done ?? 'Transcript' }}
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent side="bottom" align="end" class="w-44">
      <DropdownMenuSub v-for="action in actions" :key="action.id">
        <DropdownMenuSubTrigger>
          <component :is="action.icon" />
          {{ action.label }}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent class="w-56">
          <DropdownMenuItem v-for="format in formats" :key="format.id" class="items-start" @select="run(action.id, format.id)">
            <span class="flex flex-col">
              <span>{{ format.label }}</span>
              <span class="text-xs text-muted-foreground">{{ format.description }}</span>
            </span>
          </DropdownMenuItem>
        </DropdownMenuSubContent>
      </DropdownMenuSub>
    </DropdownMenuContent>
  </DropdownMenu>
</template>

<script setup lang="ts">
import { ref } from 'vue'
import { RiBugLine, RiDownloadLine, RiFileCopyLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'
import type { TranscriptFormat } from '@/services/dev'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

const props = defineProps<{ threadId: string }>()

const dev = useAppService().dev

const actions = [
  { id: 'copy', label: 'Copy', icon: RiFileCopyLine },
  { id: 'download', label: 'Download', icon: RiDownloadLine },
] as const

const formats: { id: TranscriptFormat; label: string; description: string }[] = [
  { id: 'standard', label: 'Standard', description: 'Trimmed for debugging' },
  { id: 'raw', label: 'Raw', description: 'Everything, untouched' },
]

/** A word on the button for a moment after copying */
const done = ref<string | null>(null)
let timer: ReturnType<typeof setTimeout> | undefined
const flash = (word: string) => {
  done.value = word
  clearTimeout(timer)
  timer = setTimeout(() => (done.value = null), 1500)
}

const run = async (action: typeof actions[number]['id'], format: TranscriptFormat) => {
  if (action === 'download') return dev.download(props.threadId, format)
  try {
    await dev.copy(props.threadId, format)
    flash('Copied')
  } catch {
    flash('Couldn’t copy')
  }
}
</script>
