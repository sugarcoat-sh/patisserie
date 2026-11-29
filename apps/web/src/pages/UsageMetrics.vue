<!--
 Usage metrics, pushed over the chat.
 There's no data source yet (servers will need to report usage), so this is an honest
 placeholder rather than made-up numbers.
-->
<template>
  <PageShell title="Usage">
    <div class="flex flex-col items-center gap-3 px-6 py-16 text-center">
      <span class="grid size-12 place-items-center rounded-2xl bg-brand-soft text-brand">
        <RiBarChartBoxLine size="24" />
      </span>
      <h2 class="text-base font-semibold">Usage is on its way</h2>
      <p class="max-w-sm text-sm text-muted-foreground">
        Once your servers report it, this page will show tokens, tool runs and time spent per thread, server and model.
      </p>
    </div>
  </PageShell>
</template>

<script setup lang="ts">
import { RiBarChartBoxLine } from '@remixicon/vue'

import PageShell from '@/components/layout/PageShell.vue'
</script>
