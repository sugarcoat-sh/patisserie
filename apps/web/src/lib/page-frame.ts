/*
 * Pages the agent shows (`meshd show-page`) run in a frame sandboxed to an origin of its own
 * (`sandbox="allow-scripts"`, never `allow-same-origin`), so nothing in one can reach the app, its
 * storage or its keys, open windows or dialogs. The page is wrapped before it's shown: a
 * Content-Security-Policy that lets it load scripts, styles and fonts from a few CDNs and nothing
 * else (no fetching, no images from the network), the app's theme as CSS variables, and a small
 * script that talks to the app over postMessage.
 *
 * That makes sending out what's typed into a page harder, not impossible: a frame can still navigate
 * itself, which no policy stops, so the app takes a page down the moment it does (by then its first
 * request has gone). Pages come from the agent, and are shown as its work, not the app's.
 *
 * Messages:
 *  - `patisserie:size`: how tall the page is, so its frame fits it
 *  - `patisserie:open`: a link was clicked; the app opens it outside, rather than in the frame
 *  - `patisserie:send`: a message for the agent (`window.patisserie.send`), which the app sends as the
 *    user's when it comes of a click in the page, and asks them to confirm otherwise
 *  - `patisserie:state`: what the page saves of how the user left it (`window.patisserie.setState`),
 *    as JSON: it's kept in the thread, given back as `window.patisserie.state` when the page loads
 *    again, and told to the agent with the next message
 * The app sends `patisserie:theme` back when its theme changes.
 */

import { PAGE_STATE_MAX } from '@patisserie/core'

/** Where a page may load libraries from */
const CDNS = ['https://cdn.jsdelivr.net', 'https://unpkg.com', 'https://cdnjs.cloudflare.com', 'https://esm.sh']

const CSP = [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' blob: ${CDNS.join(' ')}`,
  `style-src 'unsafe-inline' ${CDNS.join(' ')} https://fonts.googleapis.com`,
  `font-src data: ${CDNS.join(' ')} https://fonts.gstatic.com`,
  `connect-src ${CDNS.join(' ')}`,
  'img-src data: blob:',
  'media-src data: blob:',
  'worker-src blob:',
  "frame-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ')

/** The app's theme variables a page is given (src/style.css) */
const THEME_VARS = [
  '--background', '--foreground', '--card', '--card-foreground', '--popover', '--popover-foreground',
  '--primary', '--primary-foreground', '--secondary', '--secondary-foreground', '--muted', '--muted-foreground',
  '--accent', '--accent-foreground', '--destructive', '--border', '--input', '--ring',
  '--brand', '--brand-foreground', '--brand-soft',
  '--status-attention', '--status-running', '--status-done', '--status-idle', '--status-error',
  '--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5',
  '--radius', '--font-sans', '--font-mono',
]

export type PageTheme = { dark: boolean; vars: Record<string, string> }

/** The app's theme as it is now */
export function readTheme(): PageTheme {
  const root = document.documentElement
  const style = getComputedStyle(root)
  const vars = Object.fromEntries(THEME_VARS.map((name) => [name, style.getPropertyValue(name).trim()]).filter(([, value]) => value))
  return { dark: root.classList.contains('dark'), vars }
}

/** Messages from a page's frame, as the app reads them; anything else is ignored */
export type FrameMessage =
  | { type: 'patisserie:size'; height: number }
  | { type: 'patisserie:open'; url: string }
  | { type: 'patisserie:send'; text: string }
  | { type: 'patisserie:state'; state: unknown }

export function frameMessage(data: unknown): FrameMessage | undefined {
  if (!data || typeof data !== 'object') return undefined
  const message = data as Record<string, unknown>
  if (message.type === 'patisserie:size' && typeof message.height === 'number' && Number.isFinite(message.height)) return { type: message.type, height: message.height }
  if (message.type === 'patisserie:open' && typeof message.url === 'string' && /^https?:\/\//i.test(message.url)) return { type: message.type, url: message.url }
  if (message.type === 'patisserie:send' && typeof message.text === 'string' && message.text.trim()) return { type: message.type, text: message.text.trim().slice(0, MAX_SEND) }
  if (message.type === 'patisserie:state' && typeof message.json === 'string' && message.json.length <= PAGE_STATE_MAX) {
    try {
      return { type: message.type, state: JSON.parse(message.json) as unknown }
    } catch {
      return undefined
    }
  }
  return undefined
}

/** The longest message a page may offer to send */
const MAX_SEND = 20_000

/**
 * Runs in the frame, first, before anything of the page's. `__THEME__` and `__STATE__` are replaced
 * with the theme and what the page saved last
 */
const BRIDGE = `(() => {
  const post = (message) => parent.postMessage(message, '*')
  const apply = (theme) => {
    const root = document.documentElement
    for (const [name, value] of Object.entries(theme.vars)) root.style.setProperty(name, value)
    root.style.colorScheme = theme.dark ? 'dark' : 'light'
    root.classList.toggle('dark', theme.dark)
  }
  apply(__THEME__)
  // WebRTC isn't covered by the policy (it would reach any server): a page has no need of it
  for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel']) {
    try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }) } catch {}
  }
  addEventListener('message', (event) => {
    if (event.source === parent && event.data && event.data.type === 'patisserie:theme') apply(event.data.theme)
  })
  // How tall the content is, not the frame: the root's box (the root's scrollHeight is never less
  // than the frame, so a frame sized by it could only grow), or what overflows it (positioned content)
  let last = 0
  const report = () => {
    // Half a page's height isn't its height, and a page that fills its frame would be stuck at it
    if (document.readyState === 'loading') return
    const root = document.documentElement
    const overflow = root.scrollHeight > innerHeight ? root.scrollHeight : 0
    const height = Math.ceil(Math.max(root.getBoundingClientRect().height, overflow))
    if (height !== last) post({ type: 'patisserie:size', height: last = height })
  }
  const observer = new ResizeObserver(report)
  observer.observe(document.documentElement)
  addEventListener('DOMContentLoaded', () => { if (document.body) observer.observe(document.body); report() })
  addEventListener('load', report)
  addEventListener('click', (event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null
    if (!link || (link.getAttribute('href') || '').startsWith('#')) return
    event.preventDefault()
    if (/^https?:/i.test(link.href)) post({ type: 'patisserie:open', url: link.href })
  }, true)
  // What the page saves goes as JSON, so only what JSON keeps is kept; too much is refused here, where the page hears of it
  let state = __STATE__
  const setState = (value) => {
    const json = JSON.stringify(value === undefined ? null : value)
    if (json.length > ${PAGE_STATE_MAX}) throw new Error('A page can save at most ${PAGE_STATE_MAX / 1024} KB')
    state = JSON.parse(json)
    post({ type: 'patisserie:state', json })
  }
  window.patisserie = Object.freeze({
    get state() { return state },
    setState,
    send: (text) => post({ type: 'patisserie:send', text: String(text) }),
  })
})()`

/** What goes first in the page: its policy, the theme's defaults (the page's own CSS comes after, and wins), and the bridge */
function head(theme: PageTheme, state: unknown): string {
  const json = (value: unknown) => JSON.stringify(value ?? null).replace(/</g, '\\u003c')
  return [
    `<meta http-equiv="Content-Security-Policy" content="${CSP}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<style>html{color-scheme:light dark}body{margin:0;background:transparent;color:var(--foreground);font-family:var(--font-sans,system-ui,sans-serif);font-size:15px;line-height:1.5}</style>',
    `<script>${BRIDGE.replace('__THEME__', () => json(theme)).replace('__STATE__', () => json(state))}</script>`,
  ].join('')
}

/**
 * Put a page (`pageDocument`) in its frame, which mustn't be in the document yet. Returns what lets go
 * of it once the frame is done with.
 *
 * As srcdoc, except in the desktop app: up to 0.1.3 it takes every frame's address for the window
 * going somewhere, and refuses `about:srcdoc`, so no page would load. A blob: URL has the app's origin
 * in it, which it lets through. The frame's sandbox gives the page an origin of its own either way.
 * Opened outside that sandbox the URL would be the app's, so it stops working once the page has loaded
 */
export function fillFrame(frame: HTMLIFrameElement, page: string): () => void {
  if (!window.patisserieDesktop) {
    frame.srcdoc = page
    return () => {}
  }
  const url = URL.createObjectURL(new Blob([page], { type: 'text/html;charset=utf-8' }))
  const release = () => URL.revokeObjectURL(url)
  frame.addEventListener('load', release, { once: true })
  frame.src = url
  return release
}

/**
 * The page as its frame shows it (`state`: what it saved last): what `head` makes, at the very start (after any doctype), so it
 * applies before anything of the page's can run. The parser puts it in the page's <head>, and folds
 * the page's own <html> and <head> tags into the ones it started
 */
export function pageDocument(html: string, theme: PageTheme, state: unknown = null): string {
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html)?.[0] ?? ''
  return `<!doctype html>${head(theme, state)}${html.slice(doctype.length)}`
}
