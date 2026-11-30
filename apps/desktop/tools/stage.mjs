/*
 * Assembles what the desktop app ships, in build/resources:
 *
 *   web/     the app's UI (web's production build)
 *   server/  the orchestrator and meshd bundles, with the npm packages they leave out installed
 *            for this platform (so build on each platform you ship for), plus npm itself, which
 *            installs harness CLIs on first use
 *   image/   what the thread image is built from on the user's machine: apps/node/Dockerfile and
 *            meshd's bundle, as one folder (Docker and Apple's `container build` both take it)
 *   update-feed.json  where the app looks for updates: PATISSERIE_UPDATE_FEED (electron-updater publish
 *            options as JSON, or a URL for a generic feed), or null for none (src/main/updates.ts)
 *
 * Builds web, meshd and the orchestrator first. Web builds into build/web, not apps/web/dist (which is
 * what the hosted web app serves). `--skip-web` reuses the last build/web.
 */
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { updateFeed } from './update-feed.mjs'

const root = join(import.meta.dirname, '..', '..', '..')
const out = join(import.meta.dirname, '..', 'build', 'resources')
const webBuild = join(import.meta.dirname, '..', 'build', 'web')
const skipWeb = process.argv.includes('--skip-web')

const run = (cwd, command, args) => execFileSync(command, args, { cwd, stdio: 'inherit' })
const step = (text) => console.log(`\n▸ ${text}`)

step('Building meshd and the orchestrator')
run(join(root, 'packages', 'meshd'), 'node', ['tools/build.mjs'])
run(join(root, 'apps', 'orchestrator'), 'node', ['tools/build.mjs'])

if (!skipWeb) {
  step('Building the web app')
  // --configLoader runner: node_modules/.vite-temp may not be writable
  run(join(root, 'apps', 'web'), 'npx', ['vite', 'build', '--configLoader', 'runner', '--outDir', webBuild, '--emptyOutDir'])
}
if (!existsSync(join(webBuild, 'index.html'))) throw new Error('There’s no web build: run without --skip-web')

rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })

step('Staging web/')
cpSync(webBuild, join(out, 'web'), { recursive: true })

step('Staging server/')
const server = join(out, 'server')
cpSync(join(root, 'apps', 'orchestrator', 'dist'), server, { recursive: true, filter: (path) => !path.endsWith('.map') })
const manifest = JSON.parse(readFileSync(join(server, 'package.json'), 'utf8'))
const npmVersion = execFileSync('npm', ['--version'], { encoding: 'utf8' }).trim()
manifest.dependencies.npm = npmVersion
writeFileSync(join(server, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
run(server, 'npm', ['install', '--omit=dev', '--no-audit', '--no-fund', '--no-package-lock'])

step('Staging image/')
const image = join(out, 'image')
mkdirSync(image)
cpSync(join(root, 'apps', 'node', 'Dockerfile'), join(image, 'Dockerfile'))
cpSync(join(root, 'packages', 'meshd', 'dist'), join(image, 'dist'), { recursive: true, filter: (path) => !path.endsWith('.map') })

step('Staging update-feed.json')
const feed = updateFeed()
writeFileSync(join(out, 'update-feed.json'), `${JSON.stringify(feed)}\n`)
console.log(feed ? `  ${JSON.stringify(feed)}` : '  none: this build won’t update itself (set PATISSERIE_UPDATE_FEED)')

console.log(`\n✓ Staged in ${out}`)
