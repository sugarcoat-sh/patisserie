import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { onComeback } from '@/lib/comeback'

/*
 * Noticing the app is back. A suspended app's timers don't run, which fake timers can't show by
 * themselves: setting the clock forward without running them does.
 */

const listeners = new Map<string, () => void>()
const listen = (type: string, listener: () => void) => void listeners.set(type, listener)
const page = { visibilityState: 'visible', addEventListener: listen }
const back = vi.fn()

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', page)
  vi.stubGlobal('window', { addEventListener: listen })
  page.visibilityState = 'visible'
  back.mockReset()
  onComeback(back)
  vi.advanceTimersByTime(10_000)
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const show = (state: string) => {
  page.visibilityState = state
  listeners.get('visibilitychange')!()
}

test('shown again after a while out of sight, its timers running: back, not suspended', () => {
  show('hidden')
  vi.advanceTimersByTime(10 * 60_000)
  expect(back).not.toHaveBeenCalled()
  show('visible')
  expect(back.mock.calls).toEqual([[false]])
})

test('stopped meanwhile: suspended, said once however many events tell of it', () => {
  show('hidden')
  vi.setSystemTime(Date.now() + 10 * 60_000)
  show('visible')
  listeners.get('pageshow')!()
  listeners.get('online')!()
  expect(back.mock.calls).toEqual([[true]])
})

test('stopped meanwhile, and a timer ran before the app was shown: still suspended', () => {
  show('hidden')
  vi.setSystemTime(Date.now() + 10 * 60_000)
  vi.advanceTimersByTime(5_000)
  expect(back).not.toHaveBeenCalled()
  show('visible')
  expect(back.mock.calls).toEqual([[true]])
})

test('back without any event to say so: noticed by the next beat', () => {
  vi.setSystemTime(Date.now() + 10 * 60_000)
  vi.advanceTimersByTime(5_000)
  expect(back.mock.calls).toEqual([[true]])
})
