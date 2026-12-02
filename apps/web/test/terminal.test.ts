import { expect, test } from 'vitest'

import { needsTerminal, renderTerminal, terminalText } from '@/lib/terminal'

const text = (input: string) => terminalText(renderTerminal(input))

test('a redrawn line shows once, as it ended', () => {
  expect(text('Downloading 10%\rDownloading 55%\rDownloading 100%\ndone\n')).toBe('Downloading 100%\ndone')
  expect(text('working...\r\x1b[Kok\n')).toBe('ok')
  expect(text('a\r\nb')).toBe('a\nb')
})

test('cursor moves redraw earlier lines (multi-line progress)', () => {
  expect(text('layer 1: 10%\nlayer 2: 10%\n\x1b[2A\x1b[2Klayer 1: done\n\x1b[2Klayer 2: done\n')).toBe('layer 1: done\nlayer 2: done')
})

test('colours become styles, and resets end them', () => {
  const [line] = renderTerminal('\x1b[1;31merror\x1b[0m: nope')
  expect(line).toEqual([
    { text: 'error', style: { bold: true, fg: 'var(--ansi-1)' } },
    { text: ': nope', style: null },
  ])
  expect(renderTerminal('\x1b[38;5;196mx\x1b[38;2;1;2;3my')[0]!.map((span) => span.style?.fg)).toEqual(['rgb(255, 0, 0)', 'rgb(1, 2, 3)'])
})

test('titles and other escapes are dropped; plain output needs no terminal', () => {
  expect(text('\x1b]0;my title\x07hello\x1b=')).toBe('hello')
  expect(needsTerminal('plain\nlines')).toBe(false)
  expect(needsTerminal('50%\r')).toBe(true)
})
