/*
 * Signs a built environment (tools/environment.mjs), for servers that update themselves: they install
 * only what the holder of updater-key.pub's private half made. Adds manifest.signed.json to the folder:
 * { manifest: <manifest.json, as text>, signature }.
 *
 *   node tools/sign-environment.mjs <folder>
 *
 * With TAURI_SIGNING_PRIVATE_KEY (and its _PASSWORD), as for the app's own updates (tools/dist.mjs).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { isSigned, RELEASE_KEY } from '../../orchestrator/src/updates/signature.ts'

const [folder] = process.argv.slice(2)
const manifest = join(folder ?? '', 'manifest.json')
if (!folder || !existsSync(manifest)) throw new Error('Which folder has the environment? node tools/sign-environment.mjs <folder>')
if (!process.env.TAURI_SIGNING_PRIVATE_KEY) throw new Error('The secret TAURI_SIGNING_PRIVATE_KEY is empty or missing')

const text = readFileSync(manifest, 'utf8')
const { version } = JSON.parse(text)
execFileSync('npx', ['tauri', 'signer', 'sign', '--app-version', version, manifest], { cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'inherit'] })
const signature = readFileSync(`${manifest}.sig`, 'utf8')
rmSync(`${manifest}.sig`)
// Signed with another key, every server would refuse it
if (!isSigned(Buffer.from(text), signature, RELEASE_KEY)) throw new Error('TAURI_SIGNING_PRIVATE_KEY isn’t the private half of updater-key.pub')
writeFileSync(join(folder, 'manifest.signed.json'), `${JSON.stringify({ manifest: text, signature })}\n`)
console.log(`✓ Signed the environment, ${version}`)
