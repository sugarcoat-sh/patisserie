<!--
 A page Claude published to the user's claude.ai account with Claude Code's Artifact tool: a card
 linking to it there. It opens on claude.ai, signed in as the account it was published to
-->
<template>
  <a
    :href="part.url"
    target="_blank"
    rel="noopener noreferrer"
    class="group flex max-w-md items-center gap-3 self-start rounded-xl border bg-card px-3 py-2.5 text-sm transition-colors hover:bg-accent/60 focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-ring/30"
  >
    <span class="grid size-9 shrink-0 place-items-center rounded-lg bg-brand-soft text-brand dark:bg-brand/15">
      <RiArtboardLine size="18" />
    </span>
    <span class="flex min-w-0 flex-1 flex-col">
      <span class="truncate text-foreground">{{ part.title }}</span>
      <span class="truncate text-xs text-muted-foreground">Artifact on claude.ai</span>
    </span>
    <RiExternalLinkLine size="15" class="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" />
  </a>
</template>

<script setup lang="ts">
import { RiArtboardLine, RiExternalLinkLine } from '@remixicon/vue'

import type { ArtifactPart } from '@/services/messages'

defineProps<{
  part: ArtifactPart
}>()
</script>
