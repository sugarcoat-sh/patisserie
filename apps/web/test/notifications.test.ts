import { runInNewContext } from 'node:vm'

import { afterEach, expect, test, vi } from 'vitest'
import { effectScope, ref, shallowRef, type EffectScope } from 'vue'

import type { NoPush, PushBrowser, Subscription } from '../src/lib/push-browser'
import type { Connections } from '../src/services/connections'
import type { Mesh } from '../src/services/mesh'
import { Notifications } from '../src/services/notifications'
import type { Server, Servers } from '../src/services/servers'
import type { Threads } from '../src/services/threads'
import { worker } from '../tools/service-worker'
import { MemoryStorage } from './memory-storage'

/*
 * Notifications on this device: subscribing to the browser's push service, giving that to the servers
 * and to nobody who has left, and telling them what the user is looking at
 */

const scopes: EffectScope[] = []
afterEach(() => {
  scopes.splice(0).forEach((scope) => scope.stop())
  vi.useRealTimers()
})

/** A browser that lets us, unless told otherwise. Each subscription is somewhere new */
function fakeBrowser({ missing, answer = 'granted' }: { missing?: NoPush; answer?: NotificationPermission } = {}) {
  let [permission, subscription, made]: [NotificationPermission, Subscription | undefined, number] = ['default', undefined, 0]
  const cleared: string[] = []
  const browser: PushBrowser = {
    missing,
    permission: () => permission,
    ask: async () => (permission = answer),
    subscription: async () => subscription,
    subscribe: async (publicKey) => (subscription = { endpoint: `https://push.example/${++made}`, p256dh: 'p', auth: 'a', publicKey }),
    unsubscribe: async () => void (subscription = undefined),
    clear: async (threadId) => void cleared.push(threadId),
  }
  return { browser, cleared, subscribed: () => subscription, set: (to: NotificationPermission) => (permission = to), lose: () => (subscription = undefined) }
}

const server = (id: string, capabilities = ['push'], state: Server['state'] = 'connected') => ({ id, name: id, state, info: { capabilities } }) as unknown as Server

type Call = { server: string; method: string; params: any }

async function setUp({ servers = [server('home')], storage = new MemoryStorage(), browser = fakeBrowser() } = {}) {
  const calls: Call[] = []
  const workspaces = ref(servers)
  const view = shallowRef({ revoked: new Map<string, number>() })
  const [inUse, inChat, activeThreadId] = [ref(false), ref(true), ref<string | null>('a')]
  const threads = ref(['a', 'b'])
  const failing = new Set<string>()
  const scope = effectScope()
  scopes.push(scope)
  const notifications = await scope.run(() => Notifications.from({
    storage, browser: browser.browser, inUse, inChat,
    mesh: { view } as unknown as Mesh,
    servers: { workspaces } as unknown as Servers,
    connections: {
      rpc: async (id: string) => ({
        call: async (method: string, params: unknown) => {
          calls.push({ server: id, method, params })
          if (failing.has(method)) throw new Error('push.example answered 403')
        },
      }),
    } as unknown as Connections,
    threads: { activeThreadId, get: (id: string) => threads.value.find((thread) => thread === id), select: (id: string) => (activeThreadId.value = id) } as unknown as Threads,
    showChat: async () => void (inChat.value = true),
  }))!
  return {
    notifications, storage, browser, workspaces, inUse, inChat, activeThreadId, threads, failing,
    revoke: (id: string) => {
      workspaces.value = workspaces.value.filter((each) => each.id !== id)
      view.value = { revoked: new Map([...view.value.revoked, [id, 1]]) }
    },
    /** What the servers were asked since the last look */
    asked: (method: string) => calls.splice(0).filter((call) => call.method === method),
  }
}

test('turned on, every server that can send them is given where to, and one that connects later is too', async () => {
  const { notifications, asked, workspaces, browser } = await setUp({ servers: [server('home'), server('old', []), server('away', ['push'], 'offline')] })
  expect(asked('push.subscribe')).toEqual([])
  await notifications.turnOn()
  expect(notifications.on.value).toBe(true)
  expect(notifications.outdated.value.map(({ id }) => id)).toEqual(['old'])
  const [told, ...others] = asked('push.subscribe')
  expect(others).toEqual([])
  expect(told).toMatchObject({ server: 'home', params: { target: { endpoint: 'https://push.example/1', p256dh: 'p', auth: 'a', vapid: { publicKey: browser.subscribed()!.publicKey } } } })
  // Keys as the server takes them: a P-256 point and its private key
  const { vapid } = told!.params.target
  expect([vapid.publicKey, vapid.privateKey].map((key) => Buffer.from(key, 'base64url').length)).toEqual([65, 32])

  workspaces.value = [...workspaces.value.filter(({ id }) => id !== 'away'), server('away')]
  await vi.waitFor(() => expect(asked('push.subscribe')).toMatchObject([{ server: 'away', params: told!.params }]))
})

test('a server that leaves the mesh can’t send any more: the others get a new address and keys', async () => {
  const { notifications, asked, revoke } = await setUp({ servers: [server('home'), server('sold')] })
  await notifications.turnOn()
  const before = asked('push.subscribe')
  expect(before).toHaveLength(2)
  revoke('sold')
  await vi.waitFor(() => expect(asked('push.subscribe')).toMatchObject([{ server: 'home', params: { target: { endpoint: 'https://push.example/2' } } }]))
  const kept = await setUp({ servers: [server('home')] })
  await kept.notifications.turnOn()
  kept.revoke('never had it')
  await kept.notifications.test()
  expect(kept.asked('push.subscribe').map(({ params }) => params.target.endpoint)).toEqual(['https://push.example/1', 'https://push.example/1'])
})

test('opened again, it stays on, and subscribes again if the browser dropped it', async () => {
  const first = await setUp()
  await first.notifications.turnOn()
  const [{ params }] = first.asked('push.subscribe') as [Call]
  const again = await setUp({ storage: first.storage, browser: first.browser })
  expect(again.notifications.on.value).toBe(true)
  await vi.waitFor(() => expect(again.asked('push.subscribe')).toMatchObject([{ params }]))

  first.browser.lose()
  const later = await setUp({ storage: first.storage, browser: first.browser })
  await vi.waitFor(() => expect(later.asked('push.subscribe')).toMatchObject([{ params: { target: { endpoint: 'https://push.example/2', vapid: params.target.vapid } } }]))

  first.browser.set('denied')
  const blocked = await setUp({ storage: first.storage, browser: first.browser })
  await vi.waitFor(() => expect(blocked.notifications.blocked.value).toBe(true))
  expect(blocked.asked('push.subscribe')).toEqual([])
})

test('not allowed, it stays off and says so; turned off, the servers and the browser forget', async () => {
  const refused = await setUp({ browser: fakeBrowser({ answer: 'denied' }) })
  await refused.notifications.turnOn()
  expect(refused.notifications.on.value).toBe(false)
  expect(refused.notifications.error.value).toContain('weren’t allowed')
  expect(refused.asked('push.subscribe')).toEqual([])

  const { notifications, asked, browser, storage } = await setUp()
  await notifications.turnOn()
  asked('push.subscribe')
  await notifications.signOut()
  expect(asked('push.subscribe')).toMatchObject([{ params: { target: null } }])
  expect(browser.subscribed()).toBeUndefined()
  expect([...storage.data.keys()]).toEqual(['on'])
  expect(await storage.get('on')).toBe(false)

  const never = await setUp({ browser: fakeBrowser({ missing: 'home-screen' }) })
  await never.notifications.turnOn()
  expect(never.notifications.on.value).toBe(false)
})

test('a test says which server couldn’t send it, and why', async () => {
  const { notifications, failing } = await setUp()
  await notifications.turnOn()
  await notifications.test()
  expect(notifications.error.value).toBeNull()
  failing.add('push.test')
  await notifications.test()
  expect(notifications.error.value).toBe('home: push.example answered 403')
})

test('servers know what the user is looking at while they’re here, notifications on or not', async () => {
  vi.useFakeTimers()
  const { asked, inUse, inChat, activeThreadId } = await setUp()
  const said = async () => {
    await vi.advanceTimersByTimeAsync(0)
    return asked('push.presence').map(({ params: { active, threadId } }) => [active, threadId])
  }
  expect(await said()).toEqual([])
  inUse.value = true
  expect(await said()).toEqual([[true, 'a']])
  activeThreadId.value = 'b'
  expect(await said()).toEqual([[true, 'b']])
  // In Settings, say
  inChat.value = false
  expect(await said()).toEqual([[true, undefined]])
  await vi.advanceTimersByTimeAsync(45_000)
  expect(await said()).toEqual([[true, undefined], [true, undefined]])
  inUse.value = false
  expect(await said()).toEqual([[false, undefined]])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(await said()).toEqual([])
})

test('a tapped notification opens its thread, once it’s here', async () => {
  const { notifications, activeThreadId, inChat, threads, browser, inUse } = await setUp()
  await notifications.turnOn()
  inChat.value = false
  inUse.value = true
  notifications.open('b')
  expect([activeThreadId.value, inChat.value]).toEqual(['b', true])
  await vi.waitFor(() => expect(browser.cleared).toEqual(['b']))
  notifications.open('new')
  expect(activeThreadId.value).toBe('b')
  threads.value = [...threads.value, 'new']
  await vi.waitFor(() => expect(activeThreadId.value).toBe('new'))
})

test('the service worker shows them, and opens the app on the thread tapped', async () => {
  const on: Record<string, (event: any) => void> = {}
  const [shown, posted, opened]: [any[], any[], string[]] = [[], [], []]
  let windows: any[] = []
  const window = { visibilityState: 'hidden', postMessage: (message: unknown) => posted.push(message), focus: async () => posted.push('focus') }
  runInNewContext(worker('v', []), {
    self: {
      addEventListener: (name: string, listener: (event: any) => void) => (on[name] = listener),
      registration: { showNotification: async (title: string, options: object) => shown.push({ title, ...options }) },
      clients: { matchAll: async () => windows, openWindow: async (url: string) => opened.push(url) },
    },
  })
  const run = async (name: string, event: object) => {
    let done: unknown
    on[name]!({ ...event, waitUntil: (promise: unknown) => (done = promise) })
    await done
  }
  await run('push', { data: { json: () => ({ title: 'Fix CI', body: 'Done', threadId: 't 1' }) } })
  expect(shown).toMatchObject([{ title: 'Fix CI', body: 'Done', tag: 't 1', data: { threadId: 't 1' } }])
  const notification = { data: shown[0].data, close: () => {} }
  await run('notificationclick', { notification })
  expect(opened).toEqual(['/?thread=t%201'])
  windows = [window]
  await run('notificationclick', { notification })
  expect(posted).toEqual([{ type: 'open-thread', threadId: 't 1' }, 'focus'])
  expect(opened).toHaveLength(1)
})
