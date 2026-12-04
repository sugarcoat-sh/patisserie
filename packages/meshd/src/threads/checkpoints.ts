import { existsSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { FileChange } from '@patisserie/core'

import { run } from '../exec'
import { asThreadUser } from '../thread-user'

const OPS: Record<string, FileChange['op']> = { A: 'add', M: 'modify', D: 'delete' }

/**
 * Snapshots of the workspace at the start and end of every turn, so every harness gets the same
 * diffs (and, later, revert). Each snapshot is a commit under refs/meshd/, built through a scratch
 * index so the user's own index, HEAD and working tree are never touched. As the thread user, when
 * there is one: the objects and refs it writes are in the user's repository.
 */
export class Checkpoints {
  /** Snapshot `cwd`, returning the commit. Undefined outside a git repository */
  public async snapshot(cwd: string, name: string): Promise<string | undefined> {
    if (!existsSync(join(cwd, '.git'))) return undefined

    const index = join(tmpdir(), `meshd-index-${crypto.randomUUID()}`)
    const env = { ...process.env, GIT_INDEX_FILE: index }
    try {
      await run('git', ['add', '--all'], asThreadUser({ cwd, env }))
      const tree = (await run('git', ['write-tree'], asThreadUser({ cwd, env }))).trim()
      const commit = (await run('git', ['commit-tree', tree, '-m', `meshd checkpoint ${name}`], asThreadUser({ cwd, env: { ...env, ...AUTHOR } }))).trim()
      await run('git', ['update-ref', `refs/meshd/${name}`, commit], asThreadUser({ cwd }))
      return commit
    } finally {
      await rm(index, { force: true })
    }
  }

  public async diff(cwd: string, before: string, after: string): Promise<FileChange[]> {
    const statuses = (await run('git', ['diff', '--name-status', '--no-renames', before, after], { cwd })).trim()
    if (!statuses) return []

    return Promise.all(statuses.split('\n').map(async (line) => {
      const [status, path] = line.split('\t') as [string, string]
      const diff = await run('git', ['diff', before, after, '--', path], { cwd })
      return { path, op: OPS[status] ?? 'modify', diff }
    }))
  }
}

/** commit-tree needs an identity even when the repository has none configured */
const AUTHOR = {
  GIT_AUTHOR_NAME: 'meshd', GIT_AUTHOR_EMAIL: 'meshd@localhost',
  GIT_COMMITTER_NAME: 'meshd', GIT_COMMITTER_EMAIL: 'meshd@localhost',
}
