<!--
 Plan limits, on the Usage page: how much of each harness's subscription is used, per account.
  - A card per harness account: its 5-hour and weekly windows as meters, paced against the time left,
    and beside them how the one picked filled up and where it's heading (LimitChart)
  - Servers signed in to the same account share a card (by the account they report; where they
    disagree, the reading with less left); one that can't read a harness's limits says why
  - Claude's vault token can't read usage: a server can be signed in just for that (LimitsSignIn)
  - Servers send it as it changes, with every request their agents make, so it's there on opening.
    Refresh has them ask the provider. While this is open they're also asked now and then, so they look
    again when no agent is working; those from before they sent it, every few seconds
 Servers from before `harness.limits` aren't asked, and one from before its history has no line, only now.
-->
<template>
  <section v-if="limits.asking.value.length || cards.length" class="flex flex-col gap-2.5">
    <div class="flex items-center justify-between gap-3 px-1">
      <h2 class="text-sm font-semibold">Plan limits</h2>
      <div class="flex items-center gap-2 text-xs text-muted-foreground">
        <span v-if="updatedAt">Updated {{ formatRelativeTime(updatedAt, now) === 'now' ? 'just now' : `${formatRelativeTime(updatedAt, now)} ago` }}</span>
        <Button variant="ghost" size="icon" class="size-7" :disabled="limits.loading.value" title="Refresh" aria-label="Refresh plan limits" @click="limits.refresh(true)">
          <RiRefreshLine :class="cn('size-4', limits.loading.value && 'motion-safe:animate-spin')" />
        </Button>
      </div>
    </div>

    <p v-if="!cards.length" class="rounded-xl border bg-card px-4 py-3 text-sm text-muted-foreground">
      {{ limits.loading.value ? 'Asking your servers…' : 'None of your servers could say.' }}
    </p>

    <div v-for="card in cards" :key="card.key" class="@container flex flex-col gap-3 rounded-xl border bg-card p-4">
      <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <div class="flex items-center gap-2">
          <span class="text-sm font-semibold">{{ harnessName(card.limits.harness) }}</span>
          <span v-if="card.limits.plan" class="rounded-full bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground">{{ planName(card.limits.plan) }}</span>
        </div>
        <span class="max-w-full truncate text-xs text-muted-foreground" :title="servedBy(card)">via {{ servedBy(card) }}</span>
      </div>

      <div v-if="shown(card)" class="grid gap-x-5 gap-y-4 @xl:grid-cols-[14rem_minmax(0,1fr)]">
        <div class="-mx-1 grid grid-cols-2 content-start gap-1 @max-sm:grid-cols-1 @xl:grid-cols-1" role="radiogroup" :aria-label="`${harnessName(card.limits.harness)} limit in the chart`" @keydown="onKeydown($event, card)">
          <template v-for="kind in KINDS" :key="kind">
            <LimitMeter v-if="card.limits[kind]" :window="card.limits[kind]" :now="now" :selected="shown(card) === kind" @click="picked[card.key] = kind" />
          </template>
        </div>
        <LimitChart :key="shown(card)" :window="card.limits[shown(card)!]!" :samples="limits.samples(card, shown(card)!)" :now="now" />
      </div>
      <template v-else>
        <p class="text-sm text-muted-foreground">{{ card.limits.unavailable ?? 'No limits reported.' }}</p>
        <LimitsSignIn v-if="card.limits.harness === 'claude' && limits.signInServers('claude').length" harness="claude" account="Claude" />
      </template>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { HarnessId } from '@patisserie/core'
import { RiRefreshLine } from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/lib/format'
import { planName, type LimitsCard, type WindowKind } from '@/lib/plan-limits'
import { useAppService } from '@/services/app'
import { HARNESS_NAMES } from '@/services/composer'
import { Button } from '@/components/ui/button'
import LimitChart from '@/components/usage/LimitChart.vue'
import LimitMeter from '@/components/usage/LimitMeter.vue'
import LimitsSignIn from '@/components/usage/LimitsSignIn.vue'

const app = useAppService()
const limits = app.limits

const REFRESH_MS = 10_000
/** The target and the countdowns move with the clock */
const TICK_MS = 15_000

const cards = computed(() => limits.cards.value)

const KINDS = ['session', 'weekly'] as const
/** The window each card's chart shows, by card: the short one until another is picked */
const picked = ref<Record<string, WindowKind>>({})
const shown = (card: LimitsCard): WindowKind | undefined => [picked.value[card.key], ...KINDS].find((kind) => kind && card.limits[kind])
const onKeydown = (event: KeyboardEvent, card: LimitsCard) => {
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return
  const other = KINDS.find((kind) => kind !== shown(card) && card.limits[kind])
  if (!other) return
  event.preventDefault()
  picked.value[card.key] = other
  const group = event.currentTarget as HTMLElement
  void nextTick(() => group.querySelector<HTMLElement>('[aria-checked=true]')?.focus())
}
const now = ref(Date.now())
// What has just come in is as of now, not of the last tick
watch(cards, () => (now.value = Date.now()))
const updatedAt = computed(() => Math.max(0, ...cards.value.map((card) => card.limits.at)) || null)

const harnessName = (harness: HarnessId) => HARNESS_NAMES[harness] ?? harness
const servedBy = (card: LimitsCard) => card.serverIds.map((id) => app.servers.get(id)?.name ?? 'a removed server').join(', ')

let refresher: ReturnType<typeof setInterval> | undefined
let ticker: ReturnType<typeof setInterval> | undefined
onMounted(() => {
  void limits.refresh()
  refresher = setInterval(() => void limits.refresh(), REFRESH_MS)
  ticker = setInterval(() => (now.value = Date.now()), TICK_MS)
})
onBeforeUnmount(() => {
  clearInterval(refresher)
  clearInterval(ticker)
})

// A server that connects while the page is open is asked straight away
watch(() => limits.asking.value.map((server) => server.id).join(), (ids, previous) => {
  if (ids && ids !== previous) void limits.refresh()
})
</script>
