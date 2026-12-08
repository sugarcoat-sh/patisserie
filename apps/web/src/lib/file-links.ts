/*
 * Telling file paths in agent replies apart from everything else, so they can be opened: `src/a.ts`,
 * `/home/me/x.md:42`, `[the config](./vite.config.ts)`, `file:///etc/hosts`.
 */

/** Extensions that make a bare name (no folder) read as a file rather than a word or a domain */
const FILE_EXTENSIONS = new Set([
  'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'vue', 'svelte', 'astro', 'py', 'pyi', 'rs', 'go', 'java', 'kt', 'kts', 'swift',
  'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'rb', 'php', 'lua', 'dart', 'scala', 'ex', 'exs', 'erl', 'hs', 'ml', 'zig', 'nim', 'r',
  'md', 'mdx', 'rst', 'txt', 'json', 'jsonc', 'json5', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'env', 'lock', 'xml', 'csv', 'tsv',
  'css', 'scss', 'sass', 'less', 'html', 'htm', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'sql', 'graphql', 'gql', 'proto', 'prisma',
  'svg', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'pdf', 'wasm', 'log', 'diff', 'patch', 'mmd', 'tf', 'hcl', 'nix', 'gradle',
])

/** Names that are files without an extension */
const FILE_NAMES = new Set(['Dockerfile', 'Makefile', 'Containerfile', 'Justfile', 'Procfile', 'Gemfile', 'Rakefile', 'LICENSE', 'README', 'CHANGELOG'])

export type FileRef = { path: string; line?: number; column?: number }

/** `path`, `path:12` or `path:12:3`, split up */
export function splitLocation(text: string): FileRef {
  const match = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(text)
  const path = match?.[1] ?? text
  return {
    path,
    ...(match?.[2] ? { line: Number(match[2]) } : {}),
    ...(match?.[3] ? { column: Number(match[3]) } : {}),
  }
}

/** Whether some text (a code span, a link's text) names a file or folder */
export function looksLikeFile(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed || /\s/.test(trimmed) || trimmed.length > 400) return false
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return /^file:\/\//i.test(trimmed)
  if (/^www\./i.test(trimmed) || /[<>"'`|*?{}$;,=]/.test(trimmed)) return false
  const { path } = splitLocation(trimmed)
  if (!path || /^[.~]?$/.test(path)) return false
  // Anchored somewhere: absolute, home, or relative to here
  if (/^(~\/|\.{1,2}\/)/.test(path)) return path.length > 2
  if (path.startsWith('/')) return path.length > 1 && /^\/[\w.@+~-]/.test(path) && !path.startsWith('//')
  const segments = path.split('/')
  const last = segments.at(-1) ?? ''
  const extension = /\.([A-Za-z0-9]{1,10})$/.exec(last)?.[1]?.toLowerCase()
  const isFileName = FILE_NAMES.has(last) || (extension !== undefined && FILE_EXTENSIONS.has(extension))
  if (segments.length === 1) return isFileName && !/^\d+(\.\d+)+$/.test(path)
  // Relative with folders: a first segment with a dot is a domain (github.com/…), unless it's a dotfolder
  const first = segments[0]!
  if (first.includes('.') && !first.startsWith('.')) return false
  return segments.every((segment) => /^[\w.@+~-]*$/.test(segment)) && (isFileName || segments.length > 1)
}

/** A link target that is a path, not a web address: `/a`, `./a`, `~/a`, `file:///a`, or a bare relative path */
export function fileHref(href: string): string | null {
  if (/^file:\/\//i.test(href)) {
    try {
      return decodeURIComponent(new URL(href).pathname)
    } catch {
      return null
    }
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('#') || href.startsWith('//')) return null
  const decoded = (() => {
    try {
      return decodeURIComponent(href)
    } catch {
      return href
    }
  })()
  return looksLikeFile(decoded) ? decoded : null
}

/** Absolute paths in running text: at least two segments, so a lone "/" or "/s" isn't one */
export const ABSOLUTE_PATH = /(?<![\w/.:~-])((?:~\/|\/)[\w.@+-]+(?:\/[\w.@+-]+)+\/?)(:\d+(?::\d+)?)?/g

/** A path as the agent wrote it, against the thread's folder */
export function resolvePath(path: string, cwd: string, home?: string): string {
  if (path.startsWith('~/') && home) return normalize(`${home}/${path.slice(2)}`)
  if (path.startsWith('/')) return normalize(path)
  return normalize(`${cwd.replace(/\/+$/, '')}/${path}`)
}

/** `.` and `..` worked out, doubled slashes dropped */
export function normalize(path: string): string {
  const absolute = path.startsWith('/')
  const parts: string[] = []
  for (const part of path.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') parts.pop()
    else parts.push(part)
  }
  return `${absolute ? '/' : ''}${parts.join('/')}`
}

const VIDEO_TYPES: Record<string, string> = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg', mkv: 'video/x-matroska' }

/** A video file's type, from its extension; undefined for anything else */
export const videoType = (path: string): string | undefined => VIDEO_TYPES[path.split('.').at(-1)?.toLowerCase() ?? '']
