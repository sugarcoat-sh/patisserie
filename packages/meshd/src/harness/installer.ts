import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { run } from '../exec'
import { nodeCommand, which } from '../platform'
import { compareVersions, npm, packageVersion, type HarnessVersions } from './versions'

/** Where a harness CLI runs from: the machine's own (on the PATH), or a copy installed here, at `version` */
export type Resolved = { path: string; version?: string; onPath?: boolean }

/**
 * Harness CLIs, installed on first use. An image doesn't need them preinstalled: whatever isn't on
 * the PATH is installed into a cache folder (a volume in a container) with npm, and run with the
 * runtime meshd runs on. A harness that ships as a native binary rather than on npm is installed
 * by its vendor's own install script, unmodified, into the same folder (`binary`).
 */
export class Installer {
  /** Copies of harnesses at versions of their own, kept up to date (see HarnessUpdates) */
  public readonly versions: HarnessVersions | undefined
  private readonly dir: string
  private readonly installing = new Map<string, Promise<void>>()

  public constructor(dir: string, versions?: HarnessVersions) {
    this.dir = dir
    this.versions = versions
  }

  /** Is it there without installing anything? */
  public has(bin: string): boolean {
    return Boolean(which(bin)) || existsSync(this.cached(bin)) || existsSync(this.native(bin)) || Boolean(this.versions?.installed(bin).length)
  }

  /**
   * The command line that runs `bin`, installing `pkg` first if need be. Of the copies here, the
   * newest: the one installed on first use, or one updated since (in `versions`, under `bin`'s name).
   * Waits for an update under way that it should run (see HarnessVersions.settled)
   */
  public async command(bin: string, pkg: string): Promise<string[]> {
    await this.versions?.settled()
    const found = this.resolve(bin, pkg)
    if (found?.onPath) return [found.path]
    if (found) return nodeCommand(await realpath(found.path))
    await this.install(pkg)
    // npm bins start with `#!/usr/bin/env node`, and there may be no Node on the PATH
    return nodeCommand(await realpath(this.cached(bin)))
  }

  /**
   * Where `bin` (from npm's `pkg`) runs from now, without installing anything: the machine's own on
   * the PATH, which is never updated here, else the newest copy here
   */
  public resolve(bin: string, pkg: string): Resolved | undefined {
    const onPath = which(bin)
    if (onPath) return { path: onPath, onPath: true }
    const copies: Resolved[] = (this.versions?.installed(bin) ?? []).map((copy) => ({ path: join(copy.root, 'node_modules', '.bin', bin), version: copy.version }))
    if (existsSync(this.cached(bin))) copies.push({ path: this.cached(bin), ...versionOf(join(this.dir, 'node_modules', pkg)) })
    const present = copies.filter((copy) => existsSync(copy.path))
    // Newest first; one whose version can't be read only if there's nothing else
    return present.sort((a, b) => compareVersions(b.version ?? '', a.version ?? ''))[0]
  }

  /**
   * The path of the native binary `bin`: on the PATH, else where the vendor's install script put it
   * here, running that script first if need be. `script` is the script's URL; it's run as is with
   * `--dir`, and with a home folder of its own, so whatever it sets up for a shell (a PATH line in
   * ~/.bashrc, say) lands there and not in the user's home
   */
  public async binary(bin: string, script: string): Promise<string> {
    const onPath = which(bin)
    if (onPath) return onPath
    if (!existsSync(this.native(bin))) await this.once(script, () => this.runScript(script))
    return this.native(bin)
  }

  private cached(bin: string): string {
    return join(this.dir, 'node_modules', '.bin', bin)
  }

  private native(bin: string): string {
    return join(this.dir, 'bin', bin)
  }

  private async runScript(url: string): Promise<void> {
    if (process.platform === 'win32') throw new Error(`Can’t install from ${url} on Windows: install it yourself and put it on the PATH`)
    console.log(`Installing from ${url}…`)
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Couldn’t download ${url}: ${response.status} ${response.statusText}`)
    await mkdir(join(this.dir, 'bin'), { recursive: true })
    const home = await mkdtemp(join(this.dir, 'install-'))
    try {
      const file = join(home, 'install.sh')
      await writeFile(file, await response.text())
      // Alpine has no bash, only BusyBox's sh, which these scripts also run on
      const shell = which('bash') ?? which('sh') ?? '/bin/sh'
      await run(shell, [file, '--dir', join(this.dir, 'bin')], { cwd: home, env: { ...process.env, HOME: home } })
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }

  private install(pkg: string): Promise<void> {
    return this.once(pkg, async () => {
      console.log(`Installing ${pkg}…`)
      await mkdir(this.dir, { recursive: true })
      if (!existsSync(join(this.dir, 'package.json'))) await writeFile(join(this.dir, 'package.json'), '{ "private": true }\n')
      const [program, ...args] = npm() as [string, ...string[]]
      await run(program, [...args, 'install', '--no-audit', '--no-fund', pkg], { cwd: this.dir })
    })
  }

  /** One install of each thing at a time: callers while it runs wait for that one */
  private once(key: string, install: () => Promise<void>): Promise<void> {
    const pending = this.installing.get(key) ?? install().finally(() => this.installing.delete(key))
    this.installing.set(key, pending)
    return pending
  }
}

const versionOf = (packageDir: string): { version?: string } => {
  const version = packageVersion(packageDir)
  return version ? { version } : {}
}
