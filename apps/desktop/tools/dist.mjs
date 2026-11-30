/*
 * Packages the app with Tauri (`npm run dist`; `-- --no-bundle` for just the binary): a .deb and an
 * AppImage on Linux, a .app and .dmg on macOS, into release/. The app is only the window: the local
 * environment is built and published separately (tools/environment.mjs), and downloaded by the app.
 *
 * Settings that depend on how the app is distributed, read here and baked into the app:
 *
 *   PATISSERIE_ENVIRONMENT_FEED  where the app downloads the environment from: the folder (URL) that
 *                                tools/environment.mjs's output is uploaded to. Without one, a
 *                                release build can't install it, and says so
 *   PATISSERIE_UPDATE_FEED       where the app's own updates come from (a URL for a folder), with
 *   PATISSERIE_UPDATE_PUBKEY     the public key of `npx tauri signer generate`, whose private key
 *   TAURI_SIGNING_PRIVATE_KEY    (and TAURI_SIGNING_PRIVATE_KEY_PASSWORD) signs them. release/ then
 *                                gets update-<os>-<arch>-<bundle>.json beside each installer: upload
 *                                them together to the feed. Without these, the build doesn't update itself
 *
 * Signing (macOS). A Developer ID Application certificate in the keychain (or APPLE_SIGNING_IDENTITY)
 * signs it; without one it's signed ad hoc, and opens with right-click → Open the first time.
 * Notarizing follows signing when Apple credentials are set: Tauri reads APPLE_ID + APPLE_PASSWORD
 * (or APPLE_APP_SPECIFIC_PASSWORD) + APPLE_TEAM_ID, or APPLE_API_ISSUER + APPLE_API_KEY +
 * APPLE_API_KEY_PATH itself; with APPLE_KEYCHAIN_PROFILE (`xcrun notarytool store-credentials`), the
 * dmg is notarized and stapled here afterwards. Only the app is signed: the environment is Node.js
 * (signed and notarized by its publisher) and JavaScript.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const desktop = join(import.meta.dirname, '..')
const bundles = join(desktop, 'src-tauri', 'target', 'release', 'bundle')
const release = join(desktop, 'release')
const noBundle = process.argv.includes('--no-bundle')
const mac = process.platform === 'darwin'
const env = { ...process.env }
const config = {}

const environmentFeed = env.PATISSERIE_ENVIRONMENT_FEED?.trim()
console.log(environmentFeed ? `▸ Environment feed: ${environmentFeed}` : '▸ No environment feed (PATISSERIE_ENVIRONMENT_FEED): this build can’t install the local environment')

const updateFeed = env.PATISSERIE_UPDATE_FEED?.trim().replace(/\/+$/, '')
if (updateFeed) {
  if (!env.PATISSERIE_UPDATE_PUBKEY?.trim()) throw new Error('PATISSERIE_UPDATE_FEED needs PATISSERIE_UPDATE_PUBKEY, the key updates are checked with')
  if (!env.TAURI_SIGNING_PRIVATE_KEY && !noBundle) throw new Error('PATISSERIE_UPDATE_FEED needs TAURI_SIGNING_PRIVATE_KEY, to sign the updates')
  console.log(`▸ Update feed: ${updateFeed}`)
  env.PATISSERIE_UPDATE_FEED = updateFeed
  config.bundle = { createUpdaterArtifacts: true }
  // The endpoint is set by the app (src-tauri/src/updates.rs); the plugin needs the key in its settings.
  // Only releases signed for the version they announce, so an old one can't be passed off as new
  config.plugins = { updater: { pubkey: env.PATISSERIE_UPDATE_PUBKEY.trim(), endpoints: [], requireSignedVersion: true } }
} else {
  console.log('▸ No update feed (PATISSERIE_UPDATE_FEED): this build won’t update itself')
  delete env.PATISSERIE_UPDATE_PUBKEY
}

if (mac) {
  env.APPLE_PASSWORD ??= env.APPLE_APP_SPECIFIC_PASSWORD
  const identity = env.APPLE_SIGNING_IDENTITY || developerId()
  if (identity) {
    env.APPLE_SIGNING_IDENTITY = identity
    console.log(`▸ Signing as ${identity}${notarizing() ? ', then notarizing' : ' (not notarized: no Apple credentials set)'}`)
  } else if (notarizing()) {
    // Apple only notarizes Developer ID signatures: don't upload an ad hoc build for it to refuse
    throw new Error('Apple credentials are set, but there’s no valid “Developer ID Application” certificate in the keychain (security find-identity -v -p codesigning)')
  } else {
    console.log('▸ No Developer ID certificate: signing ad hoc (not notarized)')
    config.bundle = { ...config.bundle, macOS: { signingIdentity: '-' } }
  }
}

const args = ['tauri', 'build', '--config', JSON.stringify(config)]
if (noBundle) args.push('--no-bundle')
else args.push('--bundles', mac ? 'app,dmg' : 'deb,appimage')
rmSync(bundles, { recursive: true, force: true })
execFileSync('npx', args, { cwd: desktop, stdio: 'inherit', env })
if (noBundle) process.exit(0)

rmSync(release, { recursive: true, force: true })
mkdirSync(release, { recursive: true })
const version = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).version
const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch] ?? process.arch
const target = mac ? 'darwin' : 'linux'
/** Each kind of bundle: its folder, the file installers download, and the file updates download */
const kinds = { deb: ['deb', '.deb', '.deb'], appimage: ['appimage', '.AppImage', '.AppImage'], app: ['macos', null, '.app.tar.gz'], dmg: ['dmg', '.dmg', null] }
for (const [kind, [folder, installer, update]] of Object.entries(kinds)) {
  const dir = join(bundles, folder)
  if (!existsSync(dir)) continue
  for (const file of readdirSync(dir)) {
    const path = join(dir, file)
    if (installer && file.endsWith(installer)) cpSync(path, join(release, file))
    if (!update || !file.endsWith(update) || !updateFeed) continue
    const signature = `${path}.sig`
    if (!existsSync(signature)) throw new Error(`${file} has no signature: is TAURI_SIGNING_PRIVATE_KEY set?`)
    cpSync(path, join(release, file))
    const manifest = { version, pub_date: new Date().toISOString(), url: `${updateFeed}/${encodeURIComponent(file)}`, signature: readFileSync(signature, 'utf8') }
    writeFileSync(join(release, `update-${target}-${arch}-${kind}.json`), `${JSON.stringify(manifest, null, 2)}\n`)
  }
}

if (mac && env.APPLE_KEYCHAIN_PROFILE && env.APPLE_SIGNING_IDENTITY) {
  for (const dmg of readdirSync(release).filter((file) => file.endsWith('.dmg'))) {
    console.log(`▸ Notarizing ${dmg}`)
    execFileSync('xcrun', ['notarytool', 'submit', join(release, dmg), '--keychain-profile', env.APPLE_KEYCHAIN_PROFILE, '--wait'], { stdio: 'inherit' })
    execFileSync('xcrun', ['stapler', 'staple', join(release, dmg)], { stdio: 'inherit' })
  }
}

console.log(`\n✓ ${readdirSync(release).map((file) => basename(file)).join(', ')} in ${release}`)

/** The first valid Developer ID in the keychain */
function developerId() {
  try {
    const identities = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    return identities.match(/"(Developer ID Application: [^"]+)"/)?.[1] ?? null
  } catch {
    return null
  }
}

/** Credentials Tauri notarizes with (it reads them itself) */
function notarizing() {
  return Boolean((env.APPLE_ID && env.APPLE_PASSWORD && env.APPLE_TEAM_ID) || (env.APPLE_API_ISSUER && env.APPLE_API_KEY && env.APPLE_API_KEY_PATH))
}
