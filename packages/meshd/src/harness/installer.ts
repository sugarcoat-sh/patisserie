import { existsSync } from 'node:fs'
import { mkdir, realpath, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { run } from '../exec'

/**
 * Harness CLIs, installed on first use. An image doesn't need them preinstalled: whatever isn't on
 * the PATH is installed into a cache folder (a volume in a container) with the Bun meshd runs on.
 */
export class Installer {
  private readonly dir: string
  private readonly installing = new Map<string, Promise<void>>()

  public constructor(dir: string) {
    this.dir = dir
  }

  /** Is it there without installing anything? */
  public has(bin: string): boolean {
    return Boolean(Bun.which(bin)) || existsSync(this.cached(bin))
  }

  /** The command line that runs `bin`, installing `pkg` first if need be */
  public async command(bin: string, pkg: string): Promise<string[]> {
    const onPath = Bun.which(bin)
    if (onPath) return [onPath]
    if (!existsSync(this.cached(bin))) await this.install(pkg)
    // npm bins start with `#!/usr/bin/env node`, and there may be no Node: run them with our Bun
    return [process.execPath, await realpath(this.cached(bin))]
  }

  private cached(bin: string): string {
    return join(this.dir, 'node_modules', '.bin', bin)
  }

  private install(pkg: string): Promise<void> {
    const pending = this.installing.get(pkg) ?? (async () => {
      console.log(`Installing ${pkg}…`)
      await mkdir(this.dir, { recursive: true })
      if (!existsSync(join(this.dir, 'package.json'))) await writeFile(join(this.dir, 'package.json'), '{ "private": true }\n')
      await run(process.execPath, ['add', pkg], { cwd: this.dir })
    })().finally(() => this.installing.delete(pkg))
    this.installing.set(pkg, pending)
    return pending
  }
}
