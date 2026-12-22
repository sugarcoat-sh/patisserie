import type { PushTarget } from '@patisserie/core'

/*
 * What the browser does for notifications (services/notifications.ts): asking the user, subscribing to
 * its push service, and the notifications showing. The service worker (tools/service-worker.ts) shows them
 */

/** Why there can't be any here: the desktop app's window has no push service, an iPhone gives one only to apps on its home screen */
export type NoPush = 'desktop' | 'home-screen' | 'browser'

export type VapidKeys = PushTarget['vapid']
/** Where the browser takes messages, and the key they're to be signed with */
export type Subscription = Omit<PushTarget, 'vapid'> & { publicKey: string }

export type PushBrowser = {
  missing: NoPush | undefined
  permission: () => NotificationPermission
  /** Ask the user. Only as they tap something, and before waiting for anything */
  ask: () => Promise<NotificationPermission>
  subscription: () => Promise<Subscription | undefined>
  subscribe: (publicKey: string) => Promise<Subscription>
  unsubscribe: () => Promise<void>
  /** Take down a thread's notification, if it's showing */
  clear: (threadId: string) => Promise<void>
}

/** The service worker is registered as the app loads: long before this, or not at all */
const WORKER_MS = 10_000

const encode = (bytes: ArrayBuffer | Uint8Array | null) => btoa(String.fromCharCode(...new Uint8Array(bytes ?? [])))
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const decode = (text: string) => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), (char) => char.charCodeAt(0))

/** A key pair for servers to sign their messages with: the push service takes them from nobody else */
export async function vapidKeys(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
  const { d } = await crypto.subtle.exportKey('jwk', pair.privateKey)
  return { publicKey: encode(await crypto.subtle.exportKey('raw', pair.publicKey)), privateKey: d! }
}

function whyNot(): NoPush | undefined {
  if (window.patisserieDesktop) return 'desktop'
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return import.meta.env.PROD ? undefined : 'browser'
  const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  return apple && !window.matchMedia('(display-mode: standalone)').matches ? 'home-screen' : 'browser'
}

export function pushBrowser(): PushBrowser {
  const worker = () => Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error('The app isn’t set up for offline use here, which notifications need: reload it and try again')), WORKER_MS)),
  ])
  const read = (subscription: PushSubscription): Subscription => ({
    endpoint: subscription.endpoint,
    p256dh: encode(subscription.getKey('p256dh')),
    auth: encode(subscription.getKey('auth')),
    publicKey: encode(subscription.options.applicationServerKey),
  })
  return {
    missing: whyNot(),
    permission: () => Notification.permission,
    ask: () => Notification.requestPermission(),
    subscription: async () => {
      const subscription = await (await worker()).pushManager.getSubscription()
      return subscription ? read(subscription) : undefined
    },
    subscribe: async (publicKey) =>
      read(await (await worker()).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decode(publicKey) })),
    unsubscribe: async () => void await (await (await worker()).pushManager.getSubscription())?.unsubscribe(),
    clear: async (threadId) => (await (await worker()).getNotifications({ tag: threadId })).forEach((notification) => notification.close()),
  }
}
