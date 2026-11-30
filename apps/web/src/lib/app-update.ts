/*
 * Is there a newer version of the app than this one? Each build writes version.json beside itself
 * (tools/service-worker.ts) with its ID, which this one was built with (__BUILD_ID__). Checked when
 * the app comes back to the foreground, every few minutes, and once the service worker has a new
 * version; then App.vue offers to reload. Also registers the service worker (offline use).
 */
import { ref } from 'vue'

declare const __BUILD_ID__: string

/** This build */
export const BUILD_ID: string = typeof __BUILD_ID__ === 'string' ? __BUILD_ID__ : 'dev'

/** A newer version is published: reloading gets it */
export const updateReady = ref(false)

const CHECK_EVERY_MS = 10 * 60_000

async function check(): Promise<void> {
  if (updateReady.value || !navigator.onLine) return
  try {
    const response = await fetch('/version.json', { cache: 'no-store' })
    if (!response.ok) return
    const { build } = await response.json() as { build?: string }
    if (build && build !== BUILD_ID) updateReady.value = true
  } catch {
    // Offline, or no version.json (the dev server): nothing to say
  }
}

/** The built app only: in development, the dev server always serves the latest */
export function watchForUpdates(): void {
  if (!import.meta.env.PROD) return
  let registration: ServiceWorkerRegistration | null = null
  const refresh = () => {
    void registration?.update().catch(() => {})
    void check()
  }
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').then((registered) => (registration = registered), (error) => console.warn('No offline use:', error))
    navigator.serviceWorker.addEventListener('controllerchange', () => void check())
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refresh()
  })
  window.addEventListener('online', refresh)
  setInterval(refresh, CHECK_EVERY_MS)
  void check()
}
