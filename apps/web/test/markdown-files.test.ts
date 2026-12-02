import { expect, test } from 'vitest'

import { looksLikeFile, resolvePath, splitLocation } from '@/lib/file-links'
import { renderMarkdown } from '@/lib/markdown'

test('paths look like files; words, versions, domains and URLs do not', () => {
  for (const path of ['src/main.ts', '/etc/hosts', './a', '~/notes.md', 'main.ts:42', 'apps/web/src/', 'Dockerfile', 'packages/core/src/api.ts:12:3']) {
    expect(looksLikeFile(path), path).toBe(true)
  }
  for (const text of ['hello', '1.2.3', 'example.com', 'github.com/a/b', 'https://x.dev/a.ts', 'a b.ts', '/', 'npm run build', 'foo()']) {
    expect(looksLikeFile(text), text).toBe(false)
  }
})

test('a location splits into path, line and column, and resolves against the folder', () => {
  expect(splitLocation('src/a.ts:12:3')).toEqual({ path: 'src/a.ts', line: 12, column: 3 })
  expect(resolvePath('../b/c.ts', '/w/a')).toBe('/w/b/c.ts')
  expect(resolvePath('/x//y/./z', '/w')).toBe('/x/y/z')
  expect(resolvePath('~/n.md', '/w', '/home/me')).toBe('/home/me/n.md')
})

test('code spans, links and absolute paths become file links; web links stay web links', () => {
  const html = renderMarkdown('See `src/a.ts:4`, [config](./vite.config.ts), /home/me/x.md and https://example.com and main.ts.')
  expect(html).toContain('data-file-path="src/a.ts:4"')
  expect(html).toContain('data-file-path="./vite.config.ts"')
  expect(html).toContain('data-file-path="/home/me/x.md"')
  expect(html).toContain('href="https://example.com" target="_blank"')
  expect(html).not.toContain('http://main.ts')
})

test('code spans that are not paths stay plain code', () => {
  expect(renderMarkdown('Run `npm test` now')).not.toContain('file-link')
})
