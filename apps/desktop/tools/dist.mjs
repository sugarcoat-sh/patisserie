/*
 * Packages the staged, built app with electron-builder (`npm run dist`; `-- --dir` for just the
 * unpacked app). electron-builder.yml has the fixed settings; what depends on the machine and on how
 * the app is distributed is decided here:
 *
 * Signing (macOS). A Developer ID Application certificate in the keychain (or CSC_LINK / CSC_NAME)
 * signs it for real; without one it's signed ad hoc, which opens with right-click → Open the first
 * time. Notarizing follows signing whenever Apple credentials are set, which electron-builder reads
 * itself: APPLE_KEYCHAIN_PROFILE (from `xcrun notarytool store-credentials`), or APPLE_ID +
 * APPLE_APP_SPECIFIC_PASSWORD + APPLE_TEAM_ID, or APPLE_API_KEY + APPLE_API_KEY_ID + APPLE_API_ISSUER.
 *
 * Updates. AGINT_UPDATE_FEED (as for tools/stage.mjs, which bakes it into the app) becomes the
 * publish settings, so release/ also gets the latest*.yml files the app checks. Uploading them with
 * the installers is the distribution's job; nothing is published from here.
 */
import { execFileSync } from 'node:child_process'

import { build } from 'electron-builder'

import { updateFeed } from './update-feed.mjs'

const config = {}

if (process.platform === 'darwin') {
  if (developerId()) console.log('▸ Signing with the Developer ID in the keychain')
  else {
    console.log('▸ No Developer ID certificate: signing ad hoc (not notarized)')
    config.mac = { identity: '-', notarize: false }
  }
}

const feed = updateFeed()
if (feed) {
  console.log(`▸ Update feed: ${JSON.stringify(feed)}`)
  config.publish = feed
} else {
  console.log('▸ No update feed (AGINT_UPDATE_FEED): this build won’t update itself')
}

await build({ config, publish: 'never', dir: process.argv.includes('--dir') })

function developerId() {
  if (process.env.CSC_LINK || process.env.CSC_NAME) return true
  try {
    return execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }).includes('Developer ID Application')
  } catch {
    return false
  }
}
