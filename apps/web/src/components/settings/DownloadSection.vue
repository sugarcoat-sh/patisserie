<!--
 The desktop app's downloads, for a browser (inside the app, This computer shows its version and
 updates instead). The newest release, from the site's desktop/latest.json (.github/workflows/pages.yml
 writes it): the installer for this computer first, then the others. The app runs servers on the
 computer it's on; everything else works the same here.
-->
<template>
  <SettingsSection v-if="!app.desktop.available" title="Desktop app" :icon="RiDownloadLine">
    <div class="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="text-sm font-medium">Patisserie for macOS and Linux</span>
        <span class="text-sm text-muted-foreground">
          Runs your coding agents on that computer: pick the agents and a folder, and it installs just those.
          {{ release ? `Version ${release.version}.` : '' }}
        </span>
      </span>
      <Button v-if="best" as="a" :href="best.href" size="sm" class="shrink-0">
        <RiDownloadLine /> Download for {{ best.label }}
      </Button>
    </div>

    <p v-if="status === 'loading'" class="px-4 py-3 text-sm text-muted-foreground">Looking for the latest release…</p>
    <p v-else-if="status === 'error'" class="px-4 py-3 text-sm text-muted-foreground">
      Couldn’t find a release.
      <button type="button" class="font-medium text-brand" @click="load">Try again</button>
    </p>
    <ul v-else class="divide-y">
      <li v-for="download in others" :key="download.file" class="flex items-center gap-3 px-4 py-3">
        <span class="flex min-w-0 flex-1 flex-col">
          <span class="text-sm font-medium">{{ download.label }}</span>
          <span class="text-xs text-muted-foreground">{{ download.detail }}</span>
        </span>
        <Button as="a" :href="download.href" variant="ghost" size="sm">
          <RiDownloadLine /> Download
        </Button>
      </li>
    </ul>
  </SettingsSection>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { RiDownloadLine } from '@remixicon/vue'

import { useAppService } from '@/services/app'
import SettingsSection from '@/components/settings/SettingsSection.vue'
import { Button } from '@/components/ui/button'

/** Where the desktop releases are published: this site's desktop/ when it's the published one */
const FEED = (import.meta.env.VITE_DOWNLOADS_URL ?? 'https://patisserie.sugarcoat.sh/desktop').replace(/\/+$/, '')

type Os = 'mac' | 'linux'
type Download = { file: string, href: string, label: string, detail: string, os: Os }

const KINDS: { match: RegExp, label: string, detail: string, os: Os }[] = [
  { match: /\.dmg$/, label: 'macOS', detail: 'Apple silicon · .dmg', os: 'mac' },
  { match: /\.AppImage$/, label: 'Linux', detail: '64-bit · AppImage, for any distribution', os: 'linux' },
  { match: /\.deb$/, label: 'Linux (Debian, Ubuntu)', detail: '64-bit · .deb', os: 'linux' },
]

const app = useAppService()

const status = ref<'loading' | 'ready' | 'error'>('loading')
const release = ref<{ version: string, downloads: Download[] } | null>(null)

/** This computer's OS, if the app runs on it (not phones and tablets) */
const here = ((): Os | null => {
  const agent = navigator.userAgent
  if (/iPhone|iPad|Android/i.test(agent) || (/Macintosh/.test(agent) && navigator.maxTouchPoints > 1)) return null
  if (/Mac/i.test(agent)) return 'mac'
  if (/Linux|X11/i.test(agent)) return 'linux'
  return null
})()

const best = computed(() => release.value?.downloads.find((download) => download.os === here) ?? null)
const others = computed(() => release.value?.downloads.filter((download) => download !== best.value) ?? [])

const load = async () => {
  status.value = 'loading'
  try {
    const response = await fetch(`${FEED}/latest.json`, { cache: 'no-cache' })
    if (!response.ok) throw new Error(String(response.status))
    const { version, files } = await response.json() as { version: string, files: string[] }
    const downloads = KINDS.flatMap((kind) => files.filter((file) => kind.match.test(file)).map((file) => ({
      file, href: `${FEED}/${encodeURIComponent(file)}`, label: kind.label, detail: kind.detail, os: kind.os,
    })))
    release.value = { version, downloads }
    status.value = downloads.length ? 'ready' : 'error'
  } catch {
    status.value = 'error'
  }
}

onMounted(() => {
  if (!app.desktop.available) void load()
})
</script>
