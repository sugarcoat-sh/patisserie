import { ref, type Ref } from 'vue'

/** Nothing touched for this long, and whoever had the app open may have walked away */
const AWAY_MS = 3 * 60_000
const LOOK_MS = 10_000

/**
 * Whether the user is at this window now: it's showing, it's the one they're in (on a computer, where
 * others may cover it), and they've touched it in the last few minutes
 */
export function watchInUse(): Ref<boolean> {
  const oneApp = window.matchMedia('(pointer: coarse)')
  let touched = Date.now()
  const look = () => document.visibilityState === 'visible' && (oneApp.matches || document.hasFocus()) && Date.now() - touched < AWAY_MS
  const inUse = ref(look())
  const update = () => (inUse.value = look())
  const touch = () => {
    touched = Date.now()
    if (!inUse.value) update()
  }
  for (const event of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchmove']) window.addEventListener(event, touch, { capture: true, passive: true })
  // Shown, or switched to: that's them, too
  window.addEventListener('focus', touch)
  document.addEventListener('visibilitychange', () => (document.visibilityState === 'visible' ? touch() : update()))
  window.addEventListener('blur', update)
  setInterval(update, LOOK_MS)
  return inUse
}
