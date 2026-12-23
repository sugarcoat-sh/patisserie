/**
 * Puts the demo (demo/, the app itself) over the picture of it, once the page has loaded, and sets its
 * agent going when it can be seen. A phone keeps the picture, and opens the demo as a page of its own:
 * a frame there would take the swipes meant for the page
 */
export function followDemo(place: HTMLElement): void {
  if (matchMedia('(max-width: 47.99rem)').matches) return
  const frame = document.createElement('iframe')
  frame.title = 'The Patisserie app, on made-up servers'
  frame.src = place.dataset.demo!

  let ready = false
  let seen = false
  const start = () => {
    if (ready && seen) frame.contentWindow?.postMessage('patisserie-demo:start', '*')
  }
  addEventListener('message', ({ source, data }) => {
    if (source !== frame.contentWindow || data !== 'patisserie-demo:ready') return
    ready = true
    frame.classList.add('ready')
    start()
  })
  new IntersectionObserver((entries, observer) => {
    if (!entries.some((entry) => entry.isIntersecting)) return
    seen = true
    observer.disconnect()
    start()
  }, { threshold: 0.3 }).observe(place)

  const load = () => place.append(frame)
  if (document.readyState === 'complete') load()
  else addEventListener('load', load, { once: true })
}
