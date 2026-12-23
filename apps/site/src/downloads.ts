/** Where the desktop app's releases are published (.github/workflows/pages.yml writes latest.json) */
const FEED = `${(import.meta.env.VITE_APP_URL as string).replace(/\/+$/, '')}/desktop`

export type Os = 'mac' | 'linux'
export type Download = { os: Os; label: string; short: string; href: string }

/** The installers people pick from, among the files of a release. As in the app (apps/web's DownloadSection.vue) */
const KINDS: { match: RegExp; label: string; short: string; os: Os }[] = [
  { match: /\.dmg$/, label: 'macOS, Apple silicon', short: 'macOS', os: 'mac' },
  { match: /\.AppImage$/, label: 'Linux, AppImage', short: 'Linux', os: 'linux' },
  { match: /\.deb$/, label: 'Linux, .deb', short: 'Linux', os: 'linux' },
]

export function downloadsOf(files: string[], feed = FEED): Download[] {
  return KINDS.flatMap(({ match, ...kind }) => files.filter((file) => match.test(file)).map((file) => ({ ...kind, href: `${feed}/${encodeURIComponent(file)}` })))
}

/** The computer someone is on, if the desktop app runs on it. An iPad says it's a Mac, but for its touch points */
export function osOf(agent: string, touchPoints = 0): Os | undefined {
  if (/iPhone|iPad|Android/i.test(agent) || (/Macintosh/.test(agent) && touchPoints > 1)) return undefined
  if (/Macintosh/.test(agent)) return 'mac'
  // The releases are for 64-bit Intel and AMD
  if (/Linux/.test(agent) && !/aarch64|arm|CrOS/i.test(agent)) return 'linux'
  return undefined
}

/** Put the newest release's downloads on the page. Without them (offline, or none out) it links to the app, whose Settings has them */
export async function offerDownloads(): Promise<void> {
  let version: string
  let downloads: Download[]
  try {
    const response = await fetch(`${FEED}/latest.json`)
    if (!response.ok) return
    const release = await response.json() as { version: string; files: string[] }
    version = release.version
    downloads = downloadsOf(release.files)
  } catch {
    return
  }
  if (!downloads.length) return

  const here = osOf(navigator.userAgent, navigator.maxTouchPoints)
  downloads.sort((a, b) => Number(b.os === here) - Number(a.os === here))
  document.querySelector('[data-downloads]')!.replaceChildren(...downloads.map(({ label, href, os }) => {
    const link = Object.assign(document.createElement('a'), { className: here && os !== here ? 'button quiet' : 'button', href, textContent: label })
    const item = document.createElement('li')
    item.append(link)
    return item
  }))
  document.querySelector('[data-version]')!.textContent = `Version ${version}. It keeps itself up to date.`

  // On a computer it's for, the first button is the download, and the app in a browser comes second
  const best = downloads.find(({ os }) => os === here)
  if (!best) return
  const [first, second] = [document.querySelector<HTMLAnchorElement>('[data-download]')!, document.querySelector<HTMLAnchorElement>('[data-open]')!]
  Object.assign(second, { href: first.href, textContent: 'Open it in the browser' })
  Object.assign(first, { href: best.href, textContent: `Download for ${best.short}` })
}
