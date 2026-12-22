/*
 * Builds the local environment: what servers on this computer run on, which the app downloads and
 * installs when the user first adds one, instead of shipping it. Into build/environment:
 *
 *   manifest.json            what the app reads first (see below)
 *   meshd-<version>.tgz      the package: one for every platform (nothing native in it)
 *
 * The package (a folder, package/, in the archive):
 *
 *   supervisor.mjs           runs the servers for the app (supervisor/), on the environment's Node
 *   orchestrator.mjs         the orchestrator, and meshd beside it (host threads run that)
 *   meshd.mjs
 *   package.json             the npm packages those leave out (WebRTC, Docker's client): the app runs
 *                            `npm install` in the package once it's unpacked, so they're built for
 *                            the platform it's on. Not the Claude SDK: that's a harness, installed
 *                            only when picked
 *   image/                   what the thread image is built from: apps/node/Dockerfile and meshd's
 *                            bundle (Docker and Apple's `container build` both take the folder)
 *
 * The manifest:
 *
 *   version                  the environment's version: PATISSERIE_ENVIRONMENT_VERSION, else meshd's
 *                            version and the commit. A different one in the feed is an update
 *   package                  { url, sha256, size }: the archive, relative to the manifest
 *   node                     { version, minimum, platforms: { "<os>-<arch>": { url, sha256 } } }: Node.js
 *                            from nodejs.org (PATISSERIE_NODE_VERSION, else see runtimeNode below),
 *                            checked against its SHASUMS256.txt here, so the app checks the download.
 *                            `minimum`: the oldest major version the package runs on
 *   harnesses                { claude: ["<npm package>@<version>", …], codex: […], pi: […], antigravity: [] }:
 *                            what installing each one means, pinned to the versions tested here.
 *                            The Antigravity CLI isn't on npm: its server installs it with Google's
 *                            own install script the first time it's used, so it has nothing here
 *
 * Upload the folder to where the app's environment feed points (PATISSERIE_ENVIRONMENT_FEED when
 * building the app, see tools/dist.mjs). In development, the app installs straight from this folder.
 */
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { build } from 'esbuild'

const desktop = join(import.meta.dirname, '..')
const root = join(desktop, '..', '..')
const out = join(desktop, 'build', 'environment')
const stage = join(desktop, 'build', 'environment-package')

const run = (cwd, command, args) => execFileSync(command, args, { cwd, stdio: 'inherit' })
const step = (text) => console.log(`\n▸ ${text}`)
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))

/** Platforms the app runs on, as the manifest names them, and as nodejs.org does */
const PLATFORMS = { 'darwin-arm64': 'darwin-arm64', 'darwin-x64': 'darwin-x64', 'linux-x64': 'linux-x64', 'linux-arm64': 'linux-arm64' }

const SDK = '@anthropic-ai/claude-agent-sdk'

/** The oldest major version of Node.js the bundles are built for */
const MINIMUM_NODE = 22

const version = process.env.PATISSERIE_ENVIRONMENT_VERSION?.trim() || defaultVersion()
if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(version)) throw new Error(`The environment's version tags the thread image, so letters, digits, . _ and - only: not ${version}`)
const nodeVersion = (process.env.PATISSERIE_NODE_VERSION?.trim() || await runtimeNode()).replace(/^v/, '')

step('Building meshd and the orchestrator')
run(join(root, 'packages', 'meshd'), 'node', ['tools/build.mjs'])
run(join(root, 'apps', 'orchestrator'), 'node', ['tools/build.mjs'])

rmSync(stage, { recursive: true, force: true })
mkdirSync(join(stage, 'package'), { recursive: true })
const pkg = join(stage, 'package')

step('Staging the package')
const orchestratorDist = join(root, 'apps', 'orchestrator', 'dist')
for (const file of ['orchestrator.mjs', 'meshd.mjs']) cpSync(join(orchestratorDist, file), join(pkg, file))
await build({
  absWorkingDir: desktop,
  entryPoints: ['supervisor/main.ts'],
  outfile: join(pkg, 'supervisor.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: `node${MINIMUM_NODE}`,
  logLevel: 'warning',
  banner: { js: "import { createRequire as __createRequire } from 'node:module';\nconst require = __createRequire(import.meta.url);" },
})
const bundled = readJson(join(orchestratorDist, 'package.json'))
const dependencies = Object.fromEntries(Object.entries(bundled.dependencies).filter(([name]) => name !== SDK))
writeFileSync(join(pkg, 'package.json'), `${JSON.stringify({ name: 'patisserie-environment', version, private: true, type: 'module', dependencies }, null, 2)}\n`)

const image = join(pkg, 'image')
mkdirSync(image)
cpSync(join(root, 'apps', 'node', 'Dockerfile'), join(image, 'Dockerfile'))
cpSync(join(root, 'packages', 'meshd', 'dist'), join(image, 'dist'), { recursive: true, filter: (path) => !path.endsWith('.map') })

step('Packing')
rmSync(out, { recursive: true, force: true })
mkdirSync(out, { recursive: true })
const archive = `meshd-${version}.tgz`
run(stage, 'tar', ['-czf', join(out, archive), 'package'])

step(`Node.js ${nodeVersion}`)
const sums = await fetchText(`https://nodejs.org/dist/v${nodeVersion}/SHASUMS256.txt`)
const platforms = {}
for (const [ours, theirs] of Object.entries(PLATFORMS)) {
  const file = `node-v${nodeVersion}-${theirs}.tar.gz`
  const sha256 = sums.split('\n').find((line) => line.trim().endsWith(`  ${file}`))?.split(/\s+/)[0]
  if (!sha256) throw new Error(`nodejs.org lists no ${file}`)
  platforms[ours] = { url: `https://nodejs.org/dist/v${nodeVersion}/${file}`, sha256 }
}

const manifest = {
  version,
  package: { url: archive, sha256: sha256Of(join(out, archive)), size: statSync(join(out, archive)).size },
  node: { version: nodeVersion, minimum: MINIMUM_NODE, platforms },
  harnesses: {
    claude: [`${SDK}@${installedVersion(SDK)}`],
    codex: [`@openai/codex@${installedVersion('@openai/codex') ?? npmLatest('@openai/codex')}`],
    pi: [`@mariozechner/pi-coding-agent@${installedVersion('@mariozechner/pi-coding-agent')}`],
    antigravity: [],
  },
}
writeFileSync(join(out, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(JSON.stringify(manifest, null, 2))
console.log(`\n✓ The environment, ${version}, is in ${out}`)

function defaultVersion() {
  const meshd = readJson(join(root, 'packages', 'meshd', 'package.json')).version
  try {
    const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim() !== ''
    return `${meshd}-${commit}${dirty ? `-dev${Date.now().toString(36)}` : ''}`
  } catch {
    return `${meshd}-dev${Date.now().toString(36)}`
  }
}

/** The version installed in the workspace (looking up from meshd, as Node resolves it), if any */
function installedVersion(name) {
  for (let dir = join(root, 'packages', 'meshd'); ; dir = dirname(dir)) {
    const manifestPath = join(dir, 'node_modules', name, 'package.json')
    if (existsSync(manifestPath)) return readJson(manifestPath).version
    if (dirname(dir) === dir) return null
  }
}

function npmLatest(name) {
  return execFileSync('npm', ['view', name, 'version'], { encoding: 'utf8' }).trim()
}

function sha256Of(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

/**
 * The Node.js servers run on: the major version the orchestrator's image has, whatever is building this.
 * An orchestrator from before `minimum` takes no release for another major version than its image's, so
 * a newer one here would stop servers in containers from updating themselves. This Node.js when it's
 * one of those, else the latest of them
 */
async function runtimeNode() {
  const major = /^FROM node:(\d+)/m.exec(readFileSync(join(root, 'apps', 'orchestrator', 'Dockerfile'), 'utf8'))?.[1]
  if (!major) throw new Error('The orchestrator’s Dockerfile doesn’t say which Node.js it’s on')
  if (process.versions.node.split('.')[0] === major) return process.versions.node
  const sums = await fetchText(`https://nodejs.org/dist/latest-v${major}.x/SHASUMS256.txt`)
  const version = /node-v(\d+\.\d+\.\d+)-/.exec(sums)?.[1]
  if (!version) throw new Error(`nodejs.org doesn’t say what the latest Node.js ${major} is`)
  return version
}

async function fetchText(url) {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`${url}: ${response.status}`)
  return response.text()
}
