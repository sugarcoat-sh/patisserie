import { isNewer, releaseNumber } from '../updates/layout'

/** An image named by release (`…/patisserie-node:0.1.56`, the desktop app's `patisserie/node:desktop-0.1.56`), in parts */
function named(image: string): { repository: string; prefix: string; version: string } | undefined {
  const match = /^(.+):([^:/]*?)(\d+\.\d+\.\d+)$/.exec(image)
  return match && releaseNumber(match[3]!) ? { repository: match[1]!, prefix: match[2]!, version: match[3]! } : undefined
}

/** What an image's other releases are called, to list them by; undefined when it isn't named by release, so none are its */
export const repositoryOf = (image: string): string | undefined => named(image)?.repository

/**
 * Of `images`, the thread images of releases before the one `image` is of: each update leaves one behind,
 * of a gigabyte or so. The latest of them stays, for going back to that release if this one doesn't work
 */
export function oldImages(images: string[], image: string): string[] {
  const now = named(image)
  if (!now) return []
  return images
    .flatMap((other) => {
      const old = named(other)
      return old && old.repository === now.repository && old.prefix === now.prefix && isNewer(now.version, old.version) ? [{ other, version: old.version }] : []
    })
    .sort((a, b) => (isNewer(a.version, b.version) ? -1 : 1))
    .slice(1)
    .map(({ other }) => other)
}
