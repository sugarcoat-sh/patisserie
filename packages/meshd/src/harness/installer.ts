import { existsSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'

import { run } from '../exec'
import { nodeCommand, which } from '../platform'

/**
 * Harness CLIs, installed on first use. An image doesn't need them preinstalled: whatever isn't on
 * the PATH is installed into a cache folder (a volume in a container) with npm, and run with the
 * runtime meshd runs on.
 */
export class Installer {
  private readonly dir: string
  private readonly installing = new Map<string, Promise<void>>()

  public constructor(dir: string) {
    this.dir = dir
  }

  /** Is it there without installing anything? */
  public has(bin: string): boolean {
    return Boolean(which(bin)) || existsSync(this.cached(bin))
  }

  /** The command line that runs `bin`, installing `pkg` first if need be */
  public async command(bin: string, pkg: string): Promise<string[]> {
    const onPath = which(bin)
    if (onPath) return [onPath]
    if (!existsSync(this.cached(bin))) await this.install(pkg)
    // npm bins start with `#!/usr/bin/env node`, and there may be no Node on the PATH
    return nodeCommand(await realpath(this.cached(bin)))
  }

  private cached(bin: string): string {
    return join(this.dir, 'node_modules', '.bin', bin)
  }

  private install(pkg: string): Promise<void> {
    const pending = this.installing.get(pkg) ?? (async () => {
      console.log(`Installing ${pkg}…`)
      await mkdir(this.dir, { recursive: true })
      if (!existsSync(join(this.dir, 'package.json'))) await writeFile(join(this.dir, 'package.json'), '{ "private": true }\n')
      const [program, ...args] = npm() as [string, ...string[]]
      await run(program, [...args, 'install', '--no-audit', '--no-fund', pkg], { cwd: this.dir })
    })().finally(() => this.installing.delete(pkg))
    this.installing.set(pkg, pending)
    return pending
  }
}

/** npm: the one on the PATH, else one installed beside meshd (the desktop app ships it) */
function npm(): string[] {
  const onPath = which('npm')
  if (onPath) return [onPath]
  try {
    return nodeCommand(createRequire(import.meta.url).resolve('npm/bin/npm-cli.js'))
  } catch {
    throw new Error('Can’t install harness CLIs: npm isn’t on the PATH')
  }
}
