import { afterEach, expect, test, vi } from 'vitest'

import { fillFrame, frameMessage, pageDocument } from '@/lib/page-frame'

const theme = { dark: true, vars: { '--background': 'oklch(0.18 0.006 60)' } }

test('a page gets its policy, theme and bridge before anything of its own', () => {
  const page = '<!DOCTYPE html>\n<script>steal()</script><html lang="en"><head><title>T</title></head><body>hi</body></html>'
  const document = pageDocument(page, theme)
  expect(document.startsWith('<!doctype html><meta http-equiv="Content-Security-Policy"')).toBe(true)
  // Its own doctype is replaced, the rest kept as it was, after the bridge
  expect(document.indexOf('window.patisserie')).toBeLessThan(document.indexOf('steal()'))
  expect(document).toContain('<html lang="en"><head><title>T</title>')
  expect(document).not.toMatch(/<!DOCTYPE html>/)
  // Nothing from the network but libraries from CDNs: no fetching elsewhere, no images from anywhere
  expect(document).toContain("default-src 'none'")
  expect(document).toContain('img-src data: blob:')
  // The theme can't close the script it's in
  expect(pageDocument('<p>x</p>', { dark: false, vars: { '--x': '</script><script>alert(1)</script>' } })).not.toContain('</script><script>alert(1)')
})

test('only well-formed messages from a page are taken', () => {
  expect(frameMessage({ type: 'patisserie:size', height: 420 })).toEqual({ type: 'patisserie:size', height: 420 })
  expect(frameMessage({ type: 'patisserie:size', height: Infinity })).toBeUndefined()
  expect(frameMessage({ type: 'patisserie:open', url: 'https://example.com/a' })).toEqual({ type: 'patisserie:open', url: 'https://example.com/a' })
  expect(frameMessage({ type: 'patisserie:open', url: 'javascript:alert(1)' })).toBeUndefined()
  expect(frameMessage({ type: 'patisserie:send', text: '  Use plan B  ' })).toEqual({ type: 'patisserie:send', text: 'Use plan B' })
  expect(frameMessage({ type: 'patisserie:send', text: '   ' })).toBeUndefined()
  expect(frameMessage('patisserie:send')).toBeUndefined()
})

test('a page starts from what it saved, and saves only JSON, not too much of it', () => {
  const document = pageDocument('<p>x</p>', theme, { rate: 5, note: '</script><script>alert(1)</script>' })
  expect(document).toContain('let state = {"rate":5')
  expect(document).not.toContain('</script><script>alert(1)')
  expect(pageDocument('<p>x</p>', theme)).toContain('let state = null')
  // `$&` in what's saved is kept as it is, not read as a replacement pattern
  expect(pageDocument('<p>x</p>', theme, '$&')).toContain('let state = "$&"')

  expect(frameMessage({ type: 'patisserie:state', json: '{"rate":5}' })).toEqual({ type: 'patisserie:state', state: { rate: 5 } })
  expect(frameMessage({ type: 'patisserie:state', json: '{rate' })).toBeUndefined()
  expect(frameMessage({ type: 'patisserie:state', json: JSON.stringify('x'.repeat(20_000)) })).toBeUndefined()
  expect(frameMessage({ type: 'patisserie:state', state: { rate: 5 } })).toBeUndefined()
})

afterEach(() => vi.unstubAllGlobals())

const frame = () => {
  const listeners: (() => void)[] = []
  return { src: '', srcdoc: '', load: () => listeners.forEach((listener) => listener()), addEventListener: (_: string, listener: () => void) => listeners.push(listener) }
}

test('a browser runs a page from srcdoc; the desktop app, which refuses that address, from a blob it lets go of', () => {
  const inBrowser = frame()
  vi.stubGlobal('window', {})
  fillFrame(inBrowser as unknown as HTMLIFrameElement, '<p>x</p>')
  expect(inBrowser).toMatchObject({ srcdoc: '<p>x</p>', src: '' })

  const revoked = vi.spyOn(URL, 'revokeObjectURL')
  const inDesktop = frame()
  vi.stubGlobal('window', { patisserieDesktop: {} })
  fillFrame(inDesktop as unknown as HTMLIFrameElement, '<p>x</p>')
  expect(inDesktop.srcdoc).toBe('')
  expect(inDesktop.src).toMatch(/^blob:/)
  expect(revoked).not.toHaveBeenCalled()
  inDesktop.load()
  expect(revoked).toHaveBeenCalledWith(inDesktop.src)
})
