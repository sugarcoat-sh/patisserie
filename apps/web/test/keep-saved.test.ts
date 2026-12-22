import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ref } from 'vue'

import { keepSaved } from '@/lib/keep-saved'

const page = Object.assign(new EventTarget(), { visibilityState: 'visible' })
beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', new EventTarget())
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('saves a moment after a change, with all that changed by then, however long the changes go on', () => {
  const list = ref([{ name: 'a' }])
  const saved: string[] = []
  keepSaved(() => void saved.push(JSON.stringify(list.value)))
  expect(saved).toEqual(['[{"name":"a"}]'])

  for (let n = 0; n < 20; n++) {
    list.value[0]!.name = `a${n}`
    vi.advanceTimersByTime(100)
  }
  expect(saved.length).toBeGreaterThan(2)
  expect(saved.length).toBeLessThan(6)
  vi.advanceTimersByTime(1_000)
  expect(saved.at(-1)).toBe('[{"name":"a19"}]')

  // Something added since is watched too
  list.value.push({ name: 'b' })
  vi.advanceTimersByTime(1_000)
  list.value[1]!.name = 'c'
  vi.advanceTimersByTime(1_000)
  expect(saved.at(-1)).toBe('[{"name":"a19"},{"name":"c"}]')
})

it('saves what it hasn’t yet as the app is left, and nothing when there’s nothing to', () => {
  const name = ref('a')
  const saved: string[] = []
  keepSaved(() => void saved.push(name.value))
  window.dispatchEvent(new Event('pagehide'))
  expect(saved).toEqual(['a'])

  name.value = 'b'
  Object.assign(page, { visibilityState: 'hidden' }).dispatchEvent(new Event('visibilitychange'))
  expect(saved).toEqual(['a', 'b'])
  vi.advanceTimersByTime(1_000)
  expect(saved).toEqual(['a', 'b'])
})
