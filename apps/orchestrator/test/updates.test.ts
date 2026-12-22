import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Busy } from '@patisserie/meshd'
import { describe, expect, test, vi } from 'vitest'

import { isNewer, RESTART_EXIT_CODE } from '../src/updates/layout'
import { SelfUpdater, type Manifest, type SelfUpdaterDeps } from '../src/updates/updater'

const temp = () => mkdtempSync(join(tmpdir(), 'updates-'))
const wait = async (until: () => boolean, ms = 10_000) => {
  const deadline = Date.now() + ms
  while (!until()) {
    if (Date.now() > deadline) throw new Error('Timed out')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

test('releases compare by number; a build that isn’t one is older than any', () => {
  expect(isNewer('0.1.16', '0.1.15')).toBe(true)
  expect(isNewer('0.2.0', '0.1.99')).toBe(true)
  expect(isNewer('0.1.15', '0.1.15')).toBe(false)
  expect(isNewer('0.1.9', '0.1.10')).toBe(false)
  expect(isNewer('0.1.0', '0.0.0-dev')).toBe(true)
  expect(isNewer('edge-abc', '0.1.0')).toBe(false)
})

/** A release feed, as the site serves it: a manifest and the package it names */
function feed(version: string, { node = process.versions.node, minimum, tamper = false }: { node?: string; minimum?: number; tamper?: boolean } = {}) {
  const root = temp()
  mkdirSync(join(root, 'package'))
  writeFileSync(join(root, 'package', 'orchestrator.mjs'), 'process.exit(0)\n')
  writeFileSync(join(root, 'package', 'package.json'), JSON.stringify({ name: 'patisserie-environment', version, dependencies: { 'node-datachannel': '0.33.7' } }))
  const archive = join(root, 'release.tgz')
  execFileSync('tar', ['-czf', archive, '-C', root, 'package'])
  const bytes = readFileSync(archive)
  const manifest: Manifest = {
    version,
    package: { url: `meshd-${version}.tgz`, sha256: createHash('sha256').update(tamper ? Buffer.from('other') : bytes).digest('hex') },
    node: { version: node, ...(minimum === undefined ? {} : { minimum }) },
    harnesses: { claude: ['@anthropic-ai/claude-agent-sdk@0.3.332'] },
  }
  const fetch = (async (url: URL | string) => {
    const path = new URL(url).pathname
    if (path.endsWith('/manifest.json')) return new Response(JSON.stringify(manifest))
    if (path.endsWith(`/meshd-${version}.tgz`)) return new Response(bytes)
    return new Response('', { status: 404 })
  }) as typeof globalThis.fetch
  return { fetch, manifest }
}

function updater(overrides: Partial<SelfUpdaterDeps> & Pick<SelfUpdaterDeps, 'fetch'>) {
  const calls = { installed: [] as string[], prepared: [] as string[], restarts: 0 }
  const dir = temp()
  const updates = new SelfUpdater({
    current: '0.1.15',
    feed: 'https://example.test/environment',
    dir,
    unpack: async (archive, into) => void execFileSync('tar', ['-xzf', archive, '-C', into]),
    install: async (folder) => {
      calls.installed.push(JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).dependencies)
      mkdirSync(join(folder, 'node_modules'))
    },
    prepare: async (version) => void calls.prepared.push(version),
    restart: () => void calls.restarts++,
    ...overrides,
  })
  return { updates, dir, calls }
}

describe('an orchestrator updating itself', () => {
  test('installs a newer release, gets its thread image ready, and restarts once no thread is working', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const { fetch } = feed('0.1.16')
    const { updates, dir, calls } = updater({ fetch })
    let busy: Busy = 'turn'
    updates.start(() => busy)

    expect(await updates.check()).toMatchObject({ current: '0.1.15', latest: '0.1.16', available: true, auto: true, state: 'idle' })
    await updates.apply()
    await vi.waitFor(() => expect(updates.status().state).toBe('waiting'), { timeout: 10_000 })
    expect(existsSync(join(dir, 'versions', '0.1.16', '.ready'))).toBe(true)
    expect(existsSync(join(dir, 'versions', '0.1.16', 'orchestrator.mjs'))).toBe(true)
    expect(JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8'))).toEqual({ version: '0.1.16' })
    // Claude's SDK goes beside meshd, as in the image
    expect(calls.installed[0]).toMatchObject({ 'node-datachannel': '0.33.7', '@anthropic-ai/claude-agent-sdk': '0.3.332' })
    expect(calls.prepared).toEqual(['0.1.16'])
    expect(calls.restarts).toBe(0)

    busy = undefined
    // The next idle check schedules the restart, leaving time for the RPC reply.
    vi.advanceTimersToNextTimer()
    expect(updates.status().state).toBe('restarting')
    expect(calls.restarts).toBe(0)
    vi.advanceTimersByTime(1_000)
    expect(calls.restarts).toBe(1)
    updates.stop()
  }, 15_000)

  test('waits for what an agent left running in the background, but not for ever, nor when asked to update', async ({ onTestFinished }) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    onTestFinished(() => { vi.useRealTimers() })
    const waiting = async (busy: () => Busy) => {
      const { updates, calls } = updater({ fetch: feed('0.1.16').fetch })
      updates.start(busy)
      onTestFinished(() => updates.stop())
      // By itself: turning updating by itself on looks at once
      await updates.configure(true)
      await vi.waitFor(() => expect(updates.status().state).toBe('waiting'), { timeout: 10_000 })
      return { updates, calls }
    }
    const minutes = (count: number) => vi.advanceTimersByTime(count * 60_000)

    const first = await waiting(() => 'background')
    minutes(5 * 60)
    expect(first.calls.restarts).toBe(0)
    minutes(65)
    expect(first.calls.restarts).toBe(1)

    const second = await waiting(() => 'background')
    minutes(5)
    expect(second.calls.restarts).toBe(0)
    await second.updates.apply()
    await vi.waitFor(() => expect(second.updates.status().state).toMatch(/waiting|restarting/))
    minutes(1)
    expect(second.calls.restarts).toBe(1)

    // A turn is never cut short
    const third = await waiting(() => 'turn')
    await third.updates.apply()
    minutes(24 * 60)
    expect(third.calls.restarts).toBe(0)
  }, 20_000)

  test('refuses a download that isn’t what the release says', async () => {
    const { fetch } = feed('0.1.16', { tamper: true })
    const { updates, dir } = updater({ fetch })
    await updates.apply()
    await wait(() => updates.status().state === 'failed')
    expect(updates.status().error).toMatch(/checksum/)
    expect(existsSync(join(dir, 'current.json'))).toBe(false)
  })

  test('a release for another Node.js needs a new image instead', async () => {
    const { fetch } = feed('0.1.16', { node: '24.1.0' })
    const { updates } = updater({ fetch, nodeVersion: '22.23.5' })
    expect(await updates.check()).toMatchObject({ latest: '0.1.16', available: false, needsImage: expect.stringMatching(/Node\.js 24/) })
  })

  test('a release made with a newer Node.js installs here when it says it runs on this one', async () => {
    const { fetch } = feed('0.1.16', { node: '26.1.0', minimum: 22 })
    expect(await updater({ fetch, nodeVersion: '22.23.5' }).updates.check()).toMatchObject({ latest: '0.1.16', available: true })
    expect(await updater({ fetch, nodeVersion: '20.9.0' }).updates.check()).toMatchObject({ available: false, needsImage: expect.stringMatching(/Node\.js 22/) })
  })

  test('nothing newer, nothing to do; turned off, it only checks', async () => {
    const { fetch } = feed('0.1.15')
    const { updates } = updater({ fetch })
    expect(await updates.check()).toMatchObject({ latest: '0.1.15', available: false })
    expect((await updates.configure(false)).auto).toBe(false)
  })
})

let built = false

/** The launcher, built, in a folder of its own with a stand-in for the orchestrator built into the image */
function launcherWith(builtIn: string) {
  const app = temp()
  const dist = join(import.meta.dirname, '..', 'dist', 'launcher.mjs')
  // Built fresh, so the test is of the launcher as it is now
  if (!built) execFileSync('node', ['tools/build.mjs'], { cwd: join(import.meta.dirname, '..') })
  built = true
  cpSync(dist, join(app, 'launcher.mjs'))
  writeFileSync(join(app, 'orchestrator.mjs'), builtIn)
  const updates = join(temp(), 'updates')
  const install = (version: string, source: string) => {
    mkdirSync(join(updates, 'versions', version), { recursive: true })
    writeFileSync(join(updates, 'versions', version, 'orchestrator.mjs'), source)
    writeFileSync(join(updates, 'versions', version, '.ready'), '')
    writeFileSync(join(updates, 'current.json'), JSON.stringify({ version }))
  }
  const run = () => spawnSync('node', [join(app, 'launcher.mjs')], { env: { ...process.env, MESHD_UPDATES_DIR: updates }, encoding: 'utf8', timeout: 20_000 })
  return { updates, install, run }
}

describe('the launcher', () => {
  test('runs the release installed, and runs it again when it restarts to update', () => {
    const { updates, install, run } = launcherWith('console.log("built-in"); process.exit(0)\n')
    const runs = join(updates, 'runs')
    // The first time it asks to restart (it updated); the second, it stops
    install('9.9.9', `
      import { appendFileSync, readFileSync } from 'node:fs'
      appendFileSync(${JSON.stringify(runs)}, 'x')
      console.log('installed', process.env.MESHD_LAUNCHER)
      process.exit(readFileSync(${JSON.stringify(runs)}, 'utf8').length === 1 ? ${RESTART_EXIT_CODE} : 0)
    `)
    const result = run()
    expect(result.status).toBe(0)
    expect(result.stdout.match(/installed 1/g)?.length).toBe(2)
    expect(result.stdout).not.toContain('built-in')
  })

  test('a release that stops straight after starting is marked bad, and the image’s own runs instead', () => {
    const { updates, install, run } = launcherWith('console.log("built-in"); process.exit(0)\n')
    install('9.9.9', 'process.exit(3)\n')
    const result = run()
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('built-in')
    expect(result.stderr).toMatch(/9\.9\.9 stopped straight after starting/)
    expect(JSON.parse(readFileSync(join(updates, 'bad.json'), 'utf8'))).toEqual({ versions: ['9.9.9'] })
  })

  test('the image’s own release, when nothing newer is installed', () => {
    const { install, run } = launcherWith('console.log("built-in"); process.exit(4)\n')
    install('0.0.1', 'console.log("old"); process.exit(0)\n')
    const result = run()
    expect(result.stdout).toContain('built-in')
    // Its exit is the launcher's, for Docker's restart policy
    expect(result.status).toBe(4)
  })
})
