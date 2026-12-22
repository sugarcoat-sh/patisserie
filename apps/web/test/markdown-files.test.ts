import { expect, test } from 'vitest'

import { looksLikeFile, resolvePath, splitLocation } from '@/lib/file-links'
import { renderMarkdown, renderMarkdownBlocks } from '@/lib/markdown'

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

test('an image of a file renders without a src, to be read from the thread’s node; web images load as usual', () => {
  const html = renderMarkdown('![A pear](/work/green%20pear.png) ![logo](https://x.dev/l.png)')
  expect(html).toContain('<img class="file-image" data-file-path="/work/green pear.png" alt="A pear"')
  expect(html).not.toMatch(/file-image[^>]*src=/)
  expect(html).toContain('src="https://x.dev/l.png"')
})

test('file: URLs are files too, and never followed', () => {
  expect(renderMarkdown('![shot](file:///w/shot.png)')).toContain('data-file-path="/w/shot.png"')
  const link = renderMarkdown('[notes](file:///w/notes.md)')
  expect(link).toContain('data-file-path="/w/notes.md"')
  expect(link).not.toContain('file://')
})

test('an image of a video file renders as a place for a player, with its caption', () => {
  const html = renderMarkdown('Here it is: ![The new flow](out/demo.MP4)')
  expect(html).toContain('<span class="file-video" data-file-path="out/demo.MP4" data-caption="The new flow"></span>')
  expect(html).not.toContain('<img')
})

test('a reply rendered a block at a time is the reply rendered whole, at every point while it streams in', () => {
  const reply = [
    '# Done', 'Two *things* changed in `src/a.ts`:', '1. one\n\n   more of it\n2. two\n   - nested', '- [ref] and /home/me/x.md', '> quoted\n>\n> - with a list',
    '| a | b |\n| - | - |\n| 1 | 2 |', '```ts\nconst a = 1\n\nconst b = 2\n```', '![A pear](/work/pear.png)', '---', '    indented code', '<b>raw</b>', '[ref]: https://x.dev',
  ].join('\n\n')
  for (let end = 0; end <= reply.length; end++) {
    const text = reply.slice(0, end)
    expect(renderMarkdownBlocks(text).join(''), JSON.stringify(text)).toBe(renderMarkdown(text))
  }
  expect(renderMarkdownBlocks(reply).length).toBe(11)
})
