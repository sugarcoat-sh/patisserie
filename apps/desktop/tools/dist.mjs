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
 * Updates. PATISSERIE_UPDATE_FEED (as for tools/stage.mjs, which bakes it into the app) becomes the
 * publish settings, so release/ also gets the latest*.yml files the app checks. Uploading them with
 * the installers is the distribution's job; nothing is published from here.
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'

import { build } from 'electron-builder'

import { updateFeed } from './update-feed.mjs'

// The Electron installed (at the workspace root, where electron-builder doesn't look for it)
const config = { electronVersion: createRequire(import.meta.url)('electron/package.json').version }

if (process.platform === 'darwin') {
  const identity = developerId()
  if (identity) {
    console.log(`▸ Signing as ${identity}${notarizing() ? ', then notarizing' : ' (not notarized: no Apple credentials set)'}`)
    // By name, when it came from the keychain: there may be other (development) certificates beside it
    if (identity !== 'CSC_LINK / CSC_NAME') config.mac = { identity: identity.replace(/^Developer ID Application: /, '') }
  } else if (notarizing()) {
    // Apple only notarizes Developer ID signatures: don't upload an ad hoc build for it to refuse
    throw new Error('Apple credentials are set, but there’s no valid “Developer ID Application” certificate in the keychain (security find-identity -v -p codesigning)')
  } else {
    console.log('▸ No Developer ID certificate: signing ad hoc (not notarized)')
    config.mac = { identity: '-', notarize: false }
  }
}

const feed = updateFeed()
if (feed) {
  console.log(`▸ Update feed: ${JSON.stringify(feed)}`)
  config.publish = feed
} else {
  console.log('▸ No update feed (PATISSERIE_UPDATE_FEED): this build won’t update itself')
}

await build({ config, publish: 'never', dir: process.argv.includes('--dir') })

/** The Developer ID to sign with: CSC_LINK / CSC_NAME, or the first valid one in the keychain */
function developerId() {
  if (process.env.CSC_LINK || process.env.CSC_NAME) return 'CSC_LINK / CSC_NAME'
  try {
    const identities = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    return identities.match(/"(Developer ID Application: [^"]+)"/)?.[1] ?? null
  } catch {
    return null
  }
}

/** Credentials electron-builder notarizes with (it reads them itself) */
function notarizing() {
  const env = process.env
  return Boolean(env.APPLE_KEYCHAIN_PROFILE || (env.APPLE_ID && env.APPLE_APP_SPECIFIC_PASSWORD && env.APPLE_TEAM_ID) || (env.APPLE_API_KEY && env.APPLE_API_KEY_ID && env.APPLE_API_ISSUER))
}
