import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { ClaudeHarness, sdkCopies } from '../src/harness/claude'
import { CodexHarness } from '../src/harness/codex/codex'
import type { HarnessAdapter } from '../src/harness/harness'
import { HarnessUpdates, type Published } from '../src/harness/harness-updates'
import { Installer } from '../src/harness/installer'
import { compareVersions, HarnessVersions, newestRelease, parseVersion, sameRange } from '../src/harness/versions'

/*
 * Keeping Claude Code and Codex up to date between releases: copies at versions of their own, per
 * platform, in a harness folder several nodes may share, and a server checking for them, installing
 * them, and telling its containers which to run. npm is a stand-in that writes the package as npm would
 */

const SDK = '@anthropic-ai/claude-agent-sdk'
const CODEX = '@openai/codex'

/** What the real one in this workspace is: the baseline Claude's range comes from */
const shipped = sdkCopies(undefined, undefined)[0]!.version

/** Writes `pkg@version` into `cwd`'s node_modules, as `npm install` would (with a bin for Codex, an entry point for the SDK) */
function fakeNpm(calls: string[] = [], { delayMs = 0 }: { delayMs?: number } = {}) {
  return async (cwd: string, spec: string) => {
    calls.push(spec)
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
    const at = spec.lastIndexOf('@')
    writePackage(cwd, spec.slice(0, at), spec.slice(at + 1))
  }
}

function writePackage(cwd: string, pkg: string, version: string): void {
  const dir = join(cwd, 'node_modules', pkg)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: pkg, version, type: 'module', exports: { '.': { default: './sdk.mjs' } }, bin: { codex: 'codex.js' } }))
  writeFileSync(join(dir, 'sdk.mjs'), `export const version = ${JSON.stringify(version)}\n`)
  writeFileSync(join(dir, 'codex.js'), '#!/usr/bin/env node\n')
  mkdirSync(join(cwd, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(cwd, 'node_modules', '.bin', 'codex'), '#!/usr/bin/env node\n')
}

let dir: string
let path: string | undefined
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'harness-updates-'))
  // No codex of the machine's own in the way
  path = process.env.PATH
  process.env.PATH = ''
})
afterEach(() => {
  process.env.PATH = path
})

describe('versions', () => {
  it('orders versions and ranges them as npm does', () => {
    expect(['0.3.10', '0.3.9', '0.3.10-beta.1', '1.0.0', '0.4.0'].sort(compareVersions)).toEqual(['0.3.9', '0.3.10-beta.1', '0.3.10', '0.4.0', '1.0.0'])
    expect(parseVersion('0.177.3-linux-x64')?.prerelease).toBe('linux-x64')
    expect(sameRange('0.3.336', '0.3.400')).toBe(true)
    expect(sameRange('0.3.336', '0.4.0')).toBe(false)
    expect(sameRange('2.1.0', '2.9.1')).toBe(true)
    // Never past `latest`, never a prerelease, and only what the range takes
    expect(newestRelease(['0.3.1', '0.3.2', '0.3.3-alpha', '0.4.0'], '0.4.0', (version) => sameRange('0.3.0', version))).toBe('0.3.2')
    expect(newestRelease(['0.1.0', '0.2.0', '0.3.0'], '0.2.0')).toBe('0.2.0')
  })
})

describe('HarnessVersions', () => {
  it('installs a version once, for this platform, and lists the copies newest first', async () => {
    const calls: string[] = []
    const versions = new HarnessVersions({ dir, platform: 'linux-x64-glibc', npmInstall: fakeNpm(calls) })
    await versions.install('codex', CODEX, '0.10.0')
    await versions.install('codex', CODEX, '0.9.0')
    await versions.install('codex', CODEX, '0.10.0')
    expect(calls).toEqual([`${CODEX}@0.10.0`, `${CODEX}@0.9.0`])
    expect(versions.installed('codex').map((copy) => copy.version)).toEqual(['0.10.0', '0.9.0'])
    // Another platform sharing the folder has none of them
    expect(new HarnessVersions({ dir, platform: 'linux-x64-musl' }).installed('codex')).toEqual([])
  })

  it('has one of the nodes sharing a folder install a version, and the others wait for it', async () => {
    const calls: string[] = []
    const nodes = [0, 1, 2].map(() => new HarnessVersions({ dir, platform: 'linux-x64-glibc', npmInstall: fakeNpm(calls, { delayMs: 200 }) }))
    const roots = await Promise.all(nodes.map((node) => node.install('claude', SDK, '0.3.500')))
    expect(calls).toHaveLength(1)
    expect(new Set(roots).size).toBe(1)
    expect(existsSync(join(roots[0]!, 'node_modules', SDK, 'package.json'))).toBe(true)
  })

  it('takes over an install that died half way, and leaves nothing of a failed one', async () => {
    const folder = join(dir, 'versions', 'codex', 'linux-x64-glibc')
    mkdirSync(join(folder, '.0.5.0.lock'), { recursive: true })
    const old = new Date(Date.now() - 60 * 60_000)
    utimesSync(join(folder, '.0.5.0.lock'), old, old)
    const versions = new HarnessVersions({ dir, platform: 'linux-x64-glibc', npmInstall: fakeNpm() })
    await versions.install('codex', CODEX, '0.5.0')
    expect(versions.installed('codex').map((copy) => copy.version)).toEqual(['0.5.0'])

    const failing = new HarnessVersions({ dir, platform: 'linux-x64-glibc', npmInstall: async () => { throw new Error('offline') } })
    await expect(failing.install('codex', CODEX, '0.6.0')).rejects.toThrow('offline')
    expect(failing.installed('codex').map((copy) => copy.version)).toEqual(['0.5.0'])
    // A second try isn't kept waiting by a lock the failed one left
    await new HarnessVersions({ dir, platform: 'linux-x64-glibc', npmInstall: fakeNpm() }).install('codex', CODEX, '0.6.0')
  })

  it('keeps the newest copies when pruning', async () => {
    const versions = new HarnessVersions({ dir, platform: 'p', npmInstall: fakeNpm() })
    for (const version of ['1.0.0', '1.2.0', '1.1.0']) await versions.install('codex', CODEX, version)
    await versions.prune('codex')
    expect(versions.installed('codex').map((copy) => copy.version)).toEqual(['1.2.0', '1.1.0'])
  })

  it('holds harnesses back until what holds them is done', async () => {
    const versions = new HarnessVersions({ dir })
    let release!: () => void
    versions.hold(new Promise<void>((resolve) => { release = resolve }))
    let settled = false
    const waiting = versions.settled().then(() => { settled = true })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(settled).toBe(false)
    release()
    await waiting
    expect(settled).toBe(true)
  })
})

describe('which copy runs', () => {
  it('runs the newest Codex: the one installed on first use, or one updated since', async () => {
    const versions = new HarnessVersions({ dir, npmInstall: fakeNpm() })
    const installer = new Installer(dir, versions)
    // Installed on first use, in the harness folder itself
    writeFileSync(join(dir, 'package.json'), '{}')
    writePackage(dir, CODEX, '0.100.0')
    const codex = new CodexHarness(installer)
    expect(codex.updates.current()).toEqual({ version: '0.100.0' })
    await versions.install('codex', CODEX, '0.101.0')
    expect(codex.updates.current()).toEqual({ version: '0.101.0' })
    expect((await installer.command('codex', CODEX)).at(-1)).toContain(join('versions', 'codex', versions.platform, '0.101.0'))
  })

  it('leaves a codex on the PATH alone', () => {
    const bin = join(dir, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'codex'), '#!/bin/sh\n', { mode: 0o755 })
    process.env.PATH = bin
    expect(new CodexHarness(new Installer(dir, new HarnessVersions({ dir }))).updates.current().unmanaged).toContain('PATH')
  })

  it('runs the newest Claude SDK in the range this meshd is built against, and no other', async () => {
    const versions = new HarnessVersions({ dir, npmInstall: fakeNpm() })
    const claude = new ClaudeHarness(dir, { versions })
    expect(claude.updates!.current()).toEqual({ version: shipped })
    const [major, minor, patch] = parseVersion(shipped)!.numbers
    const newer = `${major}.${minor}.${patch + 1}`
    const nextRange = major > 0 ? `${major + 1}.0.0` : `0.${minor + 1}.0`
    await versions.install('claude', SDK, nextRange)
    expect(claude.updates!.current()).toEqual({ version: shipped })
    await versions.install('claude', SDK, newer)
    expect(claude.updates!.current()).toEqual({ version: newer })
    expect(sdkCopies(dir, versions)[0]).toMatchObject({ version: newer, where: 'updated' })
    // What it would update to: never out of its range
    expect(claude.updates!.pick([shipped, newer, nextRange], nextRange)).toBe(newer)
  })
})

describe('HarnessUpdates', () => {
  /** A stand-in harness whose version is the newest copy installed, else `shipped` */
  function harness(id: 'claude' | 'codex', pkg: string, shippedVersion: string, versions: HarnessVersions): HarnessAdapter {
    return {
      id,
      supports: { steer: false, approvals: false, resume: false },
      probe: async () => ({ id, installed: true, authed: true, models: [], supports: { steer: false, approvals: false, resume: false } }),
      start: () => { throw new Error('not here') },
      updates: {
        package: pkg,
        current: () => ({ version: versions.installed(id)[0]?.version ?? shippedVersion }),
        pick: (all, latest) => newestRelease(all, latest, (version) => id !== 'claude' || sameRange(shippedVersion, version)),
      },
    }
  }

  function setUp(published: Record<string, Published>, { platform = 'p', calls = [] as string[] } = {}) {
    const versions = new HarnessVersions({ dir, platform, npmInstall: fakeNpm(calls) })
    const harnesses = [harness('claude', SDK, '0.3.1', versions), harness('codex', CODEX, '0.50.0', versions)]
    const updates = new HarnessUpdates({
      harnesses, versions, settingsFile: join(dir, 'state', 'harness-updates.json'),
      published: async (pkg) => {
        const found = published[pkg]
        if (!found) throw new Error(`${pkg} isn’t on npm`)
        return found
      },
    })
    return { versions, updates, calls }
  }

  const npm = {
    [SDK]: { versions: ['0.3.1', '0.3.2', '0.3.3', '0.4.0'], latest: '0.4.0' },
    [CODEX]: { versions: ['0.50.0', '0.51.0', '0.52.0-alpha.1'], latest: '0.51.0' },
  }

  it('says what’s out, installs it when asked, and then runs it', async () => {
    const { updates, calls } = setUp(npm)
    expect(updates.status()).toMatchObject({ auto: true, state: 'idle', harnesses: [{ harness: 'claude', current: '0.3.1', available: false }, { harness: 'codex', current: '0.50.0', available: false }] })

    const checked = await updates.check()
    expect(checked.harnesses).toEqual([
      { harness: 'claude', current: '0.3.1', latest: '0.3.3', available: true },
      { harness: 'codex', current: '0.50.0', latest: '0.51.0', available: true },
    ])
    expect(calls).toEqual([])

    await updates.apply()
    await expect.poll(() => updates.status().state).toBe('idle')
    expect(calls).toEqual([`${SDK}@0.3.3`, `${CODEX}@0.51.0`])
    expect(updates.status().harnesses.map(({ current, available }) => ({ current, available }))).toEqual([{ current: '0.3.3', available: false }, { current: '0.51.0', available: false }])
    expect(updates.versionsHere()).toEqual({ claude: '0.3.3', codex: '0.51.0' })
  })

  it('keeps its setting, and says what failed', async () => {
    const { updates } = setUp({ [CODEX]: npm[CODEX] })
    expect((await updates.configure(false)).auto).toBe(false)
    expect(updates.status().auto).toBe(false)
    const checked = await updates.check()
    expect(checked.state).toBe('failed')
    expect(checked.error).toContain(`${SDK} isn’t on npm`)
    // What it could find, it still says
    expect(checked.harnesses[1]).toMatchObject({ latest: '0.51.0', available: true })
  })

  it('has a thread container install what its server runs, when it’s newer and it can run it', async () => {
    const { updates, calls } = setUp(npm, { platform: 'container' })
    await updates.follow({ claude: '0.4.0', codex: '0.51.0' })
    // Claude 0.4 is out of its range: it keeps the one it has
    expect(calls).toEqual([`${CODEX}@0.51.0`])
    await updates.follow({ claude: '0.3.1', codex: '0.49.0' })
    expect(calls).toHaveLength(1)
    expect(updates.versionsHere()).toEqual({ claude: '0.3.1', codex: '0.51.0' })
  })
})
