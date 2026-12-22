/*
 * Noticing that the app is back: shown again, or on a network again. A phone stops an app that's out
 * of sight altogether, its timers too, and lets its connections die without telling it. So does a
 * computer that sleeps. No event says so, but a timer that should have run meanwhile and didn't does.
 */

const BEAT_MS = 5_000
/** Longer than this without a beat, and the app was suspended. Browsers run a hidden tab's timers once a minute at least */
const SUSPENDED_MS = 75_000
/** Coming back sets off several events at once */
const TOGETHER_MS = 1_000

/**
 * Call `back` each time the app is back. `suspended`: it was stopped meanwhile, for long enough that
 * whatever it was connected to has given it up
 */
export function onComeback(back: (suspended: boolean) => void): void {
  let beat = Date.now()
  let woke = 0
  let last = 0
  const look = () => {
    const now = Date.now()
    if (now - beat > SUSPENDED_MS) woke = now
    beat = now
  }
  const comeback = () => {
    look()
    const suspended = woke > last
    if (!suspended && Date.now() - last < TOGETHER_MS) return
    last = Date.now()
    back(suspended)
  }
  const shown = () => {
    if (document.visibilityState === 'visible') comeback()
  }
  setInterval(() => {
    look()
    // Back without a word: some phones don't always say
    if (woke > last) shown()
  }, BEAT_MS)
  document.addEventListener('visibilitychange', shown)
  window.addEventListener('pageshow', shown)
  window.addEventListener('online', comeback)
}
