import { describe, expect, it } from 'vitest'

import { downloadsOf, osOf } from '../src/downloads'

const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'

describe('the desktop app’s downloads', () => {
  it('are the installers of a release, and not what the app updates itself with', () => {
    const files = [
      'Patisserie_0.1.3_aarch64.dmg', 'Patisserie_aarch64.app.tar.gz', 'Patisserie_aarch64.app.tar.gz.sig',
      'Patisserie_0.1.3_amd64.deb', 'Patisserie_0.1.3_amd64.AppImage', 'Patisserie_0.1.3_amd64.AppImage.sig', 'update-darwin-aarch64-app.json',
    ]
    expect(downloadsOf(files, 'https://app.example/desktop').map(({ os, href }) => [os, href])).toEqual([
      ['mac', 'https://app.example/desktop/Patisserie_0.1.3_aarch64.dmg'],
      ['linux', 'https://app.example/desktop/Patisserie_0.1.3_amd64.AppImage'],
      ['linux', 'https://app.example/desktop/Patisserie_0.1.3_amd64.deb'],
    ])
  })

  it.each([
    ['a Mac', MAC, 0, 'mac'],
    ['an iPad, which says it’s a Mac', MAC, 5, undefined],
    ['an iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)', 5, undefined],
    ['Linux', 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/143.0.0.0', 0, 'linux'],
    ['Linux on Arm, which there’s no release for', 'Mozilla/5.0 (X11; Linux aarch64) AppleWebKit/537.36 Chrome/143.0.0.0', 0, undefined],
    ['Android, which says it’s Linux', 'Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 Chrome/143.0.0.0 Mobile', 5, undefined],
    ['Windows', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143.0.0.0', 0, undefined],
  ])('are offered for the computer someone is on: %s', (_name, agent, touchPoints, os) => {
    expect(osOf(agent, touchPoints)).toBe(os)
  })
})
