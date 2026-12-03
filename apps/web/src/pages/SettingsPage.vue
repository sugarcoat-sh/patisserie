<!--
 Settings, pushed over the chat, in tabs (the last one open is remembered):
  - General: appearance, the thread list, the chat
  - Servers: this computer's, adopted ones, connections, running one elsewhere
  - Devices · Credentials · Links · Account; Developer in developer mode
 What's in them:
  - Appearance: theme
  - Chat: fold finished work, the files each turn changed
  - Thread list: composable grouping, archive panel height
  - Devices: this account's admin devices; add one (pairing) or remove one (both need the account key)
  - Desktop app: its downloads (in a browser; inside the app, This computer has its updates)
  - Servers: adopted servers and their connection state; adopt ones that are advertising, allow thread containers, or remove one
  - Run a server elsewhere: the command that installs one on another computer
  - Credentials: the vault harnesses run with
  - Links: who may SSH into whom, and requests for access
  - Account: account ID, account key on this device, relays, sign out of this device
-->
<template>
  <PageShell title="Settings">
    <!-- A relay refusing this device: said up front, as it can stop servers connecting -->
    <div v-if="app.nostr.blocking.value.length" class="flex flex-col gap-1 rounded-xl border border-destructive/40 bg-destructive/5 px-4 py-3 text-sm">
      <p v-for="relay in app.nostr.blocking.value" :key="relay.url">
        <span class="font-mono">{{ relay.url.replace(/^wss?:\/\//, '') }}</span> is refusing this device: {{ relay.reason }}
      </p>
      <p class="text-muted-foreground">
        Your other relays carry on without it, but if none take what this device sends, it can’t reach your servers.
        Change your relays under Account.
      </p>
    </div>

    <!-- Tabs: one group of settings at a time. Each keeps its state while another is shown -->
    <nav class="sticky top-0 z-10 -mx-4 -mt-4 flex gap-1 overflow-x-auto bg-background/90 px-4 pt-4 pb-2 backdrop-blur md:-mx-8 md:-mt-6 md:px-8 md:pt-6" role="tablist" aria-label="Settings">
      <button
        v-for="option in tabs"
        :key="option.id"
        type="button"
        role="tab"
        :aria-selected="tab === option.id"
        :class="cn(
          'flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm transition-colors',
          tab === option.id ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground',
        )"
        @click="tab = option.id"
      >
        <component :is="option.icon" size="15" />
        {{ option.label }}
        <span v-if="option.badge" class="grid size-4 place-items-center rounded-full bg-status-attention text-[10px] font-semibold text-background">{{ option.badge }}</span>
      </button>
    </nav>

    <div v-show="tab === 'general'" class="flex flex-col gap-8" role="tabpanel">
    <SettingsSection title="Appearance" :icon="RiPaletteLine">
      <div class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <p class="text-sm font-medium">Theme</p>
          <p class="text-sm text-muted-foreground">System follows your device’s setting.</p>
        </div>
        <SegmentedControl
          v-model="settings.theme.value"
          label="Theme"
          :options="themeOptions"
          class="sm:w-80"
        />
      </div>
    </SettingsSection>

    <SettingsSection title="Thread list" :icon="RiListUnordered">
      <ThreadGroupingEditor />

      <div class="flex flex-col gap-3 p-4">
        <div class="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <p class="text-sm font-medium">Archived threads panel</p>
            <p class="text-sm text-muted-foreground">
              <template v-if="settings.archiveHeightMode.value === 'auto'">Opens just tall enough for its threads.</template>
              <template v-else>Opens to the size you choose. Drag its top edge in the sidebar to adjust.</template>
            </p>
          </div>
          <SegmentedControl
            v-model="settings.archiveHeightMode.value"
            label="Archived threads panel height"
            :options="archiveOptions"
            class="sm:w-72"
          />
        </div>

        <!-- Custom size -->
        <div v-if="settings.archiveHeightMode.value === 'custom'" class="flex items-center gap-4">
          <SliderRoot
            :model-value="[archivePercent]"
            :min="10"
            :max="50"
            :step="5"
            class="relative flex h-6 flex-1 touch-none items-center select-none"
            @update:model-value="(value) => value && (settings.archiveHeight.value = value[0]! / 100)"
          >
            <SliderTrack class="relative h-1.5 grow overflow-hidden rounded-full bg-muted">
              <SliderRange class="absolute h-full rounded-full bg-brand" />
            </SliderTrack>
            <SliderThumb aria-label="Archived threads panel size" class="block size-4 rounded-full border-2 border-brand bg-background shadow outline-none focus-visible:ring-4 focus-visible:ring-ring/30" />
          </SliderRoot>
          <span class="w-28 text-right text-sm text-muted-foreground tabular-nums">{{ archivePercent }}% of the list</span>
        </div>
      </div>
    </SettingsSection>

    <SettingsSection title="Chat" :icon="RiChat3Line">
      <label class="flex items-center gap-3 px-4 py-3">
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-medium">Fold finished work</span>
          <span class="block text-sm text-muted-foreground">Once a turn is done, its thinking and tool calls fold behind one line, leaving the reply.</span>
        </span>
        <input v-model="settings.collapseFinishedWork.value" type="checkbox" class="size-4 shrink-0 accent-brand">
      </label>
      <label class="flex items-center gap-3 px-4 py-3">
        <span class="min-w-0 flex-1">
          <span class="block text-sm font-medium">Files changed</span>
          <span class="block text-sm text-muted-foreground">Under a finished turn: the files it changed, with lines added and removed. Needs the thread’s folder to be a git repository.</span>
        </span>
        <input v-model="settings.showTurnChanges.value" type="checkbox" class="size-4 shrink-0 accent-brand">
      </label>
    </SettingsSection>
    </div>

    <div v-show="tab === 'devices'" class="flex flex-col gap-8" role="tabpanel">
    <SettingsSection title="Devices" :icon="RiDeviceLine">
      <div v-if="app.mesh.lostThisDevice.value" class="flex flex-col gap-3 border-b px-4 py-3">
        <p class="text-sm">
          Your relays no longer have the record that makes this device part of your account (it was on a
          relay that’s gone), so your servers won’t accept what it asks, adopting included.
          Your account key can write it again.
        </p>
        <Button v-if="identity.accountKey.value" size="sm" class="self-start" :disabled="restoring" @click="restoreThisDevice">
          {{ restoring ? 'Restoring…' : 'Restore this device' }}
        </Button>
        <AccountKeyForm v-else reason="Enter your account key to restore this device." />
        <p v-if="restoreError" class="text-xs text-destructive">Couldn’t restore it: {{ restoreError }}</p>
      </div>
      <ul class="divide-y">
        <li v-for="device in app.mesh.devices.value" :key="device.id" class="flex items-center gap-3 px-4 py-3">
          <component :is="deviceIcon(device.name)" size="18" class="shrink-0 text-muted-foreground" />
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="truncate text-sm font-medium">{{ device.name }}</span>
            <span class="text-xs text-muted-foreground">{{ device.current ? 'This device' : 'Can manage your servers' }}</span>
          </span>
          <template v-if="!device.current">
            <template v-if="confirming === device.id">
              <Button variant="ghost" size="sm" @click="confirming = null">Cancel</Button>
              <Button variant="destructive" size="sm" :disabled="!identity.accountKey.value" @click="removeDevice(device.id)">Remove</Button>
            </template>
            <Button v-else variant="ghost" size="sm" class="text-muted-foreground" @click="confirming = device.id">Remove</Button>
          </template>
        </li>
      </ul>
      <div v-if="confirmingDevice && !identity.accountKey.value" class="px-4 py-3">
        <AccountKeyForm :reason="`Removing ${confirmingDevice.name} takes your account key.`" />
      </div>
      <button
        type="button"
        class="flex w-full items-center gap-3 rounded-b-xl border-t px-4 py-3 text-left text-sm font-medium text-brand transition-colors hover:bg-accent/50"
        @click="app.navigation.push('add-device')"
      >
        <RiAddLine size="18" class="shrink-0" />
        Add a device
        <RiArrowRightSLine size="18" class="ml-auto text-muted-foreground" />
      </button>
    </SettingsSection>

    </div>

    <div v-show="tab === 'servers'" class="flex flex-col gap-8" role="tabpanel">
    <ThisComputerSection />

    <DownloadSection />

    <SettingsSection title="Servers" :icon="RiServerLine">
      <ul class="divide-y">
        <li v-for="server in app.servers.servers.value" :key="server.id" class="flex flex-col gap-2 px-4 py-3">
          <div class="flex items-center gap-3">
          <span :class="cn('size-2 shrink-0 rounded-full', serverStates[server.state].dot)" />
          <span class="flex min-w-0 flex-1 flex-col">
            <span class="truncate text-sm font-medium">{{ server.name }}</span>
            <span class="text-xs text-muted-foreground">
              {{ serverStates[server.state].label }}<template v-if="server.state === 'connected' && server.relayedVia">
                <span title="This device can’t connect to it directly, so another server passes the connection on. It can’t read it: it stays encrypted end to end"> via {{ server.relayedVia.map((relay) => relay.name).join(' → ') }}</span>
              </template> · <template v-if="server.bridge">
                <span title="It runs no threads: it carries connections between your other servers and devices, which stay encrypted end to end">Bridge</span>
              </template><template v-else>{{ threadCounts[server.id] ?? 0 }} thread{{ threadCounts[server.id] === 1 ? '' : 's' }}</template>
            </span>
          </span>
          <label v-if="server.capabilities.includes('spawn')" class="flex items-center gap-1.5 text-xs text-muted-foreground" title="Run each new thread in its own container">
            <input
              type="checkbox"
              class="accent-brand"
              :checked="app.mesh.view.value?.spawners.has(server.id)"
              @change="(event) => app.mesh.setSpawnGrant(server.id, (event.target as HTMLInputElement).checked)"
            >
            Thread containers
          </label>
          <template v-if="confirming === server.id">
            <Button variant="ghost" size="sm" @click="confirming = null">Cancel</Button>
            <Button variant="destructive" size="sm" @click="removeServer(server.id)">Remove</Button>
          </template>
          <Button v-else variant="ghost" size="sm" class="text-muted-foreground" @click="confirming = server.id">Remove</Button>
          </div>
          <ServerUpdates :server="server" />
        </li>
      </ul>

      <template v-if="waiting.length">
        <p class="border-t px-4 pt-3 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">Waiting to be adopted</p>
        <ul class="divide-y">
          <li v-for="advert in waiting" :key="advert.pubkey" class="flex flex-wrap items-center gap-3 px-4 py-3">
            <span class="flex min-w-0 flex-1 flex-col">
              <span class="truncate text-sm font-medium">{{ advert.name }}</span>
              <span class="text-xs text-muted-foreground">
                <template v-if="isBridge(advert.capabilities)">Bridge · </template>Code <span class="font-mono text-foreground">{{ advert.fingerprint }}</span> · check it matches the server’s logs
              </span>
            </span>
            <label v-if="advert.capabilities.includes('spawn')" class="flex items-center gap-1.5 text-xs text-muted-foreground">
              <input v-model="allowSpawn[advert.pubkey]" type="checkbox" class="accent-brand">
              Thread containers
            </label>
            <Button size="sm" :disabled="adopting === advert.pubkey" @click="adopt(advert)">
              {{ adopting === advert.pubkey ? 'Adopting…' : 'Adopt' }}
            </Button>
            <p v-if="adoptError[advert.pubkey]" class="basis-full text-xs text-destructive">
              Couldn’t adopt it: {{ adoptError[advert.pubkey] }}
            </p>
          </li>
        </ul>
      </template>
      <p v-else class="border-t px-4 py-3 text-xs text-muted-foreground">
        To add a server, run one on another computer (Run a server elsewhere, below). It appears here to adopt.
      </p>
    </SettingsSection>

    <ConnectionsSection />

    <RemoteServerSection />

    </div>

    <div v-show="tab === 'credentials'" class="flex flex-col gap-8" role="tabpanel">
    <CredentialsSection />
    <SecretsSection />

    </div>

    <div v-show="tab === 'links'" class="flex flex-col gap-8" role="tabpanel">
    <LinksSection />

    </div>

    <div v-show="tab === 'developer'" class="flex flex-col gap-8" role="tabpanel">
    <!-- Only once turned on (tap the logo 7 times); turning it off hides this again -->
    <SettingsSection v-if="app.settings.devMode.value" title="Developer" :icon="RiBugLine">
      <div class="flex items-center gap-3 px-4 py-3">
        <div class="min-w-0 flex-1">
          <p class="text-sm font-medium">Developer mode</p>
          <p class="text-sm text-muted-foreground">Copy or download a thread’s transcript from the top-right of the chat.</p>
        </div>
        <Button variant="outline" size="sm" @click="app.settings.devMode.value = false">Turn off</Button>
      </div>
    </SettingsSection>

    <NostrSection v-if="app.settings.devMode.value" />

    </div>

    <div v-show="tab === 'account'" class="flex flex-col gap-8" role="tabpanel">
    <SettingsSection title="Account" :icon="RiUserLine">
      <div class="flex items-center gap-3 px-4 py-3">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Account ID</span>
          <span class="truncate font-mono text-sm text-muted-foreground">{{ identity.account.value?.id }}</span>
        </span>
        <CopyButton v-if="identity.account.value" :text="identity.account.value.id" variant="ghost" />
      </div>
      <div class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Account key</span>
          <span class="text-sm text-muted-foreground">
            {{ identity.accountKey.value
              ? 'Kept on this device, so it can add and remove devices without asking.'
              : 'Not kept here. Adding or removing a device asks for your 24 words.' }}
          </span>
        </span>
        <Button v-if="identity.accountKey.value" variant="outline" size="sm" class="shrink-0" @click="identity.forgetAccountKey()">Forget it</Button>
      </div>
      <div class="flex flex-col gap-2 px-4 py-3">
        <span class="flex flex-col">
          <span class="text-sm font-medium">Relays</span>
          <span class="text-sm text-muted-foreground">Where this device finds and reaches your servers. Changes apply when the app reloads.</span>
        </span>
        <Input v-model="relaysText" class="font-mono text-sm" @change="saveRelays" />
        <RelayStatusList class="pt-1" />
      </div>
      <div class="flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">Sign out of this device</span>
          <span class="text-sm text-muted-foreground">You’ll need another device or your account key to sign back in.</span>
        </span>
        <div class="flex shrink-0 gap-2">
          <template v-if="confirming === 'sign-out'">
            <Button variant="ghost" size="sm" @click="confirming = null">Cancel</Button>
            <Button variant="destructive" size="sm" @click="signOut">Sign out</Button>
          </template>
          <Button v-else variant="outline" size="sm" @click="confirming = 'sign-out'">
            <RiLogoutBoxRLine />
            Sign out
          </Button>
        </div>
      </div>
    </SettingsSection>
    </div>

    <p class="px-1 pb-2 text-center text-xs text-muted-foreground">Patisserie · version <span class="font-mono">{{ BUILD_ID }}</span></p>
  </PageShell>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { SliderRange, SliderRoot, SliderThumb, SliderTrack } from 'reka-ui'
import {
  RiAddLine,
  RiBugLine,
  RiChat3Line,
  RiKey2Line,
  RiLinksLine,
  RiSettings3Line,
  RiArrowRightSLine,
  RiComputerLine,
  RiDeviceLine,
  RiLogoutBoxRLine,
  RiSmartphoneLine,
  RiUserLine,
  RiListUnordered,
  RiMoonLine,
  RiPaletteLine,
  RiServerLine,
  RiSunLine,
} from '@remixicon/vue'

import { cn } from '@/lib/utils'
import { BUILD_ID } from '@/lib/app-update'
import { useAppService } from '@/services/app'
import { isBridge, type ConnectionState } from '@/services/servers'

import PageShell from '@/components/layout/PageShell.vue'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import ServerUpdates from '@/components/settings/ServerUpdates.vue'
import CredentialsSection from '@/components/settings/CredentialsSection.vue'
import SecretsSection from '@/components/settings/SecretsSection.vue'
import LinksSection from '@/components/settings/LinksSection.vue'
import NostrSection from '@/components/settings/NostrSection.vue'
import RelayStatusList from '@/components/settings/RelayStatusList.vue'
import ConnectionsSection from '@/components/settings/ConnectionsSection.vue'
import ThisComputerSection from '@/components/settings/ThisComputerSection.vue'
import DownloadSection from '@/components/settings/DownloadSection.vue'
import RemoteServerSection from '@/components/settings/RemoteServerSection.vue'
import AccountKeyForm from '@/components/auth/AccountKeyForm.vue'
import ThreadGroupingEditor from '@/components/settings/ThreadGroupingEditor.vue'
import SegmentedControl from '@/components/ui/segmented/SegmentedControl.vue'
import { Button } from '@/components/ui/button'
import { CopyButton } from '@/components/ui/copy-button'
import { Input } from '@/components/ui/input'
import type { SeenAdvert } from '@patisserie/core'

const app = useAppService()
const settings = app.settings
const identity = app.identity

/** The groups of settings, one tab each. Developer only shows in developer mode */
const tabs = computed(() => [
  { id: 'general', label: 'General', icon: RiSettings3Line },
  { id: 'servers', label: 'Servers', icon: RiServerLine, badge: waiting.value.length || undefined },
  { id: 'devices', label: 'Devices', icon: RiDeviceLine },
  { id: 'credentials', label: 'Credentials', icon: RiKey2Line },
  { id: 'links', label: 'Links', icon: RiLinksLine, badge: app.mesh.view.value?.linkRequests?.length || undefined },
  { id: 'account', label: 'Account', icon: RiUserLine },
  ...(settings.devMode.value ? [{ id: 'developer', label: 'Developer', icon: RiBugLine }] : []),
])
/** The tab open, remembered; one that's gone (developer mode turned off) falls back to General */
const tab = computed({
  get: () => (tabs.value.some((option) => option.id === settings.settingsTab.value) ? settings.settingsTab.value : 'general'),
  set: (value: string) => (settings.settingsTab.value = value),
})

/** Server or device id (or 'sign-out') waiting for a second tap to confirm */
const confirming = ref<string | null>(null)
const confirmingDevice = computed(() => app.mesh.devices.value.find((device) => device.id === confirming.value))

/** Revoke the device, then move the mesh and vault to new keys it never sees */
const removeDevice = async (deviceId: string) => {
  confirming.value = null
  await app.mesh.removeDevice(deviceId, identity.accountKey.value!)
  await app.vault.rotate()
}

const deviceIcon = (name: string) => (/iOS|Android/.test(name) ? RiSmartphoneLine : RiComputerLine)

/** Nodes to adopt by hand: not the ones on this computer, which the desktop app adopts itself */
const waiting = computed(() => app.mesh.available.value.filter((advert) => !app.desktop.local.value.has(advert.pubkey)))

/** Thread containers are allowed unless unticked */
const allowSpawn = ref<Record<string, boolean>>({})
const adopting = ref<string | null>(null)
const adoptError = ref<Record<string, string>>({})
const adopt = async (advert: SeenAdvert) => {
  adopting.value = advert.pubkey
  delete adoptError.value[advert.pubkey]
  try {
    await app.mesh.adopt(advert, { allowSpawn: allowSpawn.value[advert.pubkey] ?? true })
  } catch (error) {
    adoptError.value[advert.pubkey] = (error as Error).message
  } finally {
    adopting.value = null
  }
}

const restoring = ref(false)
const restoreError = ref('')
const restoreThisDevice = async () => {
  restoring.value = true
  restoreError.value = ''
  try {
    await app.mesh.restoreThisDevice(identity.accountKey.value!)
  } catch (error) {
    restoreError.value = (error as Error).message
  } finally {
    restoring.value = false
  }
}

const removeServer = async (serverId: string) => {
  confirming.value = null
  await app.mesh.remove(serverId)
}

const relaysText = ref(settings.relays.value.join(', '))
const saveRelays = () => {
  const urls = relaysText.value.split(/[\s,]+/).filter(Boolean)
  if (urls.length > 0) settings.relays.value = urls
}

const signOut = async () => {
  // Leave the app on the chat, so signing back in starts there
  await app.navigation.home()
  await identity.signOut()
}

const themeOptions = [
  { value: 'system' as const, label: 'System', icon: RiComputerLine },
  { value: 'light' as const, label: 'Light', icon: RiSunLine },
  { value: 'dark' as const, label: 'Dark', icon: RiMoonLine },
]

const archiveOptions = [
  { value: 'auto' as const, label: 'Fit' },
  { value: 'custom' as const, label: 'Custom' },
]

const archivePercent = computed(() => Math.round(settings.archiveHeight.value * 100))

const serverStates: Record<ConnectionState, { label: string, dot: string }> = {
  connected: { label: 'Connected', dot: 'bg-status-done' },
  connecting: { label: 'Connecting…', dot: 'bg-status-attention animate-status-pulse' },
  offline: { label: 'Offline', dot: 'bg-status-error' },
}

const threadCounts = computed(() => {
  const counts: Record<string, number> = {}
  for (const thread of app.threads.sortedThreads.value) counts[thread.serverId] = (counts[thread.serverId] ?? 0) + 1
  return counts
})
</script>
