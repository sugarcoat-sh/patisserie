import { existsSync } from 'node:fs'
import { copyFile, rm, stat, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { FileChange } from '@patisserie/core'

import { run } from '../exec'
import { asThreadUser, giveToThreadUser } from '../thread-user'

const OPS: Record<string, FileChange['op']> = { A: 'add', M: 'modify', D: 'delete' }

/**
 * Snapshots of the workspace at the start and end of every turn, so every harness gets the same
 * diffs (and, later, revert). Each snapshot is a commit under refs/meshd/, built through a scratch
 * index so the user's own index, HEAD and working tree are never touched. The scratch index starts as a
 * copy of the user's: git then reads only the files that changed since, where an empty one had it read
 * and hash every file of the repository, twice a turn, before the agent got the message. As the thread user, when
 * there is one: the objects and refs it writes are in the user's repository.
 */
export class Checkpoints {
  /** Snapshot `cwd`, returning the commit. Undefined outside a git repository */
  public async snapshot(cwd: string, name: string): Promise<string | undefined> {
    if (!existsSync(join(cwd, '.git'))) return undefined

    const index = join(tmpdir(), `meshd-index-${crypto.randomUUID()}`)
    const env = { ...process.env, GIT_INDEX_FILE: index }
    const add = () => run('git', ['add', '--all'], asThreadUser({ cwd, env }))
    try {
      if (await this.seed(cwd, index)) {
        await add().catch(async () => {
          // An index git won't go on from: start from nothing
          await rm(index, { force: true })
          await add()
        })
      } else await add()
      const tree = (await run('git', ['write-tree'], asThreadUser({ cwd, env }))).trim()
      const commit = (await run('git', ['commit-tree', tree, '-m', `meshd checkpoint ${name}`], asThreadUser({ cwd, env: { ...env, ...AUTHOR } }))).trim()
      await run('git', ['update-ref', `refs/meshd/${name}`, commit], asThreadUser({ cwd }))
      return commit
    } finally {
      await rm(index, { force: true })
    }
  }

  /**
   * Let go of turns' snapshots (their thread was deleted): what only they held, the repository's own git
   * clears away in its time. Those of threads it isn't told of stay, as another server may be keeping
   * threads in the same folder
   */
  public async forget(cwd: string, turnIds: string[]): Promise<void> {
    if (turnIds.length === 0 || !existsSync(join(cwd, '.git'))) return
    const gone = new Set(turnIds)
    const refs = (await run('git', ['for-each-ref', '--format=%(refname)', 'refs/meshd/'], asThreadUser({ cwd }))).split('\n').filter((ref) => ref && gone.has(ref.split('/')[2]!))
    if (refs.length > 0) await run('git', ['update-ref', '--stdin'], asThreadUser({ cwd, input: refs.map((ref) => `delete ${ref}\n`).join('') }))
  }

  /** Start a scratch index from the repository's own. False when it has none yet (nothing was ever staged) */
  private async seed(cwd: string, index: string): Promise<boolean> {
    try {
      // A linked worktree's .git is a file, saying where its index is
      const dotGit = join(cwd, '.git')
      const own = (await stat(dotGit)).isDirectory() ? join(dotGit, 'index') : resolve(cwd, (await run('git', ['rev-parse', '--git-path', 'index'], asThreadUser({ cwd }))).trim())
      const { atime, mtimeMs } = await stat(own)
      await copyFile(own, index)
      // Git looks again at files as new as the index, as they may have changed since it was written: the
      // copy has to be no newer than the original (to the second, to be sure of it)
      await utimes(index, atime, Math.floor(mtimeMs / 1000))
      giveToThreadUser(index)
      return true
    } catch {
      await rm(index, { force: true })
      return false
    }
  }

  public async diff(cwd: string, before: string, after: string): Promise<FileChange[]> {
    // Both in the same order, whatever the user's git is set up to do
    const git = (...args: string[]) => run('git', ['diff', '--no-renames', '--no-ext-diff', '--no-color', '--submodule=short', ...args, before, after], { cwd })
    const [statuses, patch] = await Promise.all([git('--name-status', '-z'), git('--patch')])
    // `<status>\0<path>\0…`: unlike in lines, paths come as they are, not quoted when they aren't plain ASCII
    const fields = statuses.split('\0')
    // Every line within a file's diff starts with a space or a sign, so only a new file's starts like this
    const diffs = patch.split(/^(?=diff --git )/m)

    const changes: FileChange[] = []
    for (let at = 0; at + 1 < fields.length; at += 2) {
      const [status, path] = [fields[at]!, fields[at + 1]!]
      // A file turned into something else (a link, say) is shown as one deleted and one added
      changes.push({ path, op: OPS[status] ?? 'modify', diff: diffs.splice(0, status === 'T' ? 2 : 1).join('') })
    }
    return changes
  }
}

/** commit-tree needs an identity even when the repository has none configured */
const AUTHOR = {
  GIT_AUTHOR_NAME: 'meshd', GIT_AUTHOR_EMAIL: 'meshd@localhost',
  GIT_COMMITTER_NAME: 'meshd', GIT_COMMITTER_EMAIL: 'meshd@localhost',
}
