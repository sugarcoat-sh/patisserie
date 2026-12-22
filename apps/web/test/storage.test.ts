import { afterEach, expect, test, vi } from 'vitest'

import { StorageLocalStorage } from '@/utils/storage-local-storage'

afterEach(() => vi.unstubAllGlobals())

/** localStorage as a browser has it: its keys are its own properties, its methods aren't */
class FakeLocalStorage {
  [key: string]: unknown
  getItem(key: string) { return Object.hasOwn(this, key) ? this[key] : null }
  setItem(key: string, value: string) { this[key] = value }
  removeItem(key: string) { delete this[key] }
}

test('clearing one store leaves the others that share localStorage', async () => {
  vi.stubGlobal('localStorage', new FakeLocalStorage())
  const threads = new StorageLocalStorage('threads')
  const settings = new StorageLocalStorage('settings')
  await threads.set('threads', [{ id: 'a' }])
  await threads.set('activeThreadId', 'a')
  await settings.set('theme', 'dark')

  await threads.clear()
  expect(await threads.get('threads')).toBeNull()
  expect(await threads.has('activeThreadId')).toBe(false)
  expect(await settings.get('theme')).toBe('dark')
})
