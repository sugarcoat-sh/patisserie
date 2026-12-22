import { effect } from 'vue'

/** How long after something changes it's saved, with whatever else has changed by then */
const SAVE_DELAY_MS = 500

/**
 * Save something reactive now, and again a moment after it changes: a thread at work changes many
 * times a second, and saving the whole list each time held the app up. What's still to be saved when
 * the app is left is saved then. `save` has to read all it saves before it first waits for anything:
 * what it reads is what's watched
 */
export function keepSaved(save: () => void): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const run = effect(save, {
    scheduler: () => {
      timer ??= setTimeout(saveNow, SAVE_DELAY_MS)
    },
  })
  const saveNow = () => {
    if (timer === undefined) return
    clearTimeout(timer)
    timer = undefined
    run()
  }
  if (typeof document === 'undefined') return
  // A phone may never say more than that the app was hidden before it's closed for good
  document.addEventListener('visibilitychange', () => document.visibilityState === 'hidden' && saveNow())
  window.addEventListener('pagehide', saveNow)
}
