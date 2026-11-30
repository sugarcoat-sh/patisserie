/*
 * Packages the app with Tauri (`npm run dist`; `-- --no-bundle` for just the binary): a .deb and an
 * AppImage on Linux, a .app and .dmg on macOS, into release/. The app is only the window: the local
 * environment is built and published separately (tools/environment.mjs), and downloaded by the app.
 * .github/workflows/desktop.yml runs this for releases; it works the same on a Mac or a Linux box.
 *
 * Where the app gets things, baked into it:
 *
 *   PATISSERIE_ENVIRONMENT_FEED  where it downloads the environment from (the folder holding
 *                                tools/environment.mjs's output). Without one, a release build can't
 *                                install it, and says so
 *   PATISSERIE_UPDATE_FEED       where its own updates come from (a folder URL). release/ then gets,
 *                                beside each update bundle, update-<os>-<arch>-<bundle>.json pointing
 *                                to it there: publish them together in that folder. Needs
 *   TAURI_SIGNING_PRIVATE_KEY    the private key of updater-key.pub (TAURI_SIGNING_PRIVATE_KEY_PASSWORD
 *                                if it has one), which signs updates. PATISSERIE_UPDATE_PUBKEY
 *                                overrides updater-key.pub, for trying another key
 *
 * Signing (macOS). A Developer ID Application certificate: in the keychain, or (CI) APPLE_CERTIFICATE
 * (the .p12, base64) + APPLE_CERTIFICATE_PASSWORD with APPLE_SIGNING_IDENTITY naming it. Without one
 * it's signed ad hoc, and opens with right-click → Open the first time. Notarizing follows when
 * Apple credentials are set:
 *
 *   APPLE_ID + APPLE_PASSWORD (app-specific) + APPLE_TEAM_ID, or APPLE_API_ISSUER + APPLE_API_KEY +
 *   APPLE_API_KEY_PATH: Tauri notarizes and staples the app as it builds it (what CI uses)
 *   APPLE_KEYCHAIN_PROFILE (from `xcrun notarytool store-credentials <name>`): done here after the
 *   build: the dmg is notarized, then the dmg and the app are stapled, and the update bundle is made
 *   again from the stapled app and signed again
 *
 * Only the app is signed: the environment is Node.js (signed and notarized by its publisher) and JavaScript.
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
const version = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8')).version

const environmentFeed = env.PATISSERIE_ENVIRONMENT_FEED?.trim()
console.log(environmentFeed ? `▸ Environment feed: ${environmentFeed}` : '▸ No environment feed (PATISSERIE_ENVIRONMENT_FEED): this build can’t install the local environment')

const updateFeed = env.PATISSERIE_UPDATE_FEED?.trim().replace(/\/+$/, '')
if (updateFeed) {
  const pubkey = env.PATISSERIE_UPDATE_PUBKEY?.trim() || readFileSync(join(desktop, 'updater-key.pub'), 'utf8').trim()
  if (!env.TAURI_SIGNING_PRIVATE_KEY && !noBundle) throw new Error('PATISSERIE_UPDATE_FEED needs TAURI_SIGNING_PRIVATE_KEY, to sign the updates')
  console.log(`▸ Update feed: ${updateFeed}`)
  env.PATISSERIE_UPDATE_FEED = updateFeed
  env.PATISSERIE_UPDATE_PUBKEY = pubkey
  config.bundle = { createUpdaterArtifacts: true }
  // The endpoint is set by the app (src-tauri/src/updates.rs); the plugin needs the key in its settings.
  // Only releases signed for the version they announce, so an old one can't be passed off as new
  config.plugins = { updater: { pubkey, endpoints: [], requireSignedVersion: true } }
} else {
  console.log('▸ No update feed (PATISSERIE_UPDATE_FEED): this build won’t update itself')
  delete env.PATISSERIE_UPDATE_PUBKEY
}

const keychainProfile = mac ? env.APPLE_KEYCHAIN_PROFILE?.trim() : undefined
if (mac) {
  env.APPLE_PASSWORD ??= env.APPLE_APP_SPECIFIC_PASSWORD
  const identity = env.APPLE_SIGNING_IDENTITY || developerId()
  if (identity) {
    env.APPLE_SIGNING_IDENTITY = identity
    console.log(`▸ Signing as ${identity}${notarizing() ? ', then notarizing' : ' (not notarized: no Apple credentials set)'}`)
  } else if (notarizing()) {
    // Apple only notarizes Developer ID signatures: don't upload an ad hoc build for it to refuse
    throw new Error('Apple credentials are set, but there’s no Developer ID Application certificate (security find-identity -v -p codesigning, or APPLE_CERTIFICATE + APPLE_SIGNING_IDENTITY)')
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

if (keychainProfile && env.APPLE_SIGNING_IDENTITY && !tauriNotarizes()) notarizeWithProfile(keychainProfile)

rmSync(release, { recursive: true, force: true })
mkdirSync(release, { recursive: true })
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

console.log(`\n✓ ${readdirSync(release).map((file) => basename(file)).join(', ')} in ${release}`)

/**
 * Notarizes with a notarytool keychain profile, which Tauri doesn't take: the dmg (and so the app
 * in it) goes to Apple; then the dmg and the app are stapled, and the update bundle, made before,
 * is made again from the stapled app and signed again
 */
function notarizeWithProfile(profile) {
  const dmg = readdirSync(join(bundles, 'dmg')).find((file) => file.endsWith('.dmg'))
  const appDir = join(bundles, 'macos')
  const app = readdirSync(appDir).find((file) => file.endsWith('.app'))
  if (!dmg || !app) throw new Error('There’s no .dmg or .app to notarize')
  console.log(`▸ Notarizing ${dmg} with the keychain profile ${profile} (a few minutes)`)
  execFileSync('xcrun', ['notarytool', 'submit', join(bundles, 'dmg', dmg), '--keychain-profile', profile, '--wait'], { stdio: 'inherit' })
  execFileSync('xcrun', ['stapler', 'staple', join(bundles, 'dmg', dmg)], { stdio: 'inherit' })
  execFileSync('xcrun', ['stapler', 'staple', join(appDir, app)], { stdio: 'inherit' })
  const updateBundle = join(appDir, `${app}.tar.gz`)
  if (existsSync(updateBundle)) {
    rmSync(updateBundle)
    rmSync(`${updateBundle}.sig`, { force: true })
    execFileSync('tar', ['-czf', updateBundle, '-C', appDir, app], { stdio: 'inherit', env: { ...env, COPYFILE_DISABLE: '1' } })
    execFileSync('npx', ['tauri', 'signer', 'sign', '--app-version', version, updateBundle], { cwd: desktop, stdio: 'inherit', env })
  }
}

/** The first valid Developer ID in the keychain */
function developerId() {
  try {
    const identities = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' })
    return identities.match(/"(Developer ID Application: [^"]+)"/)?.[1] ?? null
  } catch {
    return null
  }
}

/** Credentials Tauri notarizes with itself */
function tauriNotarizes() {
  return Boolean((env.APPLE_ID && env.APPLE_PASSWORD && env.APPLE_TEAM_ID) || (env.APPLE_API_ISSUER && env.APPLE_API_KEY && env.APPLE_API_KEY_PATH))
}

function notarizing() {
  return tauriNotarizes() || Boolean(keychainProfile)
}
