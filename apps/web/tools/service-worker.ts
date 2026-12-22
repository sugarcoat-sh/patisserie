/*
 * Builds the service worker (dist/sw.js) once the app is built: the app, cached for offline use.
 * What it holds is everything the build wrote but install.sh (the site's other files, /desktop/
 * and /environment/, aren't the app's). Its version is the files' names, which carry hashes, so
 * each build that changes anything is a new worker.
 *
 *   pages (navigations)   the network first, so a deploy shows at once; offline, the cached app
 *   the rest              the cache first: built files never change under the same name
 *
 * It also shows the notifications this device's servers send it (services/notifications.ts), and opens
 * the app on the thread of one that's tapped.
 *
 * Offline the app opens and shows what this device has (threads, messages); what's sent waits in
 * the outbox (services/messages.ts) until the server can be reached.
 */
import { createHash } from 'node:crypto'
import { readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import type { Plugin } from 'vite'

const SKIP = new Set(['install.sh', 'sw.js', 'version.json'])

/** `build`: this build's ID, written to version.json, which the app checks for a newer one (lib/app-update.ts) */
export function serviceWorker(build: string): Plugin {
  let outDir = 'dist'
  return {
    name: 'patisserie-service-worker',
    apply: 'build',
    configResolved(config) {
      outDir = config.build.outDir
    },
    closeBundle() {
      const files = walk(outDir).map((path) => `/${relative(outDir, path).split(sep).join('/')}`).filter((path) => !SKIP.has(path.slice(1))).sort()
      const version = createHash('sha256').update(files.join('\n')).digest('hex').slice(0, 12)
      writeFileSync(join(outDir, 'sw.js'), worker(version, ['/', ...files]))
      writeFileSync(join(outDir, 'version.json'), `${JSON.stringify({ build })}\n`)
    },
  }
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

/** Its source */
export const worker = (version: string, files: string[]) => `// The app, for offline use: built by tools/service-worker.ts
const CACHE = 'patisserie-${version}'
const FILES = ${JSON.stringify(files)}
/** Not the app's: the site's downloads, and version.json (always from the network: lib/app-update.ts) */
const ELSEWHERE = /^\\/(desktop|environment)\\/|^\\/(install\\.sh|version\\.json)$/
/** How long a page may take from the network before the cached app opens instead (which says so once there's a newer one) */
const NETWORK_MS = 1000

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('patisserie-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const request = event.request
  const url = new URL(request.url)
  if (request.method !== 'GET' || url.origin !== self.location.origin || ELSEWHERE.test(url.pathname)) return

  if (request.mode === 'navigate') {
    event.respondWith(page(request))
    return
  }
  event.respondWith(caches.match(request).then((cached) => cached ?? fetch(request).then((response) => {
    if (response.ok) {
      const copy = response.clone()
      void caches.open(CACHE).then((cache) => cache.put(request, copy))
    }
    return response
  })))
})

/** From one of the user's servers, encrypted for this device: { title, body, threadId? } (core's PushMessage) */
self.addEventListener('push', (event) => {
  const { title, body, threadId } = event.data.json()
  // One per thread: its latest takes the place of the one before
  event.waitUntil(self.registration.showNotification(title, {
    body, tag: threadId ?? 'patisserie', renotify: true, icon: '/icons/icon-192.png', data: { threadId },
  }))
})

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  event.waitUntil(open(event.notification.data?.threadId))
})

/** The app, on a thread: the window that's open already if there is one (lib/notification-tap.ts takes it from here) */
async function open(threadId) {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  const window = windows.find((client) => client.focused) ?? windows.find((client) => client.visibilityState === 'visible') ?? windows[0]
  if (!window) return self.clients.openWindow(threadId ? '/?thread=' + encodeURIComponent(threadId) : '/')
  if (threadId) window.postMessage({ type: 'open-thread', threadId })
  await window.focus()
}

/** The page from the network (and kept, as the app), or the kept app when that fails or is slow */
async function page(request) {
  const cache = await caches.open(CACHE)
  try {
    const response = await Promise.race([
      fetch(request),
      new Promise((_, reject) => setTimeout(() => reject(new Error('slow')), NETWORK_MS)),
    ])
    if (response.ok) void cache.put('/', response.clone())
    return response
  } catch {
    return (await cache.match('/')) ?? (await cache.match('/index.html')) ?? Response.error()
  }
}
`
