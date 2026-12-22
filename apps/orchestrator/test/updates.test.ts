import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { Busy } from '@patisserie/meshd'
import { describe, expect, test, vi } from 'vitest'

import { isNewer, RESTART_EXIT_CODE } from '../src/updates/layout'
import { isSigned, RELEASE_KEY } from '../src/updates/signature'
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
function feed(version: string, { node = process.versions.node, minimum, tamper = false, signed }: { node?: string; minimum?: number; tamper?: boolean; signed?: (manifest: string) => object } = {}) {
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
    if (path.endsWith('/manifest.signed.json') && signed) return new Response(JSON.stringify(signed(JSON.stringify(manifest))))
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

/** A key as minisign has them, and what signs with it */
function signer() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const id = createHash('sha256').update(publicKey.export({ format: 'der', type: 'spki' })).digest().subarray(0, 8)
  const pack = (algorithm: string, value: Buffer) => Buffer.from(`untrusted comment: x\n${Buffer.concat([Buffer.from(algorithm), id, value]).toString('base64')}\n`).toString('base64')
  return {
    key: pack('Ed', publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)),
    sign: (text: string) => pack('ED', sign(null, createHash('blake2b512').update(text).digest(), privateKey)),
  }
}

test('signatures made by the tool that signs releases hold for what was signed, and the key is the desktop app’s', () => {
  // From \`tauri signer generate\` and \`tauri signer sign\`, with a key made for this
  const key = 'dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk6IDk0QjRFMUFGNTZDQTUyMzUKUldRMVVzcFdyK0cwbERGV1NYYXlHTEE1T0Y5cUtHQXNtN1oxZDFYaDZWck9naGx6N1JtMUdLT24K'
  const signature = 'dW50cnVzdGVkIGNvbW1lbnQ6IHNpZ25hdHVyZSBmcm9tIHRhdXJpIHNlY3JldCBrZXkKUlVRMVVzcFdyK0cwbE5YcUN5bGNLTk1mNXJaY3lITUt5eEM4V3BDRmZoNWU4UTAveUpLY05oT2pQNzUxa09tT0dTaVNRZUdSSzBWWDZ2blZIamVKRFFxM1ljRDdqWVJvK0FZPQp0cnVzdGVkIGNvbW1lbnQ6IHRpbWVzdGFtcDoxNzk3OTc0ODA3CWZpbGU6bS5qc29uCXZlcnNpb246MC4xLjE2CkZBVXlvZjlvZWtkcCszYVhzUUdic1Zoa29XSVYxa1paVGtMa1RJMGFWYTNXa015ZTZCSmhpYjRGVlVDcExVL2t4ME5VTTN4dnFaZkptb29FZG5xTkFRPT0K'
  const signed = Buffer.from('{\n  "version": "0.1.16"\n}\n')
  expect(isSigned(signed, signature, key)).toBe(true)
  expect(isSigned(Buffer.from('{\n  "version": "0.1.17"\n}\n'), signature, key)).toBe(false)
  expect(isSigned(signed, signature, RELEASE_KEY)).toBe(false)
  expect(isSigned(signed, 'nonsense', key)).toBe(false)
  expect(RELEASE_KEY).toBe(readFileSync(join(import.meta.dirname, '..', '..', 'desktop', 'updater-key.pub'), 'utf8').trim())
})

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

  test('takes only a release signed with the key it knows, when it knows one', async () => {
    const [ours, other] = [signer(), signer()]
    const check = async (signed?: (manifest: string) => object) => {
      const { updates, dir } = updater({ fetch: feed('0.1.16', { signed }).fetch, key: ours.key })
      await updates.apply()
      await wait(() => ['failed', 'waiting', 'restarting'].includes(updates.status().state))
      updates.stop()
      return { ...updates.status(), installed: existsSync(join(dir, 'current.json')) }
    }
    expect(await check((manifest) => ({ manifest, signature: ours.sign(manifest) }))).toMatchObject({ latest: '0.1.16', installed: true })
    const refused = { state: 'failed', installed: false, error: expect.stringMatching(/isn’t signed with Patisserie’s key/) }
    expect(await check((manifest) => ({ manifest, signature: other.sign(manifest) }))).toMatchObject(refused)
    expect(await check((manifest) => ({ manifest: manifest.replace('0.1.16', '0.1.17'), signature: ours.sign(manifest) }))).toMatchObject(refused)
    expect(await check((manifest) => JSON.parse(manifest))).toMatchObject(refused)
    // The unsigned manifest is there, for servers from before: it isn't fallen back on
    expect(await check()).toMatchObject({ state: 'failed', installed: false, error: expect.stringMatching(/answered 404/) })
  }, 20_000)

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
