import { runInNewContext } from 'node:vm'

import { expect, test, vi } from 'vitest'

import { worker } from '../tools/service-worker'

/*
 * What opens when the app does: the app as it's kept, without waiting on the network, which on a phone
 * that has just woken up can take seconds.
 */

type Page = { body: string }

function run({ kept = true, network }: { kept?: boolean; network: () => Promise<Page> }) {
  const listeners = new Map<string, (event: unknown) => void>()
  const cache = { match: async (path: string) => (kept && path === '/' ? { body: 'kept' } : undefined), put: vi.fn(), addAll: async () => {} }
  const fetch = vi.fn(network)
  runInNewContext(worker('v', ['/']), {
    self: { location: { origin: 'https://app.example' }, addEventListener: (type: string, listener: (event: unknown) => void) => void listeners.set(type, listener) },
    caches: { open: async () => cache, match: async () => undefined, keys: async () => [] }, fetch, URL, setTimeout, Promise, Error, Response,
  })
  const open = async (how = 'default') => {
    let answer!: Promise<Page>
    listeners.get('fetch')!({ request: { url: 'https://app.example/?thread=1', method: 'GET', mode: 'navigate', cache: how }, respondWith: (response: Promise<Page>) => (answer = response) })
    return (await answer).body
  }
  return { open, fetch, cache, listeners }
}

test('the app opens as it’s kept, with the network not even asked', async () => {
  const { open, fetch } = run({ network: () => new Promise(() => {}) })
  expect(await open()).toBe('kept')
  expect(fetch).not.toHaveBeenCalled()
})

test('reloading asks the network, for as long as it answers', async () => {
  const online = run({ network: async () => ({ body: 'new' }) })
  expect(await online.open('no-cache')).toBe('new')
  // Its files are the next worker's to keep, with it
  expect(online.cache.put).not.toHaveBeenCalled()
  expect(await run({ network: () => Promise.reject(new Error('offline')) }).open('reload')).toBe('kept')
  expect(await run({ network: () => new Promise(() => {}) }).open('no-cache')).toBe('kept')
})

test('with nothing kept, it’s the network’s', async () => {
  expect(await run({ kept: false, network: async () => ({ body: 'new' }) }).open()).toBe('new')
})

test('what runs dictation’s model isn’t kept twice: dictation keeps its own', () => {
  const { fetch, cache, listeners } = run({ network: async () => ({ body: 'runtime' }) })
  const respondWith = vi.fn()
  listeners.get('fetch')!({ request: { url: 'https://app.example/assets/ort-wasm-simd-threaded-abc.wasm', method: 'GET', mode: 'cors', cache: 'default' }, respondWith })
  expect(respondWith).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  expect(cache.put).not.toHaveBeenCalled()
})
