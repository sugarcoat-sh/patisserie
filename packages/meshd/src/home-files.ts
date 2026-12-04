import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { homeFilePath } from '@patisserie/core'

import type { Credentials } from './credentials'
import { giveWithFolders } from './thread-user'

/*
 * The vault's home files (see HomeFile in @patisserie/core), put in place before each harness starts:
 * config for Claude Code, Codex, pi or any other harness, which meshd only writes and never reads.
 *
 * Only a node in a container of its own does this (MESHD_ISOLATED, set by a server whose runtime is
 * Docker or Apple's): there, the home folder is the container's, and nothing else uses it. A node
 * running on the machine itself (the host runtime, or a plain meshd) runs as the user, and writing
 * there would replace their own config, for every tool and not just this thread; it never does.
 *
 * A server picks a container's files by the folder on the server (see Spawner.credentialsFor), so
 * here they're all written, whatever the thread sees its folder as.
 */

export type HomeFilesDeps = {
  credentials: Credentials
  /** The home folder `~/` stands for */
  home: string
  /** Where the paths written last are kept, so a file taken out of the vault is taken out here too */
  manifest: string
}

export class HomeFiles {
  private readonly deps: HomeFilesDeps

  public constructor(deps: HomeFilesDeps) {
    this.deps = deps
  }

  /**
   * Write every file in place of whatever was there, and remove the ones written before that the
   * vault no longer has. A file that can't be written is skipped, with a warning: the thread still runs
   */
  public write(): void {
    const { credentials, home } = this.deps
    const written: string[] = []
    for (const file of credentials.files) {
      const path = homeFilePath(file.path)
      if (!path) {
        console.warn(`Not writing ${file.path}: a home file's path is ~/ and then a path inside the home folder`)
        continue
      }
      try {
        const target = join(home, path)
        mkdirSync(dirname(target), { recursive: true })
        // Config files may well hold tokens: this user's only
        writeFileSync(target, file.content, { mode: 0o600 })
        // The agent's, when it runs as another user
        giveWithFolders(target, home)
        written.push(path)
      } catch (error) {
        console.warn(`Couldn’t write ${file.path}: ${error instanceof Error ? error.message : error}`)
      }
    }
    for (const path of this.writtenBefore().filter((path) => !written.includes(path))) {
      rmSync(join(home, path), { force: true })
    }
    try {
      writeFileSync(this.deps.manifest, JSON.stringify(written))
    } catch (error) {
      console.warn(`Couldn’t note the home files written: ${error instanceof Error ? error.message : error}`)
    }
  }

  /** What the last `write` wrote, as paths in the home folder; only those it would write again */
  private writtenBefore(): string[] {
    try {
      if (!existsSync(this.deps.manifest)) return []
      const paths = JSON.parse(readFileSync(this.deps.manifest, 'utf8')) as unknown
      return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string' && homeFilePath(`~/${path}`) === path) : []
    } catch {
      return []
    }
  }
}
