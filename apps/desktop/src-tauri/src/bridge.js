/*
 * Runs before the web app, in the app's window only: defines window.patisserieDesktop, the
 * DesktopApi (src/shared/api.ts), each method a call to the app (desktop_call in lib.rs), and its
 * state as an event. Errors come back as plain messages. Links to elsewhere open in the browser.
 */
(() => {
  if (window.top !== window || window.patisserieDesktop) return

  const tauri = () => window.__TAURI__
  const call = async (name, ...args) => {
    try {
      return await tauri().core.invoke('desktop_call', { name, args })
    } catch (error) {
      throw new Error(typeof error === 'string' ? error : error?.message ?? String(error))
    }
  }

  const api = {
    state: () => call('state'),
    onState: (listener) => {
      let unlisten = null
      let done = false
      void tauri().event.listen('patisserie:state', (event) => listener(event.payload)).then((stop) => {
        if (done) stop()
        else unlisten = stop
      })
      return () => {
        done = true
        unlisten?.()
      }
    },
    setAccount: (account) => call('setAccount', account),
    detectRuntimes: () => call('detectRuntimes'),
    installEnvironment: (harnesses) => call('installEnvironment', harnesses),
    updateEnvironment: () => call('updateEnvironment'),
    addServer: (server) => call('addServer', server),
    updateServer: (id, patch) => call('updateServer', id, patch),
    removeServer: (id) => call('removeServer', id),
    startServer: (id) => call('startServer', id),
    stopServer: (id) => call('stopServer', id),
    logs: (id) => call('logs', id),
    chooseFolder: (start) => call('chooseFolder', start ?? null),
    showInFolder: (path) => call('showInFolder', path),
    revealPath: (path) => call('revealPath', path),
    openPath: (path) => call('openPath', path),
    checkForUpdates: () => call('checkForUpdates'),
    installUpdate: () => call('installUpdate'),
  }
  Object.defineProperty(window, 'patisserieDesktop', { value: Object.freeze(api) })

  /** http(s) somewhere other than the app itself */
  const external = (href) => {
    try {
      const url = new URL(href, location.href)
      return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin !== location.origin ? url.href : null
    } catch {
      return null
    }
  }
  document.addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null
    const url = link && external(link.href)
    if (!url) return
    event.preventDefault()
    void call('openExternal', url)
  }, true)
  const open = window.open.bind(window)
  window.open = (href, ...rest) => {
    const url = href ? external(String(href)) : null
    if (!url) return open(href, ...rest)
    void call('openExternal', url)
    return null
  }
})()
