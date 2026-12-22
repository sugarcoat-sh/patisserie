/*
 * A tapped notification opens its thread. The service worker (tools/service-worker.ts) tells the app
 * when it's open somewhere, and otherwise opens it with the thread in its address.
 */
export function openFromNotifications(open: (threadId: string) => void): void {
  const address = new URL(window.location.href)
  const threadId = address.searchParams.get('thread')
  if (threadId) {
    // Not again when the app is reloaded
    address.searchParams.delete('thread')
    window.history.replaceState(window.history.state, '', address)
    open(threadId)
  }
  if (!('serviceWorker' in navigator)) return
  navigator.serviceWorker.addEventListener('message', ({ data }: MessageEvent<{ type?: string; threadId?: string } | null>) => {
    if (data?.type === 'open-thread' && data.threadId) open(data.threadId)
  })
}
