<!--
 Per-thread options for the next message: model (+ reasoning effort), approval mode, server.
 The server ("Run on") is only picked for a draft; once the first message is sent the thread lives
 there, so the chip just says where it runs.
  - Wide composer: a chip per option
  - Narrow composer (container query): one chip showing model · server, holding everything
 Reasoning effort lives on the model chip rather than in its own menu:
  - The chip shows a small effort meter
  - Right-click (or hold on touch) opens a slider; on touch, hold and slide to scrub
  - "Reasoning effort ›" in the menu opens the same slider
 Auto-approve is tinted so it's never on without the user noticing.
-->
<template>
  <div class="flex min-w-0 items-center gap-0.5">
    <!-- Wide: a chip per option -->
    <div class="hidden min-w-0 items-center gap-0.5 @xl:flex">
      <ReasoningHold ref="wideHold" :thread-id="thread.id">
        <DropdownMenu v-model:open="wideModelMenu">
          <DropdownMenuTrigger as-child>
            <button type="button" :class="chipClass" title="Model · right-click for reasoning">
              <RiSparklingLine size="14" />
              <span class="truncate">{{ modelLabel }}</span>
              <EffortMeter :levels="levels" :effort="state.effort" class="ml-0.5 text-brand" />
              <RiArrowDownSLine size="14" class="shrink-0 opacity-60" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent @close-auto-focus="(event: Event) => onMenuClosed(event, wideHold)">
            <DropdownMenuLabel>Model</DropdownMenuLabel>
            <DropdownMenuRadioGroup :model-value="modelKey(model)" @update:model-value="chooseModel">
              <template v-for="group in modelGroups" :key="group.harness">
                <DropdownMenuLabel v-if="modelGroups.length > 1" class="text-xs font-normal text-muted-foreground">{{ group.name }}</DropdownMenuLabel>
                <DropdownMenuRadioItem v-for="option in group.models" :key="option.id" :value="modelKey(option)" :disabled="!canSwitch || !option.id">{{ option.label }}</DropdownMenuRadioItem>
              </template>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem :disabled="!canSwitch || !levels.length" @select="reasoningRequested = true">
              <RiBrain2Line size="16" />
              Reasoning effort
              <span class="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                {{ effortLabel }}
                <RiArrowRightSLine size="14" />
              </span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </ReasoningHold>

      <DropdownMenu v-model:open="approvalMenu">
        <DropdownMenuTrigger as-child>
          <button
            type="button"
            :class="cn(chipClass, state.approval === 'auto' && 'text-status-attention hover:text-status-attention')"
            title="Approval mode"
          >
            <component :is="approvals[state.approval].icon" size="14" />
            <span>{{ approvals[state.approval].short }}</span>
            <RiArrowDownSLine size="14" class="shrink-0 opacity-60" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent class="w-72">
          <DropdownMenuLabel>Approval</DropdownMenuLabel>
          <DropdownMenuRadioGroup :model-value="state.approval" @update:model-value="(v) => set('approval', v as ApprovalMode)">
            <DropdownMenuRadioItem v-for="(approval, key) in approvals" :key="key" :value="key">
              <span class="flex flex-col">
                <span>{{ approval.label }}</span>
                <span class="text-xs text-muted-foreground">{{ approval.description }}</span>
              </span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <!-- Where it runs: chosen before the first message, fixed after it (its files and history live there) -->
      <span
        v-if="!draft"
        :class="cn(chipClass, 'cursor-default hover:bg-transparent hover:text-muted-foreground')"
        :title="`Runs on ${server?.name ?? 'its server'}. A thread stays on the server it started on; start a new thread to use another.`"
      >
        <RiServerLine size="14" />
        <span class="truncate">{{ server?.name ?? 'Its server' }}</span>
      </span>
      <DropdownMenu v-else v-model:open="serverMenu">
        <DropdownMenuTrigger as-child>
          <button type="button" :class="chipClass" title="Where this thread will run">
            <RiServerLine size="14" />
            <span class="truncate">{{ server?.name ?? 'No server' }}</span>
            <RiArrowDownSLine size="14" class="shrink-0 opacity-60" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent class="w-72">
          <DropdownMenuLabel class="flex flex-col gap-0.5">
            <span>Run on</span>
            <span class="text-xs font-normal text-muted-foreground">Where the agent works. It can’t move once you send the first message.</span>
          </DropdownMenuLabel>
          <DropdownMenuRadioGroup :model-value="thread.serverId" @update:model-value="(v) => app.threads.setServer(thread.id, String(v))">
            <DropdownMenuRadioItem
              v-for="option in app.servers.workspaces.value"
              :key="option.id"
              :value="option.id"
              :disabled="option.state === 'offline'"
            >
              <span class="truncate">{{ option.name }}</span>
              <span v-if="option.state !== 'connected'" class="ml-auto text-xs text-muted-foreground">{{ option.state }}</span>
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>

    <!-- Narrow: one chip (model · server) holding everything -->
    <div class="flex min-w-0 @xl:hidden">
      <ReasoningHold ref="narrowHold" :thread-id="thread.id">
        <DropdownMenu v-model:open="narrowMenu">
          <DropdownMenuTrigger as-child>
            <button
              type="button"
              :class="cn(chipClass, state.approval === 'auto' && 'text-status-attention hover:text-status-attention')"
              aria-label="Message options"
            >
              <RiSparklingLine size="14" class="shrink-0" />
              <span class="truncate">{{ modelLabel }}</span>
              <EffortMeter :levels="levels" :effort="state.effort" class="text-brand" />
              <span class="shrink-0 opacity-50">·</span>
              <span class="truncate">{{ server?.name ?? 'No server' }}</span>
              <RiArrowDownSLine size="14" class="shrink-0 opacity-60" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent class="w-72" @close-auto-focus="(event: Event) => onMenuClosed(event, narrowHold)">
            <DropdownMenuLabel>Model</DropdownMenuLabel>
            <DropdownMenuRadioGroup :model-value="modelKey(model)" @update:model-value="chooseModel">
              <template v-for="group in modelGroups" :key="group.harness">
                <DropdownMenuLabel v-if="modelGroups.length > 1" class="text-xs font-normal text-muted-foreground">{{ group.name }}</DropdownMenuLabel>
                <DropdownMenuRadioItem v-for="option in group.models" :key="option.id" :value="modelKey(option)" :disabled="!canSwitch || !option.id">{{ option.label }}</DropdownMenuRadioItem>
              </template>
            </DropdownMenuRadioGroup>
            <DropdownMenuItem :disabled="!canSwitch || !levels.length" @select="reasoningRequested = true">
              <RiBrain2Line size="16" />
              Reasoning effort
              <span class="ml-auto flex items-center gap-1.5 text-xs text-muted-foreground">
                {{ effortLabel }}
                <RiArrowRightSLine size="14" />
              </span>
            </DropdownMenuItem>

            <DropdownMenuSeparator />
            <DropdownMenuLabel>Approval</DropdownMenuLabel>
            <DropdownMenuRadioGroup :model-value="state.approval" @update:model-value="(v) => set('approval', v as ApprovalMode)">
              <DropdownMenuRadioItem v-for="(approval, key) in approvals" :key="key" :value="key">{{ approval.label }}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>

            <DropdownMenuSeparator />
            <template v-if="draft">
              <DropdownMenuLabel class="flex flex-col gap-0.5">
                <span>Run on</span>
                <span class="text-xs font-normal text-muted-foreground">Fixed once you send the first message.</span>
              </DropdownMenuLabel>
              <DropdownMenuRadioGroup :model-value="thread.serverId" @update:model-value="(v) => app.threads.setServer(thread.id, String(v))">
                <DropdownMenuRadioItem
                  v-for="option in app.servers.workspaces.value"
                  :key="option.id"
                  :value="option.id"
                  :disabled="option.state === 'offline'"
                >
                  <span class="truncate">{{ option.name }}</span>
                  <span v-if="option.state !== 'connected'" class="ml-auto text-xs text-muted-foreground">{{ option.state }}</span>
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </template>
            <DropdownMenuLabel v-else class="flex flex-col gap-0.5">
              <span>Runs on {{ server?.name ?? 'its server' }}</span>
              <span class="text-xs font-normal text-muted-foreground">A thread stays where it started; start a new thread to use another server.</span>
            </DropdownMenuLabel>
          </DropdownMenuContent>
        </DropdownMenu>
      </ReasoningHold>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue'
import {
  RiArrowDownSLine,
  RiArrowRightSLine,
  RiBrain2Line,
  RiFlashlightLine,
  RiServerLine,
  RiShieldCheckLine,
  RiShieldLine,
  RiSparklingLine,
} from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { pageActiveKey } from '@/lib/page'
import { useAppService } from '@/services/app'
import { HARNESS_NAMES, type ApprovalMode, type ComposerOptions, type Model } from '@/services/composer'
import { isDraft, type Thread } from '@/services/threads'

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import EffortMeter from '@/components/chat/EffortMeter.vue'
import ReasoningHold from '@/components/chat/ReasoningHold.vue'

const props = defineProps<{
  thread: Thread
}>()

const app = useAppService()

const state = computed(() => app.composer.options(props.thread.id))
const server = computed(() => app.servers.get(props.thread.serverId))
/** Only a draft can change server: a thread's files and history are where it started */
const draft = computed(() => isDraft(props.thread))
const canSwitch = computed(() => draft.value || !!props.thread.meta?.modelRevision)
const model = computed(() => app.composer.model(props.thread.id))
const modelKey = (model: Model) => `${model.harness}:${model.id}`
const chooseModel = (key: unknown) => {
  const chosen = app.composer.models(props.thread.id).find((option) => modelKey(option) === key)
  if (chosen) app.composer.setOption(props.thread.id, 'model', chosen.id, chosen.harness)
}
const modelGroups = computed(() => {
  const groups = new Map<Model['harness'], Model[]>()
  for (const option of app.composer.models(props.thread.id)) groups.set(option.harness, [...groups.get(option.harness) ?? [], option])
  return [...groups].map(([harness, models]) => ({ harness, name: HARNESS_NAMES[harness], models }))
})
const modelLabel = computed(() => model.value.label)
const levels = computed(() => model.value.reasoning)
const effortLabel = computed(() => levels.value.find((level) => level.id === state.value.effort)?.label ?? state.value.effort)

const set = <K extends keyof ComposerOptions>(key: K, value: ComposerOptions[K]) => {
  app.composer.setOption(props.thread.id, key, value)
}

const wideModelMenu = ref(false)
const narrowMenu = ref(false)
const approvalMenu = ref(false)
const serverMenu = ref(false)

// Opening a chip's menu replaces its reasoning popover rather than stacking on it
watch(wideModelMenu, (open) => open && wideHold.value?.close())
watch(narrowMenu, (open) => open && narrowHold.value?.close())

// "Reasoning effort ›" opens the slider once the menu has closed,
// skipping the menu's usual focus return so the popover doesn't immediately dismiss
const wideHold = ref<InstanceType<typeof ReasoningHold> | null>(null)
const narrowHold = ref<InstanceType<typeof ReasoningHold> | null>(null)
const reasoningRequested = ref(false)

const onMenuClosed = (event: Event, hold: InstanceType<typeof ReasoningHold> | null) => {
  if (!reasoningRequested.value) return
  event.preventDefault()
  reasoningRequested.value = false
  hold?.open()
}

// Close everything as soon as the page starts moving away (e.g. the drawer opening),
// rather than leaving menus hanging over the next page
const pageActive = inject(pageActiveKey, ref(true))
watch(pageActive, (active) => {
  if (active) return
  wideModelMenu.value = false
  narrowMenu.value = false
  approvalMenu.value = false
  serverMenu.value = false
  wideHold.value?.close()
  narrowHold.value?.close()
})

const approvals = {
  ask: { label: 'Ask every time', short: 'Ask first', icon: RiShieldLine, description: 'Approve each action before it runs' },
  risky: { label: 'Ask for risky actions', short: 'Ask if risky', icon: RiShieldCheckLine, description: 'Edits run freely; deleting, deploying or migrating needs approval' },
  auto: { label: 'Auto-approve', short: 'Auto-approve', icon: RiFlashlightLine, description: 'Never asks. Only for trusted folders' },
} satisfies Record<ApprovalMode, unknown>

const chipClass = 'flex h-8 min-w-0 items-center gap-1.5 rounded-lg px-2 text-xs font-medium whitespace-nowrap text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground data-[state=open]:bg-accent data-[state=open]:text-accent-foreground'
</script>
